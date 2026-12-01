import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

// Telling one process from another that later got its pid.

const run = promisify(execFile);

/** Where the start time is in /proc/<pid>/stat, counted after the command name. */
const STAT_START_INDEX = 19;
/** The states of a process that has ended and is not reaped yet. */
const ENDED_STATES: readonly unknown[] = ['Z', 'X'];
/** The environment `ps` prints a start time in that never changes with the caller's locale or time zone. */
const PS_ENV = { LC_ALL: 'C', TZ: 'UTC' };

/** One process of one boot. */
export interface ProcessId {
  /** Its process id. */
  pid: number;
  /** When it started, as the platform tells it; null where it cannot. */
  processStart: string | null;
}

/** What is known of a process that was written down earlier. */
export const Presence = {
  /** It runs. */
  Running: 'running',
  /** It has ended; its pid may be another process's by now. */
  Gone: 'gone',
  /** A process has its pid, and the platform cannot tell whether it is the same one. */
  Unknown: 'unknown',
} as const;
export type Presence = (typeof Presence)[keyof typeof Presence];

/**
 * Tells whether any process has a pid.
 *
 * @param pid - The process id.
 * @returns True when one has, including one owned by another user.
 */
function isTaken(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

/**
 * Reads when a process started, from Linux's /proc.
 *
 * @param pid - The process id.
 * @returns The boot and the clock tick it started at; null when it has ended. Rejects when /proc cannot tell.
 *
 * @remarks
 * Both are the kernel's own, so a clock that is set later changes neither.
 */
async function linuxStart(pid: number): Promise<string | null> {
  const [bootId, stat] = await Promise.all([
    readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
    readFile(`/proc/${pid}/stat`, 'utf8'),
  ]);
  // The command name is in parentheses and may hold anything, spaces and parentheses included.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const hasEnded = ENDED_STATES.includes(fields[0]);
  return hasEnded ? null : `${bootId.trim()}:${fields[STAT_START_INDEX]}`;
}

/**
 * Reads when a process started, from macOS's `ps`.
 *
 * @param pid - The process id.
 * @returns The state's letter and the start time, to the second; null when it has ended. Rejects when `ps` cannot tell.
 */
async function macStart(pid: number): Promise<string | null> {
  const { stdout } = await run('/bin/ps', ['-o', 'stat=,lstart=', '-p', String(pid)], { env: PS_ENV });
  const [state, ...start] = stdout.trim().split(/\s+/);
  const hasEnded = ENDED_STATES.includes(state?.charAt(0));
  return hasEnded ? null : start.join(' ');
}

/** How each platform that can tell when a process started does it. */
const START_BY_PLATFORM: Partial<Record<NodeJS.Platform, (pid: number) => Promise<string | null>>> = {
  linux: linuxStart,
  darwin: macStart,
};

/**
 * Identifies this process, for others to find later.
 *
 * @returns Its pid and when it started.
 */
export async function ownProcess(): Promise<ProcessId> {
  const start = await START_BY_PLATFORM[process.platform]?.(process.pid).catch(() => null);
  return { pid: process.pid, processStart: start ?? null };
}

/**
 * Tells whether a process that was written down earlier still runs.
 *
 * @param written - The process.
 * @returns Whether it runs, as far as the platform can tell.
 */
export async function presenceOf(written: ProcessId): Promise<Presence> {
  const isValid = Number.isInteger(written.pid) && written.pid > 0;
  if (isValid === false || isTaken(written.pid) === false) {
    return Presence.Gone;
  }
  const startOf = START_BY_PLATFORM[process.platform];
  if (!startOf || !written.processStart) {
    return Presence.Unknown;
  }
  try {
    return (await startOf(written.pid)) === written.processStart ? Presence.Running : Presence.Gone;
  } catch {
    // It may have ended since, or be hidden from this user.
    return isTaken(written.pid) ? Presence.Unknown : Presence.Gone;
  }
}
