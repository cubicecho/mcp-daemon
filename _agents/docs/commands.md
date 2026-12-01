# Commands and settings

The commands and flags `runCli` gives the bin, what each prints and exits with, and the settings an app can override.

## Commands

| Command | Does | Exit code |
| --- | --- | --- |
| none, or `stdio` | An MCP server on stdin and stdout, bridged to the local daemon, which it starts if none runs | 0 once stdin closes |
| `serve` | The app's HTTP server in the foreground, until SIGTERM or SIGINT | 0 after a clean stop, 1 when another process holds the lock, or the lock is lost |
| `daemon start` | Starts the daemon detached and waits until it answers, or finds the one that runs | 0 |
| `daemon stop` | Ends every start under way; SIGTERM to the process that owns the state dir, then SIGKILL after `stopTimeoutMs` | 0, also when nothing runs |
| `daemon status` | Prints mode, version, pid, URL and start time | 0 when running, 1 when not |
| `--help`, `-h` or `help` | Prints the usage | 0 |
| Anything else | Prints the usage | 1 |

`daemon run` is what a bridge spawns, and isn't in the usage text. It exits 75 when another process holds the lock, a stop ended its start, or the lock is lost.

Everything the package prints goes to stderr, `daemon status` included. stdout carries only MCP messages.

An unknown flag, a missing value or a start that fails makes `runCli` reject.

## Flags

The app's flags are `options`, in the form `parseArgs` from `node:util` takes. They are passed on to a daemon the bridge starts, and the parsed values go to `stateDir`, `serve` and `endpoint`. `runCli` reads these itself, so an app can't define them:

| Flag | Used by | Does |
| --- | --- | --- |
| `--url <endpoint>` | `stdio` | Bridges to this MCP endpoint and starts nothing |
| `--key <key>` | `stdio` with `--url` | Sent as `Authorization: Bearer <key>` |
| `--host`, `--port` | `serve` | The address to listen on. The daemon always takes `127.0.0.1` and a free port |
| `--help`, `-h` | All | Prints the usage |

`daemon start`, `stop` and `status` need the same flags as the session, because the flags pick the state dir: `counter --data-dir /data daemon stop`.

## Settings

`settings` overrides members of `DAEMON_DEFAULTS` for the local daemon and its bridges. Each member is documented on `DaemonSettings`. Leave a key out rather than passing `undefined`.

```ts
import { defaultStateDir, type McpCliApp, runCli } from '@cubicecho/mcp-daemon';

export async function run(serve: McpCliApp['serve']): Promise<number> {
  return runCli({
    name: 'notes',
    version: '1.0.0',
    stateDir: () => defaultStateDir('notes', 'default'),
    serve,
    // The store migrates on open, which may take a while.
    settings: { startTimeoutMs: 120_000, stopTimeoutMs: 30_000 },
  });
}
```

`runCli` takes the daemon's address and its endpoint path from the defaults, whatever `mcpPath` and `daemonHost` say in `settings`, and uses no settings with `--url`. To move the endpoint, give `endpoint`.

Windows is untested.
