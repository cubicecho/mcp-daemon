import { type ChildProcess, spawn } from 'node:child_process';
import { open, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { DAEMON_DEFAULTS, type DaemonSettings } from './defaults.ts';
import { ownProcess, Presence, presenceOf } from './process.ts';
import {
  acquireLock,
  type DaemonState,
  ensureStateDir,
  type LockHolder,
  lockHolder,
  newToken,
  RunMode,
  readState,
  type StatePaths,
  writeState,
} from './state.ts';

/** A daemon's exit code when another live process owns the store, told apart from a start that failed. */
const LOCK_HELD_EXIT_CODE = 75;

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
 * Takes the lock, starts the app's server and records where it listens; then stays up until SIGTERM or SIGINT.
 *
 * @param options - The state dir, the app and how to listen.
 * @returns The exit code: 0 after a clean stop; when another live process holds the lock, 1 in serve mode and
 * 75 in daemon mode.
 */
export async function runServer(options: RunServerOptions): Promise<number> {
  const log = options.log ?? ((line: string) => console.error(line));
  const taken = await acquireLock(options.paths);
  if ('heldBy' in taken) {
    log(
      `Another process (pid ${taken.heldBy.pid}) already owns ${options.paths.dir}. ${adviceOn(taken.heldBy, options.paths)}`,
    );
    return options.mode === RunMode.Daemon ? LOCK_HELD_EXIT_CODE : 1;
  }
  const { lock } = taken;
  const bridgeToken = newToken();
  let server: RunningServer;
  try {
    server = await options.serve({ mode: options.mode, host: options.host, port: options.port, bridgeToken });
  } catch (error) {
    await lock.release();
    throw error;
  }
  const host = options.host === undefined || options.host === '0.0.0.0' ? DAEMON_DEFAULTS.daemonHost : options.host;
  await writeState(options.paths, {
    ...(await ownProcess()),
    url: `http://${host}:${server.port}`,
    version: options.version,
    token: bridgeToken,
    mode: options.mode,
    startedAt: new Date().toISOString(),
  });
  log(`${options.mode} running as pid ${process.pid} on port ${server.port} (state in ${options.paths.dir})`);

  await new Promise<void>((resolve) => {
    process.once('SIGTERM', resolve);
    process.once('SIGINT', resolve);
  });
  log('Stopping');
  await server.close().catch((error: unknown) => log(`The server did not close cleanly: ${String(error)}`));
  await lock.release();
  return 0;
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
 * @returns The process; the caller waits for the state file.
 */
async function spawnDetached(paths: StatePaths, command: readonly string[]): Promise<ChildProcess> {
  await ensureStateDir(paths);
  const logFile = await open(paths.log, 'a');
  const [file, ...args] = command;
  if (file === undefined) {
    throw new Error('No command to start the daemon with');
  }
  const child = spawn(file, args, { detached: true, stdio: ['ignore', logFile.fd, logFile.fd] });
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
 * @throws If the daemon it started exits, or none answers in time.
 *
 * @remarks
 * Two bridges starting at once may both spawn a daemon; the lock lets one of them run, the other exits, and both
 * bridges find the one that won. An owner that is shutting down is waited for. A foreground `serve` that holds the
 * lock is used as it is, whatever its version.
 */
export async function ensureDaemon(options: EnsureDaemonOptions): Promise<DaemonState> {
  const settings = { ...DAEMON_DEFAULTS, ...options.settings };
  const current = await readState(options.paths);
  if (current !== null && (await isHealthy(current, settings))) {
    const isStale =
      options.isReplacing !== false && current.mode === RunMode.Daemon && current.version !== options.version;
    if (isStale === false) {
      return current;
    }
    console.error(`[mcp-daemon] replacing daemon ${current.version} with ${options.version}`);
    await stopDaemon(options.paths, settings);
  }

  const deadline = Date.now() + settings.startTimeoutMs;
  let child: ChildProcess | null = null;
  while (Date.now() < deadline) {
    const state = await readState(options.paths);
    if (state !== null && (await isHealthy(state, settings))) {
      return state;
    }
    const hasFailed = child !== null && hasExited(child) && child.exitCode !== LOCK_HELD_EXIT_CODE;
    if (hasFailed) {
      break;
    }
    const isSpawnDue = (child === null || hasExited(child)) && (await lockHolder(options.paths)) === null;
    if (isSpawnDue) {
      child = await spawnDetached(options.paths, options.command);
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
 * Stops the process that owns the state dir: SIGTERM, then SIGKILL if it does not exit in time.
 *
 * @param paths - The state dir's files.
 * @param [settings] - How long to wait.
 * @returns The state it stopped, or null when nothing was running.
 * @throws If the platform cannot tell whether the process is the one that owns the state dir.
 */
export async function stopDaemon(
  paths: StatePaths,
  settings: Partial<DaemonSettings> = {},
): Promise<DaemonState | null> {
  const { stopTimeoutMs, pollIntervalMs } = { ...DAEMON_DEFAULTS, ...settings };
  const state = await readState(paths);
  const presence = state === null ? Presence.Gone : await presenceOf(state);
  if (state === null || presence === Presence.Gone) {
    return null;
  }
  if (presence === Presence.Unknown) {
    throw new Error(
      `Cannot prove that pid ${state.pid} is the daemon, so it was not stopped. ` +
        `If it is, end it yourself. If it is not, delete ${paths.state} and ${paths.lock}.`,
    );
  }
  process.kill(state.pid, 'SIGTERM');
  const deadline = Date.now() + stopTimeoutMs;
  while (Date.now() < deadline && (await presenceOf(state)) !== Presence.Gone) {
    await sleep(pollIntervalMs);
  }
  if ((await presenceOf(state)) === Presence.Running) {
    process.kill(state.pid, 'SIGKILL');
  }
  return state;
}
