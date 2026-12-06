# Common mistakes

Mistakes that type-check and mostly fail silently, each with what happens and the fix.

- [Opening the store outside serve](#opening-the-store-outside-serve)
- [A relative path as the state dir's key](#a-relative-path-as-the-state-dirs-key)
- [A flag that picks the store but not the state dir](#a-flag-that-picks-the-store-but-not-the-state-dir)
- [XDG_STATE_HOME in the shell only](#xdg_state_home-in-the-shell-only)
- [Changing environment variables while a daemon runs](#changing-environment-variables-while-a-daemon-runs)
- [Rebuilding without a new version](#rebuilding-without-a-new-version)
- [Not accepting the bridge token](#not-accepting-the-bridge-token)
- [Returning the port that was asked for](#returning-the-port-that-was-asked-for)
- [A close that waits for open connections](#a-close-that-waits-for-open-connections)
- [Printing to stdout](#printing-to-stdout)
- [runCli as a subcommand of a larger bin](#runcli-as-a-subcommand-of-a-larger-bin)
- [App flags named like the package's](#app-flags-named-like-the-packages)
- [Dropping the exit code](#dropping-the-exit-code)
- [Moving the endpoint with settings](#moving-the-endpoint-with-settings)
- [Serving on an IPv6 address](#serving-on-an-ipv6-address)
- [Answering 400 to an unknown session](#answering-400-to-an-unknown-session)

## Opening the store outside serve

Every stdio session runs the whole bin, so a store opened at the top of the module is opened by every bridge and by the daemon. Open it inside `serve`, which runs only in the process that holds the lock, and import a module that opens it on load from there:

```ts
import type { RunningServer, ServeOptions } from '@cubicecho/mcp-daemon';

declare function openStore(dir: string): Promise<{ close(): Promise<void> }>;
declare function listen(options: ServeOptions): Promise<RunningServer>;

export async function serve(options: ServeOptions): Promise<RunningServer> {
  const store = await openStore('/data');
  const server = await listen(options);
  return {
    port: server.port,
    close: async () => {
      await server.close();
      await store.close();
    },
  };
}
```

## A relative path as the state dir's key

`defaultStateDir` hashes the key as given, so `data` names one state dir in every working directory and two projects share one daemon. Resolve it first: `defaultStateDir('notes', path.resolve(dataDir))`.

## A flag that picks the store but not the state dir

With `--workspace` left out of the key, a session started with `--workspace b` gets the daemon already running for `--workspace a`, and nothing says so. Flags reach only the daemon a session starts. Put each one that picks the store in the key:

```ts
import path from 'node:path';
import { type AppValues, defaultStateDir } from '@cubicecho/mcp-daemon';

export function stateDir(values: AppValues): string {
  const dataDir = path.resolve(String(values['data-dir'] ?? 'data'));
  return defaultStateDir('notes', JSON.stringify([dataDir, values.workspace]));
}
```

## XDG_STATE_HOME in the shell only

MCP clients often start a server with a reduced environment; the SDK's `StdioClientTransport` passes on `HOME` and `PATH` but not `XDG_STATE_HOME`. A daemon started from a shell that sets it then has another state dir, and two daemons open one store. Where that can happen, build the path yourself instead:

```ts
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';

export function stateDirOf(dataDir: string): string {
  const hash = createHash('sha256').update(path.resolve(dataDir)).digest('hex');
  return path.join(homedir(), '.local', 'state', 'notes', hash);
}
```

The state dir is also per user and per machine, so it doesn't protect a store that two users or two machines open.

## Changing environment variables while a daemon runs

The daemon keeps the environment of the session that started it. An `env` block in another client's config, or a changed API key, has no effect until the daemon restarts. After changing it, run `daemon stop`.

## Rebuilding without a new version

Daemons are compared by `version` alone, so after a rebuild with the same version every session still reaches the old code. Run `daemon stop` after each build, or make `version` change in development.

## Not accepting the bridge token

The daemon starts and counts as healthy, since a 401 is an answer, and then every session fails on its first request. Accept `Authorization: Bearer <bridgeToken>` before the app's own auth, as in [Writing serve](writing-serve.md).

## Returning the port that was asked for

The daemon is told port `0`. Returning it writes `http://127.0.0.1:0` in the state file, and each session fails after `startTimeoutMs` while the daemon runs on. Return the port that was taken: `(server.address() as AddressInfo).port`.

## A close that waits for open connections

`http.Server.close()` waits for connections to end, and each bridge to an app that serves SSE holds one open. `daemon stop` then takes `stopTimeoutMs` and kills the process, so the store isn't closed. Call `closeAllConnections()` too:

```ts
import type { Server } from 'node:http';

export async function close(server: Server): Promise<void> {
  server.close();
  server.closeAllConnections();
}
```

## Printing to stdout

In stdio mode, a `console.log` at the top of the bin reaches the MCP client as a broken message. Use `console.error`. Inside `serve` stdout is safe: in the daemon it goes to the log.

## runCli as a subcommand of a larger bin

With `runCli(app, process.argv.slice(3))` behind `my-app mcp`, the bridge spawns `my-app daemon run` without the `mcp`, so no daemon starts. Give the MCP app a bin of its own.

## App flags named like the package's

`url`, `key`, `host`, `port` and `help` in `options` are replaced by the package's own, with its types and no error: a boolean `key` then asks for a value. Use other names.

## Dropping the exit code

`await runCli(app)` without `process.exit` exits 0 for `daemon status` when nothing runs. Pass the code on: `process.exit(await runCli(app))`.

## Moving the endpoint with settings

`settings: { mcpPath: '/x' }` type-checks, and bridges still call `/mcp`. Give `endpoint: () => '/x'`.

## Serving on an IPv6 address

With `serve --host ::` or `--host ::1`, the URL in the state file has no brackets, so sessions can't reach the server and time out. Use `--host 0.0.0.0` or `127.0.0.1`.

## Answering 400 to an unknown session

An app that keeps sessions for 2025-era clients: after a restart behind `--url`, a bridge sends the old session id. With a 400 every later request fails until the client restarts; with a 404 the bridge starts a new session.
