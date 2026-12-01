# Writing serve

What the app's `serve` function is given, what it must do, and a version with MCP sessions so that server notifications reach the client.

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

## With sessions

The bin in [Install](01-install.md) is stateless: one MCP server per request, so nothing can be sent to the client outside an answer. To send notifications, such as `list_changed` or resource updates, keep a transport per session. The bridge holds the session's SSE stream open and passes notifications on.

```ts
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RunningServer, ServeOptions } from '@cubicecho/mcp-daemon';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

function buildMcpServer(): McpServer {
  const mcp = new McpServer({ name: 'notes', version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } });
  mcp.registerTool('ping', { description: 'Answers pong.' }, () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return mcp;
}

export async function startServer({ host, port, bridgeToken }: ServeOptions): Promise<RunningServer> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${bridgeToken}`) {
      response.writeHead(401).end();
      return;
    }
    const sessionId = request.headers['mcp-session-id'];
    const known = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
    if (known !== undefined) {
      await known.handleRequest(request, response);
      return;
    }
    if (sessionId !== undefined) {
      // 404, not 400: it tells the bridge to start a new session.
      response.writeHead(404).end();
      return;
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => void sessions.set(id, transport),
    });
    transport.onclose = () => void sessions.delete(transport.sessionId ?? '');
    await buildMcpServer().connect(transport);
    await transport.handleRequest(request, response);
  });
  await new Promise<void>((resolve) => server.listen(port ?? 3000, host ?? '127.0.0.1', resolve));

  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      server.close();
      server.closeAllConnections();
      // Close the store here.
    },
  };
}
```
