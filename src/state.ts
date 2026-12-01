import { createHash, randomBytes } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { DAEMON_DEFAULTS } from './defaults.ts';
import { ownProcess, Presence, type ProcessId, presenceOf } from './process.ts';

// The files a running server keeps in its state dir. One state dir is one database owner: whichever process holds
// the lock is the only one that may open the app's store, and the state file tells bridges where it listens.

/** Owner read and write only: the state file carries the bridge token. */
const PRIVATE_FILE_MODE = 0o600;
/** Owner only, for the state dir itself. */
const PRIVATE_DIR_MODE = 0o700;
/** Bytes of randomness in a bridge token. */
const TOKEN_BYTES = 32;
/** Bytes of randomness in the name of a file being written. */
const TEMPORARY_NAME_BYTES = 6;
/** Bytes of randomness in an epoch. */
const EPOCH_BYTES = 12;
/** The file that holds the epoch. */
const EPOCH_FILE = 'daemon.epoch';
/** Hex characters of the key's hash that name its state dir. */
const KEY_HASH_LENGTH = 12;

/** What the process holding the lock writes once its server listens. */
export interface DaemonState {
  /** The process that owns the store. */
  pid: number;
  /** When that process started, as its platform tells it, so that a later process of the same pid is told apart. */
  processStart: string | null;
  /** Where its HTTP server answers, from this machine. */
  url: string;
  /** The app version it runs, so a newer bridge can replace it. */
  version: string;
  /** The bearer token a bridge sends; the app accepts it as a credential. */
  token: string;
  /** How it was started. */
  mode: RunMode;
  /** When it started, as an ISO date. */
  startedAt: string;
}

/** The two ways a server can hold the lock. */
export const RunMode = { Serve: 'serve', Daemon: 'daemon' } as const;
/** Either way a server can hold the lock. */
export type RunMode = (typeof RunMode)[keyof typeof RunMode];

/** The files of one state dir. */
export interface StatePaths {
  /** The state dir itself. */
  dir: string;
  /** The lock: the owner's pid. */
  lock: string;
  /** The state file, as `readState` reads it. */
  state: string;
  /** What daemons wrote to stdout and stderr. */
  log: string;
}

/**
 * Picks a state dir on this machine for one app and one store, under `$XDG_STATE_HOME` (else `~/.local/state`).
 *
 * @param appName - The app, as the folder under the state home.
 * @param key - What tells its stores apart, such as the data dir's absolute path.
 * @param [env] - The environment, for XDG_STATE_HOME.
 * @returns `<state home>/<appName>/<hash of key>`.
 *
 * @remarks
 * Never inside the data dir: that may be a network share, where a pid in a lock file means nothing, and an app may
 * watch it for changes.
 */
export function defaultStateDir(appName: string, key: string, env: NodeJS.ProcessEnv = process.env): string {
  const home = env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state');
  const hash = createHash('sha256').update(key).digest('hex').slice(0, KEY_HASH_LENGTH);
  return path.join(home, appName, hash);
}

/**
 * Names the files a state dir holds.
 *
 * @param dir - The state dir.
 * @returns The lock, state and log file paths in it.
 */
export function statePaths(dir: string): StatePaths {
  return {
    dir,
    lock: path.join(dir, 'daemon.lock'),
    state: path.join(dir, 'daemon.json'),
    log: path.join(dir, 'daemon.log'),
  };
}

/**
 * Makes the state dir, owner-only.
 *
 * @param paths - The state dir's files.
 * @returns Nothing once it exists.
 */
