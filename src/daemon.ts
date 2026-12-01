import { type ChildProcess, spawn } from 'node:child_process';
import { open, readFile } from 'node:fs/promises';
import { isIPv6 } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { DAEMON_DEFAULTS, type DaemonSettings } from './defaults.ts';
import { ownProcess, Presence, type ProcessId, presenceOf } from './process.ts';
import {
  acquireLock,
  beginEpoch,
  type DaemonState,
  endEpoch,
  type Lock,
  type LockHolder,
  lockHolder,
  newToken,
  RunMode,
  readEpoch,
  readState,
  type StatePaths,
  writeState,
} from './state.ts';

/** A daemon's exit code when it may not own the store: another process does, or a stop ended its start. */
const NOT_OWNER_EXIT_CODE = 75;
/** Every IPv4 address, as a server listens on them. */
const ANY_IPV4 = '0.0.0.0';
/** Every address, IPv4 included, as a URL writes it. */
const ANY_IPV6 = '[::]';
/** This machine, as a URL writes it. */
const LOOPBACK_IPV6 = '[::1]';
/** Tells a daemon the epoch its start began in, when that was before its process did. */
const EPOCH_VARIABLE = 'MCP_DAEMON_EPOCH';

/** What the app's server is started with. */
export interface ServeOptions {
  /** `serve` in the foreground, or `daemon` detached. */
  mode: RunMode;
  /** The address to listen on; undefined lets the app choose (serve mode). */
  host: string | undefined;
  /** The port to listen on; 0 for any free one (daemon mode); undefined lets the app choose (serve mode). */
  port: number | undefined;
  /** A bearer token the app must accept as a credential on its MCP endpoint, for the bridges. */
  bridgeToken: string;
}

/** The app's server, once it listens. */
export interface RunningServer {
  /** The port it took. */
  port: number;
  /** Stops it and closes the store. */
  close(): Promise<void>;
}

/** Starts the app's HTTP server. */
export type Serve = (options: ServeOptions) => Promise<RunningServer>;

/** How a run of the server is set up. */
export interface RunServerOptions {
  /** The state dir's files. */
  paths: StatePaths;
  /** The app's version, for the state file. */
  version: string;
  /** Starts the app's HTTP server. */
  serve: Serve;
  /** `serve` in the foreground, or `daemon` detached. */
  mode: RunMode;
  /** The address to listen on; undefined lets the app choose. */
  host: string | undefined;
  /** The port to listen on; 0 for any free one, undefined lets the app choose. */
  port: number | undefined;
  /**
   * Writes a line of progress.
   *
   * @defaultValue `console.error`
   */
  log?: (line: string) => void;
}

/**
 * Says what a person can do about a lock that is held.
 *
 * @param holder - Who holds it.
 * @param paths - The state dir's files.
 * @returns A sentence.
 */
function adviceOn(holder: LockHolder, paths: StatePaths): string {
  return holder.isProven
    ? 'Stop it first.'
    : `This platform cannot tell whether that process took the lock. If it did not, delete ${paths.lock}.`;
}

/**
 * Says how a process on this machine reaches a server, for use in a URL.
 *
 * @param host - The address it listens on; undefined when the app chose it.
 * @returns The same address, or a loopback one when it listens on every address.
 */
function reachableHost(host: string | undefined): string {
  if (!host || host === ANY_IPV4) {
    return DAEMON_DEFAULTS.daemonHost;
  }
  if (isIPv6(host) === false) {
    return host;
  }
  const url = `http://[${host}]`;
  // A URL cannot hold an address with a zone, such as fe80::1%eth0.
  const bracketed = URL.canParse(url) ? new URL(url).hostname : `[${host}]`;
  return bracketed === ANY_IPV6 ? LOOPBACK_IPV6 : bracketed;
}

/**
 * Gives the epoch this run began in: the session's that started it, or the one it finds.
 *
 * @param paths - The state dir's files.
 * @returns The epoch.
 */
async function ownEpoch(paths: StatePaths): Promise<string> {
  const { [EPOCH_VARIABLE]: given } = process.env;
  // What the app starts itself is not part of this start.
  delete process.env[EPOCH_VARIABLE];
  return given ?? (await beginEpoch(paths));
}

