# @cubicecho/mcp-daemon

One bin, three run modes for an MCP app that keeps its own store (a database, a data dir):

| Command | Does |
| --- | --- |
| *(none)* or `stdio` | An MCP server on stdin/stdout that forwards to the local daemon, starting it if none runs |
| `serve` | The app's HTTP server in the foreground (`--host`, `--port`) |
| `daemon start` / `stop` / `status` | The same server, detached, on 127.0.0.1 and a free port |

Every stdio session, in every MCP client, shares one daemon, so only one process ever opens the store. That makes
an in-process database such as PGlite or SQLite safe behind a stdio MCP server, which would otherwise be started
once per session.

```
MCP client A ─stdio─► bridge ─┐
MCP client B ─stdio─► bridge ─┼─ HTTP /mcp ─► daemon (the app's server) ─► the store
MCP client C ─stdio─► bridge ─┘
```

## Using it

```sh
npm install @cubicecho/mcp-daemon @modelcontextprotocol/client @modelcontextprotocol/server
```

The MCP SDK is a peer, at v2 (`^2.4`): the bridge uses its streamable HTTP client and stdio server transports.

The app's bin hands `runCli` its version, its own flags, where to keep the daemon's files, and how to start its
HTTP server:

```ts
#!/usr/bin/env node
import { defaultStateDir, runCli } from '@cubicecho/mcp-daemon';

const code = await runCli({
  name: 'my-app',
  version: VERSION,
  options: { 'data-dir': { type: 'string' } },
  stateDir: (values) => defaultStateDir('my-app', dataDirOf(values)),
  serve: ({ mode, host, port, bridgeToken }, values) => startServer({ dataDir: dataDirOf(values), host, port, bridgeToken }),
});
process.exit(code);
```

`serve` must:

- listen on `host` and `port` when given (the daemon passes `127.0.0.1` and `0`), and resolve with the port it took
  and a `close()`;
- accept `Authorization: Bearer <bridgeToken>` on its MCP endpoint, beside whatever auth it already has.

An MCP client config then runs the bin with no command:

```json
{ "mcpServers": { "my-app": { "command": "my-app", "args": ["--data-dir", "/path/to/data"] } } }
```

`--url <endpoint> --key <key>` makes the bridge forward to a server elsewhere instead, starting nothing.

## How it works

- **A lock per state dir.** `serve` and the daemon both take `daemon.lock` (a file holding the pid, hard-linked into
  place) before starting the app, so a foreground `serve` and a daemon cannot both open the store. A dead owner's lock
  is taken over, by one process at a time.
- **A state file.** Once the server listens, `daemon.json` records its pid, URL, version, mode and a random bridge
  token. It is written owner-only (0600) in an owner-only dir.
- **Finding or starting the daemon.** A bridge reads the state file and checks the process is alive and its server
  answers HTTP (any status). If not, it spawns `daemon run` detached, its output appended to `daemon.log`, and waits
  for the state file. Two bridges starting at once both spawn; the lock lets one run and the other exit. An owner that
  is shutting down is waited for, and a start that fails is reported at once with the end of the log.
- **Upgrades.** A new session whose version differs from a running daemon's stops it and starts its own. Sessions
  already running move to the new daemon and never replace one. A foreground `serve` is used as it is.
- **The bridge** passes JSON-RPC messages unchanged between the SDK's stdio server transport and its streamable HTTP
  client transport. It reads the client's protocol era from its first message:
  - **A 2025-era client** opens with `initialize`. The bridge sets the negotiated protocol version on the HTTP side,
    and server-to-client notifications reach the client through the HTTP side's SSE stream when the app serves live
    sessions.
  - **A 2026-07-28 client** opens with anything else. Each of its requests carries the protocol version and its
    capabilities in its `_meta` envelope, which the HTTP side turns into headers, so nothing is negotiated and nothing
    is cached. Change notifications come on the `subscriptions/listen` streams it opens.
- **Reconnecting.** When the daemon crashes, stops or is replaced, the bridge connects to the next one. It looks at the
  state file every second, and an idle bridge starts nothing: after `daemon stop`, the next request does. Requests
  under way are sent again once, except a tool call the daemon may have taken: the client gets an error, because the
  call may have had its effect. With `--url`, a bridge reconnects when a send fails. What else carries over depends on
  the era:
  - **2025-era:** the bridge repeats the client's handshake, resource subscriptions and log level, then sends
    `list_changed` and resource updates so the client fetches again.
  - **2026-07-28:** there is no handshake to repeat. Open `subscriptions/listen` streams wait for the next daemon,
    without starting one, and are opened there again under the same request id.

`defaultStateDir(app, key)` puts the state dir under `$XDG_STATE_HOME` (else `~/.local/state`), named by a hash of
the key. Keep it out of the data dir: that may be a network share, where a pid in a lock file means nothing.

The timeouts and paths are in `DAEMON_DEFAULTS`; override any of them with `settings`.

## Not yet

- The daemon runs until `daemon stop`; it does not exit when idle.
- With `--url`, a server lost while a request is under way is not noticed until the next send.
- After a crash, whichever session sends first starts its own version of the daemon, which may be the older one.
- Windows is untested (detached spawn and signals differ).
- A 2026-07-28 client is not told what changed while its daemon was gone: its change streams resume on the next
  daemon, but nothing is sent for the gap.
