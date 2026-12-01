import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureDaemon, readState, statePaths, stopDaemon } from '../src/index.ts';
import { lockHolder } from '../src/state.ts';
import { isAlive } from './helpers.ts';

// What `daemon stop` ends: the daemon, and every start that had begun.

const run = promisify(execFile);
const APP = path.join(import.meta.dirname, 'fixtures', 'echo-app.ts');
const HELD_APP = path.join(import.meta.dirname, 'fixtures', 'held-echo-app.ts');
/** How long a slow start takes. */
const SLOW_START_MS = 1500;
/** How long a process may take to come or go. */
const SETTLE = { timeout: 20_000 };

let dir: string;
let goFile: string;

/** Runs the echo app's bin. */
function bin(args: string[], env: Record<string, string> = {}) {
  return run(process.execPath, [APP, ...args, '--state-dir', path.join(dir, 'state')], {
    env: { ...process.env, ...env },
  });
}

/** The state dir's files. */
function paths() {
  return statePaths(path.join(dir, 'state'));
}

/** Starts a daemon whose process is held back, as a session does, and waits for that process to be there. */
async function startHeld() {
  const command = [process.execPath, HELD_APP, 'daemon', 'run', '--state-dir', paths().dir];
  const session = ensureDaemon({ paths: paths(), version: '1.0.0', command }).then(
    (state) => state.pid,
    (error: Error) => error.message,
  );
  const pid = await vi.waitFor(async () => Number(await readFile(`${goFile}.pid`, 'utf8')), SETTLE);
  return { session, pid };
}

/** Waits until a process has ended. */
async function ended(pid: number): Promise<void> {
  await vi.waitFor(() => expect(isAlive(pid)).toBe(false), SETTLE);
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'mcp-daemon-stop-'));
  goFile = path.join(dir, 'go');
  vi.stubEnv('ECHO_APP_GO', goFile);
});

afterEach(async () => {
  await bin(['daemon', 'stop']);
  await rm(dir, { recursive: true, force: true });
});

describe('after daemon stop', () => {
  it('a start that lost to the stopped daemon does not take its place', async () => {
    const { session, pid } = await startHeld();
    await bin(['daemon', 'start']);
    expect(await session).toBe((await readState(paths()))?.pid);

    expect(await stopDaemon(paths())).not.toBeNull();
    await writeFile(goFile, '');
    await ended(pid);
    expect(await lockHolder(paths())).toBeNull();
    expect(await readState(paths())).toBeNull();
  });

  it('a start that nobody had won yet does not go on, and its session is told', async () => {
    const { session, pid } = await startHeld();
    await stopDaemon(paths());
    expect(await session).toContain('was stopped');
    await writeFile(goFile, '');
    await ended(pid);
    expect(await lockHolder(paths())).toBeNull();
  });

  it('a start that begins afterwards starts the daemon', async () => {
    await bin(['daemon', 'start']);
    await bin(['daemon', 'stop']);
    await bin(['daemon', 'start']);
    expect(isAlive((await readState(paths()))?.pid ?? 0)).toBe(true);
  });

  it('a daemon that was still starting has ended', async () => {
    const starting = bin(['daemon', 'start'], { ECHO_APP_START_MS: String(SLOW_START_MS) }).catch(
      (error: Error) => error.message,
    );
    const holder = await vi.waitFor(async () => {
      const found = await lockHolder(paths());
      expect(found).not.toBeNull();
      return found;
    }, SETTLE);
    await bin(['daemon', 'stop']);
    expect(isAlive(holder?.pid ?? 0)).toBe(false);
    expect(await starting).toContain('was stopped');
    expect(await lockHolder(paths())).toBeNull();
  });

  it('a held start whose state dir is gone does not make it again', async () => {
    const { session, pid } = await startHeld();
    await rm(paths().dir, { recursive: true });
    await writeFile(goFile, '');
    await ended(pid);
    expect(await session).toContain('was stopped');
    expect(existsSync(paths().dir)).toBe(false);
  });
});

describe('a daemon that no longer owns its state dir', () => {
  it('ends when the state dir is removed', async () => {
    await bin(['daemon', 'start']);
    const { pid } = (await readState(paths())) ?? { pid: 0 };
    await rm(paths().dir, { recursive: true });
    await ended(pid);
  });

  it("ends when the lock is another's, and leaves that in place", async () => {
    await bin(['daemon', 'start']);
    const { pid } = (await readState(paths())) ?? { pid: 0 };
    const other = JSON.stringify({ pid: process.pid, processStart: 'then' });
    await writeFile(paths().lock, other);
    await ended(pid);
    expect(await readFile(paths().lock, 'utf8')).toBe(other);
    await rm(paths().lock);
  });
});

describe('a server that is closing', () => {
  it('finishes when it is told to stop again, as by two sessions that replace it', async () => {
    await bin(['daemon', 'start'], { ECHO_APP_CLOSE_MS: '500' });
    const { pid } = (await readState(paths())) ?? { pid: 0 };
    process.kill(pid, 'SIGTERM');
    await vi.waitFor(async () => expect(await readFile(paths().log, 'utf8')).toContain('Stopping'), SETTLE);
    process.kill(pid, 'SIGTERM');
    await ended(pid);
    expect(await readFile(paths().log, 'utf8')).toContain('closed');
    expect(await lockHolder(paths())).toBeNull();
  });
});

describe('daemon stop', () => {
  it('makes no state dir', async () => {
    expect(await stopDaemon(paths())).toBeNull();
    expect(existsSync(paths().dir)).toBe(false);
  });
});