/**
 * Takes the lock for a start, unless a stop has ended that start.
 *
 * @param paths - The state dir's files.
 * @returns The lock, or why there is none.
 *
 * @remarks
 * A stop ends the epoch before it looks for an owner, and this looks at the epoch after it took the lock. So either
 * the stop finds this owner, or this finds the epoch ended.
 */
async function acquireLockInEpoch(paths: StatePaths): Promise<{ lock: Lock } | { refusal: string }> {
  const epoch = await ownEpoch(paths);
  const isOver = async () => (await readEpoch(paths)) !== epoch;
  const refusal = `A stop ended this start of the server in ${paths.dir}.`;
  // Looked at before as well, so that a state dir that was removed is not made again.
  if (await isOver()) {
    return { refusal };
  }
  const taken = await acquireLock(paths);
  if ('heldBy' in taken) {
    const { heldBy } = taken;
    return { refusal: `Another process (pid ${heldBy.pid}) already owns ${paths.dir}. ${adviceOn(heldBy, paths)}` };
  }
  if (await isOver()) {
    await taken.lock.release();
    return { refusal };
  }
  return taken;
}

/**
 * Takes the lock, starts the app's server and records where it listens; then stays up until SIGTERM or SIGINT, or
 * until the lock is no longer its own.
 *
 * @param options - The state dir, the app and how to listen.
 * @returns The exit code: 0 after a clean stop; when it may not own the store, or no longer does, 1 in serve mode and
 * 75 in daemon mode.
 */
export async function runServer(options: RunServerOptions): Promise<number> {
  const log = options.log ?? ((line: string) => console.error(line));
  const notOwnerCode = options.mode === RunMode.Daemon ? NOT_OWNER_EXIT_CODE : 1;
  const taken = await acquireLockInEpoch(options.paths);
  if ('refusal' in taken) {
    log(taken.refusal);
    return notOwnerCode;
  }
  const { lock } = taken;
  // From here on, so that a stop during the start still closes the store.
  const signalled = new Promise<void>((resolve) => {
    process.once('SIGTERM', resolve);
    process.once('SIGINT', resolve);
  });
  const bridgeToken = newToken();
  let server: RunningServer;
  try {
    server = await options.serve({ mode: options.mode, host: options.host, port: options.port, bridgeToken });
  } catch (error) {
    await lock.release();
    throw error;
  }
  const isOwner = (await lock.isLost()) === false;
  if (isOwner) {
    await writeState(options.paths, {
      ...(await ownProcess()),
      url: `http://${reachableHost(options.host)}:${server.port}`,
      version: options.version,
      token: bridgeToken,
      mode: options.mode,
      startedAt: new Date().toISOString(),
    });
    log(`${options.mode} running as pid ${process.pid} on port ${server.port} (state in ${options.paths.dir})`);
  }

  const watch = watchLock(lock);
  const isLost = await Promise.race([signalled.then(() => false), watch.lost.then(() => true)]);
  watch.stop();
  log(isLost ? `Stopping: ${options.paths.lock} is no longer this process's` : 'Stopping');
  await server.close().catch((error: unknown) => log(`The server did not close cleanly: ${String(error)}`));
  await lock.release();
  return isLost ? notOwnerCode : 0;
}

/**
 * Looks now and then whether a lock is still held.
 *
 * @param lock - The lock.
 * @returns A promise that settles once it is lost, and how to stop looking.
 */
function watchLock(lock: Lock): { lost: Promise<void>; stop: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const lost = new Promise<void>((resolve) => {
    const look = async () => {
      // A lock that cannot be read right now is not a lost one.
      const isLost = await lock.isLost().catch(() => false);
      if (isLost) {
        resolve();
      }
    };
    timer = setInterval(look, DAEMON_DEFAULTS.watchIntervalMs);
  });
  return { lost, stop: () => clearInterval(timer) };
}

/** How a bridge finds or starts the daemon. */
export interface EnsureDaemonOptions {
  /** The state dir's files. */
  paths: StatePaths;
  /** The app's version, compared with the running daemon's. */
  version: string;
  /** The command that runs `daemon run` for this app, as [file, ...args]. */
  command: readonly string[];
  /**
   * Whether a daemon of another version is stopped and replaced.
   *
   * @defaultValue `true`
   */
  isReplacing?: boolean;
  /**
   * Overrides of the timeouts and paths.
   *
   * @defaultValue `DAEMON_DEFAULTS`
   */
  settings?: Partial<DaemonSettings>;
}

