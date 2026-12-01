/** How a stdio bridge waits for, and talks to, the daemon. */
export interface DaemonSettings {
  /** How long a bridge waits for a daemon it started to answer, before giving up. */
  startTimeoutMs: number;
  /** How often a bridge looks again while it waits. */
  pollIntervalMs: number;
  /** How long `daemon stop` waits for the process to exit after SIGTERM, before SIGKILL. */
  stopTimeoutMs: number;
  /** How long one health check may take. */
  healthTimeoutMs: number;
  /**
   * The path a bridge requests to see that the server is up. Any HTTP answer counts, a 401 or 404 included: the state
   * file already says which process owns the store, so the app needs no route of its own for it.
   */
  healthPath: string;
  /** The path of the MCP endpoint a bridge forwards to, unless the app's `endpoint` names another. */
  mcpPath: string;
  /** The address a detached daemon listens on. Anything but a loopback one lets other machines reach it. */
  daemonHost: string;
  /** How often a bridge looks whether the daemon it talks to is still the one running. */
  watchIntervalMs: number;
  /** How long a new daemon may take to answer the handshake a bridge repeats on reconnecting. */
  handshakeTimeoutMs: number;
  /** How many times a request lost with its connection is sent again before the client gets an error. */
  maxResends: number;
  /** How long a bridge waits, after one request is refused, for those sent with it to be refused too. */
  refusalGraceMs: number;
  /** How many lines of the daemon's log a failed start prints. */
  logTailLines: number;
}

/** The settings a daemon and its bridges use where nothing overrides them. */
export const DAEMON_DEFAULTS: Readonly<DaemonSettings> = Object.freeze({
  startTimeoutMs: 20_000,
  pollIntervalMs: 100,
  stopTimeoutMs: 5000,
  healthTimeoutMs: 1000,
  healthPath: '/healthz',
  mcpPath: '/mcp',
  daemonHost: '127.0.0.1',
  watchIntervalMs: 1000,
  handshakeTimeoutMs: 10_000,
  maxResends: 1,
  refusalGraceMs: 50,
  logTailLines: 20,
});
