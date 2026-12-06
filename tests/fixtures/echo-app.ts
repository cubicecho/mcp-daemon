// A minimal MCP app on runCli, as an app's bin would be. Its tools answer with the pid of the process that serves
// them, so a test can tell which process a bridge reached. It serves both protocol eras through @cubicecho/mcp-host,
// statelessly, so the resources a 2025-era client subscribed to are kept per process.
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createMcpHttpHandler, createMcpServer, ProtocolEra } from '@cubicecho/mcp-host';
import express from 'express';
import { runCli } from '../../src/index.ts';

const VERSION = process.env.ECHO_APP_VERSION ?? '1.0.0';
/** How long the slow tool and the slow prompt take. */
const SLOW_MS = 1500;

/** The resources subscribed to in this process. */
const subscribed = new Set<string>();
/** Tells open `subscriptions/listen` streams that the tool list changed; set once the door is built. */
let toolsChanged: () => void = () => {};

/**
 * Says which process this is.
 *
 * @returns The pid and version, as JSON.
 */
function whoami(): string {
  return JSON.stringify({ pid: process.pid, version: VERSION });
}

const factory = createMcpServer({
  name: 'echo-app',
  version: VERSION,
  capabilities: { resources: { subscribe: true }, tools: { listChanged: true } },
  register(server, { era }) {
    server.registerTool('whoami', { description: 'The pid and version of the serving process.' }, () => ({
      content: [{ type: 'text', text: whoami() }],
    }));
    server.registerTool('subscriptions', { description: 'The resources subscribed to in this process.' }, () => ({
      content: [{ type: 'text', text: JSON.stringify([...subscribed]) }],
    }));
    server.registerTool('touch', { description: 'Announces a change to the tool list.' }, () => {
      toolsChanged();
      return { content: [{ type: 'text', text: whoami() }] };
    });
    server.registerTool('slow', { description: 'As whoami, slowly.' }, async () => {
      await sleep(SLOW_MS);
      return { content: [{ type: 'text', text: whoami() }] };
    });
    server.registerPrompt('slow', { description: 'As whoami, slowly.' }, async () => {
      await sleep(SLOW_MS);
      return { messages: [{ role: 'user', content: { type: 'text', text: whoami() } }] };
    });
    // 2026-07-28 has no resources/subscribe: its clients open subscriptions/listen instead.
    if (era === ProtocolEra.Legacy) {
      server.server.setRequestHandler('resources/subscribe', (request) => {
        subscribed.add(request.params.uri);
        return {};
      });
    }
  },
});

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
    const mcp = createMcpHttpHandler(factory);
    toolsChanged = () => mcp.notify.toolsChanged();
    const app = express();
    app.all(process.env.ECHO_APP_PATH ?? '/mcp', express.json(), async (req, res) => {
      if (req.headers.authorization !== `Bearer ${bridgeToken}`) {
        res.status(401).json({ error: 'unauthenticated' });
        return;
      }
      await mcp(req, res);
    });
    const listening = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const server = app.listen(port ?? 0, host ?? '127.0.0.1', () => resolve(server));
    });
    return {
      port: (listening.address() as AddressInfo).port,
      close: async () => {
        await sleep(Number(process.env.ECHO_APP_CLOSE_MS ?? 0));
        await mcp.close();
        listening.close();
        listening.closeAllConnections();
        console.error('closed');
      },
    };
  },
});
process.exit(code);
