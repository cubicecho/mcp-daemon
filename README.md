<!-- AI agents: read llms.txt and _agents/docs/ for the full, version-matched API. -->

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

When the daemon crashes, stops or is upgraded, open sessions reconnect to the next one by themselves. Clients of
both protocol eras work: 2025-era clients, which open with `initialize`, and 2026-07-28 clients, which don't.

## Install

```bash
npm install @cubicecho/mcp-daemon @cubicecho/mcp-host zod
```

npm installs the MCP SDK v2 (`@modelcontextprotocol/client` and `@modelcontextprotocol/server`) with them, as peers.
Node 22.18 or later, ESM only. Windows is untested.

## Quick start

Save this as `server.mjs`. Its store is a number in memory, which every session counts up:

```js
import { createServer } from 'node:http';
import path from 'node:path';
import { createMcpHttpHandler, createMcpServer } from '@cubicecho/mcp-host';
import { defaultStateDir, runCli } from '@cubicecho/mcp-daemon';

const VERSION = '1.0.0';

// Two data dirs, two daemons.
const dataDirOf = (values) => path.resolve(String(values['data-dir'] ?? 'data'));

// Runs in the one process that owns the store: open the store here, not at the top of the file.
async function startServer({ host, port, bridgeToken }) {
  let count = 0;
  const mcp = createMcpHttpHandler(
    createMcpServer({
      name: 'counter',
      version: VERSION,
      register(server) {
        server.registerTool('count', { description: 'Counts up.' }, () => {
          count += 1;
          return { content: [{ type: 'text', text: `${count} (pid ${process.pid})` }] };
        });
      },
    }),
  );

  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${bridgeToken}`) {
      response.writeHead(401).end();
      return;
    }
    await mcp(request, response);
  });
  await new Promise((resolve) => server.listen(port ?? 3000, host ?? '127.0.0.1', resolve));

  return {
    port: server.address().port,
    close: async () => {
      await mcp.close();
      server.close();
      server.closeAllConnections();
    },
  };
}

process.exit(
  await runCli({
    name: 'counter',
    version: VERSION,
    options: { 'data-dir': { type: 'string' } },
    stateDir: (values) => defaultStateDir('counter', dataDirOf(values)),
    serve: startServer,
  }),
);
```

Start the daemon, look at it and stop it:

```bash
node server.mjs daemon start
node server.mjs daemon status
node server.mjs daemon stop
```

An MCP client runs the same file with no command, and the daemon starts when it is needed:

```json
{ "mcpServers": { "counter": { "command": "node", "args": ["/path/to/server.mjs", "--data-dir", "/path/to/data"] } } }
```

`--url <endpoint> --key <key>` bridges to a server elsewhere instead, starting nothing.

## Documentation

- [Install and write the bin](https://github.com/cubicecho/mcp-daemon/blob/main/_agents/docs/01-install.md), in TypeScript
- [Writing serve](https://github.com/cubicecho/mcp-daemon/blob/main/_agents/docs/writing-serve.md): the contract, and MCP sessions
- [Commands and settings](https://github.com/cubicecho/mcp-daemon/blob/main/_agents/docs/commands.md)
- [State dir and lifecycle](https://github.com/cubicecho/mcp-daemon/blob/main/_agents/docs/state-dir.md): the lock, the state file, upgrades
- [Reconnecting](https://github.com/cubicecho/mcp-daemon/blob/main/_agents/docs/reconnecting.md)
- [Using the parts](https://github.com/cubicecho/mcp-daemon/blob/main/_agents/docs/using-the-parts.md) without `runCli`
- [Common mistakes](https://github.com/cubicecho/mcp-daemon/blob/main/_agents/docs/common-mistakes.md)
- [Every export](https://cdn.jsdelivr.net/npm/@cubicecho/mcp-daemon/llms.txt), as `llms.txt`
- [Changelog](https://github.com/cubicecho/mcp-daemon/blob/main/CHANGELOG.md)

## License

[MIT](https://github.com/cubicecho/mcp-daemon/blob/main/LICENSE)