export async function ensureStateDir(paths: StatePaths): Promise<void> {
  await mkdir(paths.dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

/**
 * Makes a fresh bridge token.
 *
 * @returns A random, URL-safe token.
 */
export function newToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

/**
 * Reads the state file.
 *
 * @param paths - The state dir's files.
 * @returns The state, or null when there is none or it does not parse.
 */
export async function readState(paths: StatePaths): Promise<DaemonState | null> {
  try {
    return JSON.parse(await readFile(paths.state, 'utf8')) as DaemonState;
  } catch {
    return null;
  }
}

/**
 * Writes a file in one step, owner-only.
 *
 * @param file - The file, made or replaced.
 * @param text - What to write.
 * @returns Nothing once it is in place.
 */
async function replaceFile(file: string, text: string): Promise<void> {
  const temporary = temporaryName(file);
  await writeFile(temporary, text, { mode: PRIVATE_FILE_MODE });
  await rename(temporary, file);
}

/**
 * Names a file to write aside, next to the one it becomes.
 *
 * @param file - The file it becomes.
 * @returns A name no other write uses.
 */
function temporaryName(file: string): string {
  return `${file}.${process.pid}.${randomBytes(TEMPORARY_NAME_BYTES).toString('hex')}.tmp`;
}

/**
 * Writes the state file atomically, owner-only.
 *
 * @param paths - The state dir's files.
 * @param state - What to write.
 * @returns Nothing once it is in place.
 */
export async function writeState(paths: StatePaths, state: DaemonState): Promise<void> {
  await replaceFile(paths.state, `${JSON.stringify(state, null, 2)}\n`);
}

/** Who holds a lock. */
export interface LockHolder extends ProcessId {
  /** Whether that is the process that took the lock; false where the platform cannot tell. */
  isProven: boolean;
}

/** A held lock. */
export interface Lock {
  /** Tells whether the lock is gone or another's: someone removed it. */
  isLost(): Promise<boolean>;
  /** Gives the lock up and removes the state file with it, unless they are another's by now. */
  release(): Promise<void>;
}

/**
 * Makes a file, unless it exists.
 *
 * @param file - The file to make.
 * @param text - What it holds.
 * @returns True when this call made it.
 *
 * @remarks
 * Written aside and hard-linked into place, so nobody ever reads the file before the text is in it.
 */
async function placeFile(file: string, text: string): Promise<boolean> {
  const temporary = temporaryName(file);
  await writeFile(temporary, text, { mode: PRIVATE_FILE_MODE });
  try {
    await link(temporary, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw new Error(`Could not make ${file}`, { cause: error });
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Takes a lock file, unless it is taken.
 *
 * @param file - The lock file.
 * @returns True when this process has it now.
 */
async function claim(file: string): Promise<boolean> {
  return placeFile(file, JSON.stringify(await ownProcess()));
}

/**
 * Names the epoch file of a state dir.
 *
 * @param paths - The state dir's files.
 * @returns Its path.
 */
function epochFile(paths: StatePaths): string {
  return path.join(paths.dir, EPOCH_FILE);
}

/**
 * Reads the state dir's epoch, which each `daemon stop` ends.
 *
 * @param paths - The state dir's files.
 * @returns The epoch, or null when there is none, as in a state dir that was removed.
 */
export function readEpoch(paths: StatePaths): Promise<string | null> {
  return readIfPresent(epochFile(paths));
}

/**
 * Gives the epoch a start begins in. The start may only take the lock while that epoch lasts.
 *
 * @param paths - The state dir's files; the dir is made when there is none.
 * @returns The epoch.
 */
export async function beginEpoch(paths: StatePaths): Promise<string> {
  await ensureStateDir(paths);
  const epoch = newEpoch();
  const isFirst = await placeFile(epochFile(paths), epoch);
  return isFirst ? epoch : ((await readEpoch(paths)) ?? epoch);
}

/**
 * Ends the epoch, so that no start that has begun takes the lock any more.
 *
 * @param paths - The state dir's files; nothing happens when there is no such dir.
 * @returns Nothing once it has ended.
 */
export async function endEpoch(paths: StatePaths): Promise<void> {
  const hasBegun = (await readEpoch(paths)) !== null;
  if (hasBegun) {
    await replaceFile(epochFile(paths), newEpoch());
  }
}

/**
 * Makes a fresh epoch.
 *
 * @returns A random name for it.
 */
function newEpoch(): string {
  return randomBytes(EPOCH_BYTES).toString('hex');
}

/**
 * Reads a file that another process may remove at any time.
 *
 * @param file - The file.
 * @returns Its text, or null when there is none. Any other failure rejects: an unreadable lock is not an absent one.
 */
async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/**
 * Reads which process a lock file names.
 *
 * @param file - The lock file.
 * @returns The process, pid 0 when the file names nobody, or null when there is no file.
 */
async function readLock(file: string): Promise<ProcessId | null> {
  const text = await readIfPresent(file);
  if (text === null) {
    return null;
  }
  try {
    const { pid, processStart } = JSON.parse(text);
    return { pid, processStart };
  } catch {
    return { pid: 0, processStart: null };
  }
}

/**
 * Tells whether a lock file is there and its owner is not.
 *
 * @param file - The lock file.
 * @returns True for a lock that a crash left.
 */
async function isDeadLock(file: string): Promise<boolean> {
  const written = await readLock(file);
  return written !== null && (await presenceOf(written)) === Presence.Gone;
}

/**
 * Tells whether a lock file names this process.
 *
 * @param file - The lock file.
 * @returns True when it does.
 */
async function isOwnLock(file: string): Promise<boolean> {
  return isDeepStrictEqual(await readLock(file), await ownProcess());
}

/**
 * Names the process that owns the state dir.
 *
 * @param paths - The state dir's files.
 * @returns The process, or null when nobody owns it.
 */
export async function lockHolder(paths: StatePaths): Promise<LockHolder | null> {
  const written = await readLock(paths.lock);
  if (written === null) {
    return null;
  }
  const presence = await presenceOf(written);
  return presence === Presence.Gone ? null : { ...written, isProven: presence === Presence.Running };
}

/**
 * Removes a lock a crashed owner left.
 *
 * @param lock - The lock file.
 * @param [leftBehind] - Other files of the crashed owner's, removed with it.
 * @returns Nothing; the caller tries for the lock again.
 *
 * @remarks
 * Only the holder of the takeover file removes a lock, and only a lock it sees there with a dead owner: one that is
 * absent may be taken the next moment. A takeover file whose own holder crashed is removed the same way.
 */
async function removeDeadLock(lock: string, leftBehind: readonly string[] = []): Promise<void> {
  const takeover = `${lock}.takeover`;
  const isMine = await claim(takeover);
  if (isMine === false) {
    if (await isDeadLock(takeover)) {
      await removeDeadLock(takeover);
    }
    await sleep(DAEMON_DEFAULTS.pollIntervalMs);
    return;
  }
  try {
    if (await isDeadLock(lock)) {
      for (const file of [...leftBehind, lock]) {
        await rm(file, { force: true });
      }
    }
  } finally {
    await rm(takeover, { force: true });
  }
}

/**
 * Takes the state dir's lock, so this process alone owns the app's store.
 *
 * @param paths - The state dir's files.
 * @returns The lock, or the process that holds it.
 *
 * @remarks
 * A lock whose process is gone was left by a crash, and is taken over. One whose process cannot be proven gone is not.
 */
export async function acquireLock(paths: StatePaths): Promise<{ lock: Lock } | { heldBy: LockHolder }> {
  await ensureStateDir(paths);
  while ((await claim(paths.lock)) === false) {
    const heldBy = await lockHolder(paths);
    if (heldBy !== null) {
      return { heldBy };
    }
    await removeDeadLock(paths.lock, [paths.state]);
  }
  const isLost = async () => (await isOwnLock(paths.lock)) === false;
  return {
    lock: {
      isLost,
      release: async () => {
        if (await isLost()) {
          return;
        }
        await rm(paths.state, { force: true });
        await rm(paths.lock, { force: true });
      },
    },
  };
}
