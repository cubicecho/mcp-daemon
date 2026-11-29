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
  /** The MCP endpoint a bridge forwards to, unless the app names another. */
  mcpPath: string;
  /** The address a detached daemon listens on: loopback only. */
  daemonHost: string;
  /** How many lines of the daemon's log a failed start prints. */
  logTailLines: number;
}

export const DAEMON_DEFAULTS: Readonly<DaemonSettings> = Object.freeze({
  startTimeoutMs: 20_000,
  pollIntervalMs: 100,
  stopTimeoutMs: 5000,
  healthTimeoutMs: 1000,
  healthPath: '/healthz',
  mcpPath: '/mcp',
  daemonHost: '127.0.0.1',
  logTailLines: 20,
});