/**
 * Asks the server behind a state file whether it is up.
 *
 * @param state - The state file's contents.
 * @param settings - The health path and timeout.
 * @returns True when its process is not known to be gone, and its server answers HTTP at all.
 */
async function isHealthy(state: DaemonState, settings: DaemonSettings): Promise<boolean> {
  if ((await presenceOf(state)) === Presence.Gone) {
    return false;
  }
  try {
    await fetch(`${state.url}${settings.healthPath}`, { signal: AbortSignal.timeout(settings.healthTimeoutMs) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads the end of the daemon's log, for an error message.
 *
 * @param paths - The state dir's files.
 * @param lines - How many lines.
 * @returns The last lines, or a note that there is no log.
 */
async function logTail(paths: StatePaths, lines: number): Promise<string> {
  const text = await readFile(paths.log, 'utf8').catch(() => '');
  return text === '' ? '(the log is empty)' : text.trimEnd().split('\n').slice(-lines).join('\n');
}

/**
 * Starts `daemon run` detached, its output appended to the state dir's log.
 *
 * @param paths - The state dir's files.
 * @param command - The command, as [file, ...args].
 * @param epoch - The epoch the start began in.
 * @returns The process; the caller waits for the state file.
 */
async function spawnDetached(paths: StatePaths, command: readonly string[], epoch: string): Promise<ChildProcess> {
  const logFile = await open(paths.log, 'a');
  const [file, ...args] = command;
  if (file === undefined) {
    throw new Error('No command to start the daemon with');
  }
  const env = { ...process.env, [EPOCH_VARIABLE]: epoch };
  const child = spawn(file, args, { detached: true, stdio: ['ignore', logFile.fd, logFile.fd], env });
  child.on('error', (error) => console.error(`[mcp-daemon] could not start ${file}: ${error.message}`));
  child.unref();
  await logFile.close();
  return child;
}

/**
 * Tells whether a process this one started has ended, or never started.
 *
 * @param child - The process.
 * @returns True once it has.
 */
function hasExited(child: ChildProcess): boolean {
  return child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
}

/**
 * Finds the server that owns the state dir, starting a daemon when there is none, and replacing one that runs
 * another version.
 *
 * @param options - The state dir, this app's version and how to start it.
 * @returns The running server's state.
 * @throws If the daemon it started exits, none answers in time, or a stop ends the start.
 *
 * @remarks
 * Two bridges starting at once may both spawn a daemon; the lock lets one of them run, the other exits, and both
 * bridges find the one that won. An owner that is shutting down is waited for. A foreground `serve` that holds the
 * lock is used as it is, whatever its version.
 */
export async function ensureDaemon(options: EnsureDaemonOptions): Promise<DaemonState> {
  const settings = { ...DAEMON_DEFAULTS, ...options.settings };
  const epoch = await beginEpoch(options.paths);
  const current = await readState(options.paths);
  if (current !== null && (await isHealthy(current, settings))) {
    const isStale =
      options.isReplacing !== false && current.mode === RunMode.Daemon && current.version !== options.version;
    if (isStale === false) {
      return current;
    }
    console.error(`[mcp-daemon] replacing daemon ${current.version} with ${options.version}`);
    await endOwner(options.paths, current, settings);
  }

  const deadline = Date.now() + settings.startTimeoutMs;
  let child: ChildProcess | null = null;
  while (Date.now() < deadline) {
    const state = await readState(options.paths);
    if (state !== null && (await isHealthy(state, settings))) {
      return state;
    }
    if ((await readEpoch(options.paths)) !== epoch) {
      throw new Error(`The daemon in ${options.paths.dir} was stopped while it was being started. Start it again.`);
    }
    const hasFailed = child !== null && hasExited(child) && child.exitCode !== NOT_OWNER_EXIT_CODE;
    if (hasFailed) {
      break;
    }
    const isSpawnDue = (child === null || hasExited(child)) && (await lockHolder(options.paths)) === null;
    if (isSpawnDue) {
      child = await spawnDetached(options.paths, options.command, epoch);
    }
    await sleep(settings.pollIntervalMs);
  }
  const tail = await logTail(options.paths, settings.logTailLines);
  const problem = child !== null && hasExited(child) ? 'exited' : `did not start within ${settings.startTimeoutMs} ms`;
  const holder = await lockHolder(options.paths);
  const advice =
    holder === null ? '' : ` Pid ${holder.pid} owns ${options.paths.dir}. ${adviceOn(holder, options.paths)}`;
  throw new Error(`The daemon ${problem}.${advice} The end of ${options.paths.log}:\n${tail}`);
}

/**
 * Signals a process, if it is still there.
 *
 * @param pid - The process id; the caller has just seen that it is the owner's.
 * @param signal - The signal.
 */
function signalProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error;
    }
  }
}

/**
 * Ends a process: SIGTERM, then SIGKILL if it does not exit in time.
 *
 * @param owner - The process.
 * @param timeoutMs - How long it has to exit, in milliseconds.
 * @param pollIntervalMs - How often to look, in milliseconds.
 * @returns Nothing once it has ended, or has been killed.
 */
async function endProcess(owner: ProcessId, timeoutMs: number, pollIntervalMs: number): Promise<void> {
  const isRunning = async () => (await presenceOf(owner)) === Presence.Running;
  const waitUntilGone = async (waitMs: number) => {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && (await presenceOf(owner)) !== Presence.Gone) {
      await sleep(pollIntervalMs);
    }
  };
  if (await isRunning()) {
    signalProcess(owner.pid, 'SIGTERM');
  }
  await waitUntilGone(timeoutMs);
  if (await isRunning()) {
    signalProcess(owner.pid, 'SIGKILL');
    await waitUntilGone(DAEMON_DEFAULTS.stopTimeoutMs);
  }
}

