# Writing serve

What the app's `serve` function is given, what it must do, and how to tell clients that something changed.

`serve(options, values)` starts the app's HTTP server. It runs in `serve` mode and in the daemon, never in a stdio bridge. `values` are the parsed flags, the app's own included.

| Option | In `serve` mode | In the daemon |
| --- | --- | --- |
| `mode` | `'serve'` | `'daemon'` |
| `host` | `--host`, or `undefined` for the app to choose | The `daemonHost` setting, `'127.0.0.1'` |
| `port` | `--port`, or `undefined` for the app to choose | `0`, any free port |
| `bridgeToken` | A new random token for this run | The same |

It must:

- Open the store here, and nowhere that a bridge process runs.
- Listen on `host` and `port` when given. When the app chooses the host, choose one that `127.0.0.1` reaches: bridges connect there when `host` is `undefined`.
- Accept `Authorization: Bearer <bridgeToken>` on the MCP endpoint, beside any other auth.
- Resolve once it listens, with the port it took and a `close()` that ends open connections. The state file is written when it resolves, and a bridge waits for that.
- Reject to report a failed start. The bridge that started the daemon then fails with the end of the daemon's log.

No health route is needed. Any HTTP answer, a 401 or 404 included, counts as up. The MCP endpoint is `/mcp`; an app that has it elsewhere gives `endpoint: (values) => '/other/mcp'`, or `settings: { mcpPath: '/other/mcp' }` when no flag picks it.

## Telling clients what changed

`@cubicecho/mcp-host` serves without sessions. A 2026-07-28 client opens `subscriptions/listen` streams, which the bridge passes through and holds open, and the app announces changes on them with the handler's `notify`:

```ts
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RunningServer, ServeOptions } from '@cubicecho/mcp-daemon';
import { createMcpHttpHandler, createMcpServer } from '@cubicecho/mcp-host';

const factory = createMcpServer({
  name: 'notes',
  version: '1.0.0',
  capabilities: { tools: { listChanged: true } },
  register(server) {
    server.registerTool('ping', { description: 'Answers pong.' }, () => ({ content: [{ type: 'text', text: 'pong' }] }));
  },
});

export async function startServer({ host, port, bridgeToken }: ServeOptions): Promise<RunningServer> {
  const mcp = createMcpHttpHandler(factory);
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${bridgeToken}`) {
      response.writeHead(401).end();
      return;
    }
    await mcp(request, response);
  });
  await new Promise<void>((resolve) => server.listen(port ?? 3000, host ?? '127.0.0.1', resolve));
  // When the tool list changes, call mcp.notify.toolsChanged(); promptsChanged(), resourcesChanged() and
  // resourceUpdated(uri) work the same way.

  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      await mcp.close();
      server.close();
      server.closeAllConnections();
      // Close the store here.
    },
  };
}
```

A 2025-era client is served statelessly, so nothing reaches it outside an answer. An app that must push notifications to 2025-era clients keeps a session for them: it routes with `isLegacyRequest` in front of a handler built with `legacy: 'reject'` (see mcp-host's install page), answers 404 to an unknown `mcp-session-id` so that the bridge starts a new session, and the bridge holds that session's SSE stream open.
