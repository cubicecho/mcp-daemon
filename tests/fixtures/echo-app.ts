// A minimal MCP app on runCli, as an app's bin would be: one tool, `whoami`, which answers with the pid of the
// process that serves it, so a test can tell which process a bridge reached.
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { runCli } from '../../src/index.ts';

const VERSION = process.env.ECHO_APP_VERSION ?? '1.0.0';

const code = await runCli({
  name: 'echo-app',
  version: VERSION,
  options: { 'state-dir': { type: 'string' } },
  stateDir: (values) => String(values['state-dir']),
  serve: async ({ host, port, bridgeToken }) => {
    const app = express();
    app.use(express.json());
    app.all('/mcp', async (req, res) => {
      if (req.headers.authorization !== `Bearer ${bridgeToken}`) {
        res.status(401).json({ error: 'unauthenticated' });
        return;
      }
      if (req.method !== 'POST') {
        res.status(405).end();
        return;
      }
      const server = new McpServer({ name: 'echo-app', version: VERSION });
      server.registerTool('whoami', { description: 'The pid and version of the serving process.' }, () => ({
        content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, version: VERSION }) }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
    const listening = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const server = app.listen(port ?? 0, host ?? '127.0.0.1', () => resolve(server));
    });
    return {
      port: (listening.address() as AddressInfo).port,
      close: () => new Promise<void>((resolve) => listening.close(() => resolve())),
    };
  },
});
process.exit(code);