/**
 * Ends the owner of a state dir, if it is still the one that was looked at.
 *
 * @param paths - The state dir's files.
 * @param state - The owner's state, as it was read.
 * @param settings - How long to wait.
 * @returns Nothing once it has ended.
 * @throws If the platform cannot tell whether the process is that owner.
 */
async function endOwner(paths: StatePaths, state: DaemonState, settings: DaemonSettings): Promise<void> {
  if ((await presenceOf(state)) === Presence.Unknown) {
    throw unprovenError(state.pid, paths);
  }
  await endProcess(state, settings.stopTimeoutMs, settings.pollIntervalMs);
}

/**
 * Makes the error for a process that may not be the owner.
 *
 * @param pid - Its pid.
 * @param paths - The state dir's files.
 * @returns The error.
 */
function unprovenError(pid: number, paths: StatePaths): Error {
  return new Error(
    `Cannot prove that pid ${pid} is the daemon, so it was not stopped. ` +
      `If it is, end it yourself. If it is not, delete ${paths.state} and ${paths.lock}.`,
  );
}

/**
 * Names the process that owns the state dir, by its lock, or by its state file when somebody removed the lock.
 *
 * @param paths - The state dir's files.
 * @returns The process, or null when there is none.
 */
async function findOwner(paths: StatePaths): Promise<LockHolder | null> {
  const holder = await lockHolder(paths);
  const state = await readState(paths);
  if (holder !== null || state === null) {
    return holder;
  }
  const { pid, processStart } = state;
  const presence = await presenceOf(state);
  return presence === Presence.Gone ? null : { pid, processStart, isProven: presence === Presence.Running };
}

/**
 * Stops the process that owns the state dir: SIGTERM, then SIGKILL if it does not exit in time. A start that has begun
 * is ended too, so nothing owns the state dir afterwards until somebody starts it anew.
 *
 * @param paths - The state dir's files.
 * @param [settings] - How long to wait.
 * @returns The state it stopped, or null when nothing was running.
 * @throws If the platform cannot tell whether the process is the one that owns the state dir.
 *
 * @remarks
 * An owner that is still starting is given `startTimeoutMs` more, to finish and close its store.
 */
export async function stopDaemon(
  paths: StatePaths,
  settings: Partial<DaemonSettings> = {},
): Promise<DaemonState | null> {
  const { startTimeoutMs, stopTimeoutMs, pollIntervalMs } = { ...DAEMON_DEFAULTS, ...settings };
  await endEpoch(paths);
  const owner = await findOwner(paths);
  if (owner === null) {
    return null;
  }
  if (owner.isProven === false) {
    throw unprovenError(owner.pid, paths);
  }
  const state = await readState(paths);
  const isListening = state?.pid === owner.pid && state.processStart === owner.processStart;
  await endProcess(owner, isListening ? stopTimeoutMs : startTimeoutMs + stopTimeoutMs, pollIntervalMs);
  return isListening ? state : null;
}
