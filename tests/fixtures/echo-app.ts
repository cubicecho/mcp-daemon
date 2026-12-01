// A minimal MCP app on runCli, as an app's bin would be. Its tools answer with the pid of the process that serves
// them, so a test can tell which process a bridge reached. It keeps sessions, as an app with live updates does.
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import express from 'express';
import { runCli } from '../../src/index.ts';

const VERSION = process.env.ECHO_APP_VERSION ?? '1.0.0';
/** How long the slow tool and the slow prompt take. */
const SLOW_MS = 1500;

/** Says which process this is. */
function whoami(): string {
  return JSON.stringify({ pid: process.pid, version: VERSION });
}

/** Builds the MCP server of one session. */
function buildServer(): McpServer {
  const server = new McpServer(
    { name: 'echo-app', version: VERSION },
    { capabilities: { resources: { subscribe: true }, tools: { listChanged: true } } },
  );
  const subscribed: string[] = [];
  server.registerTool('whoami', { description: 'The pid and version of the serving process.' }, () => ({
    content: [{ type: 'text', text: whoami() }],
  }));
  server.registerTool('subscriptions', { description: 'The resources this session subscribed to.' }, () => ({
    content: [{ type: 'text', text: JSON.stringify(subscribed) }],
  }));
  server.registerTool('slow', { description: 'As whoami, slowly.' }, async () => {
    await sleep(SLOW_MS);
    return { content: [{ type: 'text', text: whoami() }] };
  });
  server.registerPrompt('slow', { description: 'As whoami, slowly.' }, async () => {
    await sleep(SLOW_MS);
    return { messages: [{ role: 'user', content: { type: 'text', text: whoami() } }] };
  });
  server.server.setRequestHandler(SubscribeRequestSchema, (request) => {
    subscribed.push(request.params.uri);
    return {};
  });
  return server;
}

const code = await runCli({
  name: 'echo-app',
  version: VERSION,
  options: { 'state-dir': { type: 'string' }, label: { type: 'string', multiple: true } },
  settings: JSON.parse(process.env.ECHO_APP_SETTINGS ?? '{}'),
  stateDir: (values) => String(values['state-dir']),
  serve: async ({ host, port, bridgeToken }) => {
    if (process.env.ECHO_APP_FAILS === 'true') {
      throw new Error('told to fail');
    }
    await sleep(Number(process.env.ECHO_APP_START_MS ?? 0));
    const sessions = new Map<string, StreamableHTTPServerTransport>();
    const app = express();
    app.use(express.json());
    app.all(process.env.ECHO_APP_PATH ?? '/mcp', async (req, res) => {
      if (req.headers.authorization !== `Bearer ${bridgeToken}`) {
        res.status(401).json({ error: 'unauthenticated' });
        return;
      }
      const sessionId = req.headers['mcp-session-id'];
      const known = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
      if (known !== undefined) {
        await known.handleRequest(req, res, req.body);
        return;
      }
      if (sessionId !== undefined) {
        res.status(404).json({ error: 'no such session' });
        return;
      }
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => void sessions.set(id, transport),
      });
      await buildServer().connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
    const listening = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const server = app.listen(port ?? 0, host ?? '127.0.0.1', () => resolve(server));
    });
    return {
      port: (listening.address() as AddressInfo).port,
      close: async () => {
        await sleep(Number(process.env.ECHO_APP_CLOSE_MS ?? 0));
        listening.close();
        listening.closeAllConnections();
        console.error('closed');
      },
    };
  },
});
process.exit(code);
