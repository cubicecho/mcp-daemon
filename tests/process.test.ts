import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { ownProcess, Presence, presenceOf } from '../src/process.ts';

describe('presenceOf', () => {
  it('knows a running process', async () => {
    expect(await presenceOf(await ownProcess())).toBe(Presence.Running);
  });

  it('knows a process that has ended', async () => {
    const child = spawn(process.execPath, ['-e', '']);
    await once(child, 'exit');
    expect(await presenceOf({ pid: child.pid ?? 0, processStart: 'then' })).toBe(Presence.Gone);
  });

  it('tells a process from an earlier one of the same pid', async () => {
    expect(await presenceOf({ pid: process.pid, processStart: 'then' })).toBe(Presence.Gone);
  });

  it('does not guess about a process whose start was not written down', async () => {
    expect(await presenceOf({ pid: process.pid, processStart: null })).toBe(Presence.Unknown);
  });

  it.each([0, -1, Number.NaN])('takes pid %s for nobody', async (pid) => {
    expect(await presenceOf({ pid, processStart: null })).toBe(Presence.Gone);
  });
});
