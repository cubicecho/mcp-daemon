import type { JSONRPCMessage, JSONRPCNotification, JSONRPCRequest, RequestId } from '@modelcontextprotocol/client';

// Reading the JSON-RPC messages a bridge passes on. It parses no more of them than reconnecting needs.

/** The MCP methods a bridge treats specially. */
export const Method = {
  Initialize: 'initialize',
  CallTool: 'tools/call',
  Subscribe: 'resources/subscribe',
  Unsubscribe: 'resources/unsubscribe',
  SetLevel: 'logging/setLevel',
  Initialized: 'notifications/initialized',
  Cancelled: 'notifications/cancelled',
  ResourceUpdated: 'notifications/resources/updated',
  /** A 2026-07-28 change stream: held open, and opened again on the next server. */
  Listen: 'subscriptions/listen',
} as const;

/** The server's lists that a client may hold a copy of, by the capability that announces changes to them. */
const LIST_CAPABILITIES = ['tools', 'prompts', 'resources'] as const;

/** The JSON-RPC code for an error of the server's own making. */
const SERVER_ERROR_CODE = -32000;

/** An answer to a request, good or bad. */
export interface Answer {
  id: RequestId;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/**
 * Tells whether a message is a request.
 *
 * @param message - Any message.
 * @returns True when it expects an answer.
 */
export function isRequest(message: JSONRPCMessage): message is JSONRPCRequest {
  return 'method' in message && 'id' in message;
}

/**
 * Tells whether a message is a notification.
 *
 * @param message - Any message.
 * @returns True when it names a method and expects no answer.
 */
export function isNotification(message: JSONRPCMessage): message is JSONRPCNotification {
  return 'method' in message && 'id' in message === false;
}

/**
 * Reads a message as an answer.
 *
 * @param message - Any message.
 * @returns The answer, or null for a request, a notification or an error about no particular request.
 */
export function answerOf(message: JSONRPCMessage): Answer | null {
  const isAnswer = 'method' in message === false && 'id' in message && message.id !== undefined;
  return isAnswer ? (message as Answer) : null;
}

/**
 * Makes the error a client gets for a request that could not be answered.
 *
 * @param id - The request's id.
 * @param text - What went wrong.
 * @returns The message.
 */
export function errorAnswer(id: RequestId, text: string): JSONRPCMessage {
  return { jsonrpc: '2.0', id, error: { code: SERVER_ERROR_CODE, message: text } };
}

/**
 * Lists the notifications that make a client fetch again what it may hold a stale copy of.
 *
 * @param capabilities - The capabilities the client was told of, from `initialize`'s result.
 * @param subscribed - The resources it subscribed to.
 * @returns A `list_changed` for each list whose changes the server announces, and an update per resource.
 */
export function refreshNotifications(capabilities: unknown, subscribed: Iterable<string>): JSONRPCMessage[] {
  const announced = (capabilities ?? {}) as Record<string, { listChanged?: boolean } | undefined>;
  const lists = LIST_CAPABILITIES.filter((list) => announced[list]?.listChanged === true);
  return [
    ...lists.map((list): JSONRPCMessage => ({ jsonrpc: '2.0', method: `notifications/${list}/list_changed` })),
    ...[...subscribed].map(
      (uri): JSONRPCMessage => ({ jsonrpc: '2.0', method: Method.ResourceUpdated, params: { uri } }),
    ),
  ];
}
