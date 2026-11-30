// One bin, three run modes for an MCP app: `serve` (HTTP, foreground), `daemon` (the same server, detached, owning
// the app's store) and `stdio` (the default: a thin MCP-over-stdio bridge to the daemon, which it starts if needed).
export {
  type Bridge,
  type BridgeEnds,
  type BridgeOptions,
  type BridgeSource,
  type BridgeTarget,
  startBridge,
} from './bridge.ts';
export { type AppValues, type McpCliApp, runCli } from './cli.ts';
export {
  type EnsureDaemonOptions,
  ensureDaemon,
  type RunningServer,
  type RunServerOptions,
  runServer,
  type Serve,
  type ServeOptions,
  stopDaemon,
} from './daemon.ts';
export { DAEMON_DEFAULTS, type DaemonSettings } from './defaults.ts';
export { type DaemonState, defaultStateDir, RunMode, readState, type StatePaths, statePaths } from './state.ts';
