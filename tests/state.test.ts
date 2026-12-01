import { type ChildProcess, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireLock, defaultStateDir, readState, type StatePaths, statePaths, writeState } from '../src/state.ts';

const CONTENDER = path.join(import.meta.dirname, 'fixtures', 'lock-contender.ts');
/** How many processes try for one lock at once. */
const CONTENDERS = 6;
/** How often they do; losing a lock to a race showed in about one round of ten. */
const ROUNDS = 60;
/** A pid no process has: above Linux's pid_max. */
const DEAD_PID = 99_999_999;

/** The lock of a process that is gone. */
const DEAD_LOCK = JSON.stringify({ pid: DEAD_PID, processStart: 'then' });

let paths: StatePaths;

beforeEach(async () => {
  paths = statePaths(await mkdtemp(path.join(tmpdir(), 'mcp-daemon-state-')));
});

afterEach(async () => {
  await rm(paths.dir, { recursive: true, force: true });
});

describe('the lock', () => {
  it('is held by one process at a time', async () => {
    const first = await acquireLock(paths);
    expect('lock' in first).toBe(true);
    expect(await acquireLock(paths)).toMatchObject({ heldBy: { pid: process.pid, isProven: true } });

    if ('lock' in first) {
      await first.lock.release();
    }
    expect('lock' in (await acquireLock(paths))).toBe(true);
  });

  it("takes over a crashed owner's lock, and drops its state", async () => {
    await writeFile(paths.lock, DEAD_LOCK);
    await writeState(paths, {
      pid: DEAD_PID,
      processStart: 'then',
      url: 'http://127.0.0.1:1',
      version: '1.0.0',
      token: 't',
      mode: 'daemon',
      startedAt: new Date(0).toISOString(),
    });
    expect('lock' in (await acquireLock(paths))).toBe(true);
    expect(await readState(paths)).toBeNull();
  });

  it("gives a crashed owner's lock to one of many that try at once", async () => {
    await writeFile(paths.lock, DEAD_LOCK);
    const taken = await Promise.all(Array.from({ length: 20 }, () => acquireLock(paths)));
    expect(taken.filter((result) => 'lock' in result)).toHaveLength(1);
  });

  it("gives a crashed owner's lock to one of many processes, round after round", async () => {
    const processes = Array.from({ length: CONTENDERS }, (): ChildProcess => fork(CONTENDER));
    const answers = () => Promise.all(processes.map(async (child) => (await once(child, 'message'))[0]));
    try {
      await answers();
      for (let round = 0; round < ROUNDS; round += 1) {
        const dir = path.join(paths.dir, String(round));
        await mkdir(dir);
        await writeFile(statePaths(dir).lock, DEAD_LOCK);
        const taken = answers();
        for (const child of processes) {
          child.send(dir);
        }
        expect((await taken).filter((isOwner) => isOwner)).toHaveLength(1);
      }
    } finally {
      for (const child of processes) {
        child.kill();
      }
    }
  });

  it("takes over a crashed owner's lock whose pid is another process's now", async () => {
    await writeFile(paths.lock, JSON.stringify({ pid: process.pid, processStart: 'then' }));
    expect('lock' in (await acquireLock(paths))).toBe(true);
  });

  it('takes over a lock that names nobody', async () => {
    await writeFile(paths.lock, '');
    expect('lock' in (await acquireLock(paths))).toBe(true);
  });

  it("leaves another owner's lock and state in place when released", async () => {
    const taken = await acquireLock(paths);
    await writeFile(paths.lock, DEAD_LOCK);
    await writeFile(paths.state, '{}');
    if ('lock' in taken) {
      await taken.lock.release();
    }
    expect(await readFile(paths.lock, 'utf8')).toBe(DEAD_LOCK);
    expect(await readState(paths)).toEqual({});
  });

  it('goes on past a takeover that crashed half way', async () => {
    await writeFile(paths.lock, DEAD_LOCK);
    await writeFile(`${paths.lock}.takeover`, DEAD_LOCK);
    expect('lock' in (await acquireLock(paths))).toBe(true);
  });
});

describe('defaultStateDir', () => {
  it('names one dir per app and key, under XDG_STATE_HOME', () => {
    const env = { XDG_STATE_HOME: '/state' };
    const one = defaultStateDir('skills', '/data/a', env);
    expect(one).toMatch(/^\/state\/skills\/[0-9a-f]{12}$/);
    expect(defaultStateDir('skills', '/data/a', env)).toBe(one);
    expect(defaultStateDir('skills', '/data/b', env)).not.toBe(one);
  });
});
