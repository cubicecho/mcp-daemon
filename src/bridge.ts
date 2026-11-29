import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/** Where a bridge forwards to. */
export interface BridgeTarget {
  /** The MCP endpoint: the daemon's /mcp, or a remote server's. */
  url: string;
  /** Sent with every request, such as `Authorization`. */
  headers?: Record<string, string>;
}

/** The two ends of a bridge, for a caller that brings its own (tests). */
export interface BridgeEnds {
  /** The MCP client's side: stdio by default. */
  client?: Transport;
  /** The server's side: streamable HTTP to the target by default. */
  server?: Transport & { setProtocolVersion?: (version: string) => void };
}

/** A running bridge. */
export interface Bridge {
  /** Settles when either side closes; the other is closed with it. */
  closed: Promise<void>;
  close(): Promise<void>;
}

/**
 * Tells whether a message answers `initialize`, and with which protocol version.
 *
 * @param message - A message from the server.
 * @returns The negotiated version, or undefined for any other message.
 */
function negotiatedVersion(message: JSONRPCMessage): string | undefined {
  const result = 'result' in message ? (message.result as { protocolVersion?: unknown }) : undefined;
  return typeof result?.protocolVersion === 'string' ? result.protocolVersion : undefined;
}

/**
 * Passes MCP messages between this process's stdio and an HTTP MCP endpoint, unchanged.
 *
 * @param target - Where to forward to.
 * @param [ends] - The transports to join, when not stdio and HTTP.
 * @returns The bridge, once both sides have started.
 *
 * @remarks
 * Nothing is parsed beyond `initialize`'s answer, whose protocol version the HTTP side must then send as a header.
 * stdout carries only MCP messages; anything the bridge has to say goes to stderr.
 */
export async function startBridge(target: BridgeTarget, ends: BridgeEnds = {}): Promise<Bridge> {
  const client = ends.client ?? new StdioServerTransport();
  const server =
    ends.server ?? new StreamableHTTPClientTransport(new URL(target.url), { requestInit: { headers: target.headers } });

  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let isClosing = false;
  const close = async () => {
    if (isClosing) {
      return;
    }
    isClosing = true;
    await Promise.allSettled([client.close(), server.close()]);
    resolveClosed();
  };

  client.onmessage = (message: JSONRPCMessage) => {
    server.send(message).catch((error: unknown) => {
      console.error(`[mcp-daemon] could not forward to ${target.url}: ${String(error)}`);
    });
  };
  server.onmessage = (message: JSONRPCMessage) => {
    const version = negotiatedVersion(message);
    if (version !== undefined) {
      server.setProtocolVersion?.(version);
    }
    client.send(message).catch((error: unknown) => {
      console.error(`[mcp-daemon] could not write to stdout: ${String(error)}`);
    });
  };
  client.onclose = () => void close();
  if (ends.client === undefined) {
    // The SDK's stdio transport does not report the client hanging up; stdin ending is that.
    process.stdin.once('end', () => void close());
  }
  server.onclose = () => void close();
  server.onerror = (error) => console.error(`[mcp-daemon] ${target.url}: ${error.message}`);
  client.onerror = (error) => console.error(`[mcp-daemon] stdio: ${error.message}`);

  await server.start();
  await client.start();
  return { closed, close };
}
