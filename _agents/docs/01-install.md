# Install and write the bin

What to install, the smallest bin that runs all three modes, and how an MCP client starts it.

```sh
npm install @cubicecho/mcp-daemon @cubicecho/mcp-host zod
```

The MCP SDK v2 (`@modelcontextprotocol/client` and `@modelcontextprotocol/server`, `^2.4`) is a required peer, which npm installs with the package; the bridge uses its stdio server and streamable HTTP client transports. Serve the app's MCP endpoint with `@cubicecho/mcp-host`, which answers clients of both protocol eras on one URL, and import SDK types from it rather than adding `@modelcontextprotocol/*` packages to the app. The package is ESM only.

## The bin

`runCli` parses the command line, picks the mode and returns the exit code. The app gives it a version, its own flags, a state dir and a `serve` function:

```ts
#!/usr/bin/env node
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { type AppValues, defaultStateDir, type RunningServer, runCli, type ServeOptions } from '@cubicecho/mcp-daemon';
import { createMcpHttpHandler, createMcpServer } from '@cubicecho/mcp-host';

const VERSION = '1.0.0';

/** The data dir as an absolute path, since it names the state dir. */
function dataDirOf(values: AppValues): string {
  return path.resolve(String(values['data-dir'] ?? 'data'));
}

/** Runs only in the process that owns the store, so this is where the store is opened. */
async function startServer({ host, port, bridgeToken }: ServeOptions): Promise<RunningServer> {
  let count = 0;
  const mcp = createMcpHttpHandler(
    createMcpServer({
      name: 'counter',
      version: VERSION,
      register(server) {
        server.registerTool('count', { description: 'Counts up.' }, () => {
          count += 1;
          return { content: [{ type: 'text', text: String(count) }] };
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
  await new Promise<void>((resolve) => server.listen(port ?? 3000, host ?? '127.0.0.1', resolve));

  return {
    port: (server.address() as AddressInfo).port,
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

`createMcpServer` runs once per process here, and its `register` once per request: build anything costly outside `register`.

Point `bin` in the app's `package.json` at the built file. An MCP client runs it with no command:

```json
{ "mcpServers": { "counter": { "command": "counter", "args": ["--data-dir", "/path/to/data"] } } }
```

Every client that starts it with the same data dir shares one daemon, and so one open store.

## Pick a page

| The work is | Read |
| --- | --- |
| Writing or fixing `serve`, and telling clients what changed | [Writing serve](writing-serve.md) |
| Commands, flags, exit codes, settings | [Commands and settings](commands.md) |
| Choosing `stateDir`; the lock, the state file, upgrades | [State dir and lifecycle](state-dir.md) |
| What a client sees when the daemon restarts | [Reconnecting](reconnecting.md) |
| Starting a daemon or a bridge without `runCli` | [Using the parts](using-the-parts.md) |

Read [common mistakes](common-mistakes.md) in every case: most of them fail silently.
