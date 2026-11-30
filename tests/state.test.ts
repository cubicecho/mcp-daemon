import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireLock, defaultStateDir, readState, type StatePaths, statePaths, writeState } from '../src/state.ts';

/** A pid no process has: above Linux's pid_max. */
const DEAD_PID = 99_999_999;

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
    expect(await acquireLock(paths)).toEqual({ heldBy: process.pid });

    if ('lock' in first) {
      await first.lock.release();
    }
    expect('lock' in (await acquireLock(paths))).toBe(true);
  });

  it("takes over a crashed owner's lock, and drops its state", async () => {
    await writeFile(paths.lock, String(DEAD_PID));
    await writeState(paths, {
      pid: DEAD_PID,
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
    await writeFile(paths.lock, String(DEAD_PID));
    const taken = await Promise.all(Array.from({ length: 20 }, () => acquireLock(paths)));
    expect(taken.filter((result) => 'lock' in result)).toHaveLength(1);
  });

  it('goes on past a takeover that crashed half way', async () => {
    await writeFile(paths.lock, String(DEAD_PID));
    await writeFile(`${paths.lock}.takeover`, String(DEAD_PID));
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
