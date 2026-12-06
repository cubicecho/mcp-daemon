import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { JSONRPCMessage, JSONRPCRequest, RequestId, Transport } from '@modelcontextprotocol/client';
import { SdkHttpError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { DAEMON_DEFAULTS, type DaemonSettings } from './defaults.ts';
import { answerOf, errorAnswer, isNotification, isRequest, Method, refreshNotifications } from './messages.ts';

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
  /** The server's side: streamable HTTP to the target by default. Used for the first connection only. */
  server?: Transport;
}

/** Where a bridge looks when its server is gone. */
export interface BridgeSource {
  /**
   * Finds the server, starting it if need be.
   *
   * @returns Where to forward to.
   */
  connect(): Promise<BridgeTarget>;
  /**
   * Finds the server if it runs, starting nothing. Left out, the bridge only notices a loss when it sends.
   *
   * @returns Where to forward to, or null when none runs.
   */
  find?(): Promise<BridgeTarget | null>;
}

/** What a bridge may be given besides its target. */
export interface BridgeOptions extends BridgeEnds {
  /** Where to look when the server is gone; the same target by default. */
  source?: BridgeSource;
  /**
   * Overrides of the timeouts and paths.
   *
   * @defaultValue `DAEMON_DEFAULTS`
   */
  settings?: Partial<DaemonSettings>;
}

/** A running bridge. */
export interface Bridge {
  /** Settles when the client closes; the server side is closed with it. */
  closed: Promise<void>;
  /**
   * Closes both sides.
   *
   * @returns Nothing once they are closed.
   */
  close(): Promise<void>;
}

/**
 * The protocol era of the client on the other end of stdio, read from its first message.
 *
 * - `legacy`: it opened with `initialize` (2025 and earlier). The handshake, subscriptions and log level are
 *   repeated to each new server.
 * - `modern`: anything else (2026-07-28). Every request carries what the server needs in its `_meta` envelope,
 *   so a new server needs no handshake and every message passes through unchanged.
 */
const ClientEra = { Unknown: 'unknown', Legacy: 'legacy', Modern: 'modern' } as const;
type ClientEra = (typeof ClientEra)[keyof typeof ClientEra];

/** One connection to one server process. */
interface Connection {
  target: BridgeTarget;
  transport: Transport;
  /** Settles the bridge's own requests (the repeated handshake), by id. */
  own: Map<RequestId, (message: JSONRPCMessage) => void>;
  /** Whether the handshake was repeated on it, `notifications/initialized` included. */
  isReady: boolean;
}

/** A client request not yet answered. */
interface Pending {
  message: JSONRPCRequest;
  /** The connection it went out on; null until then. */
  connection: Connection | null;
  /** How many times it was sent again. */
  resends: number;
}

/** What a failed send says about the server. */
const SendFailure = {
  /** The server never took the message: it is gone, or no longer knows the session. */
  Refused: 'refused',
  /** The connection broke; the message may have been taken. */
  Broken: 'broken',
  /** The server is there and answered with an error. */
  Answered: 'answered',
} as const;
type SendFailure = (typeof SendFailure)[keyof typeof SendFailure];

/** The HTTP statuses a bridge tells apart. */
const HttpStatus = { Unauthorized: 401, NotFound: 404 } as const;
/** HTTP statuses that refuse a message before reading it: an unknown token (another daemon's), an unknown session. */
const REFUSED_STATUSES: readonly unknown[] = [HttpStatus.Unauthorized, HttpStatus.NotFound];
/** The error code of a connection nobody accepts. */
const CONNECTION_REFUSED = 'ECONNREFUSED';
/** The error codes of a connection that broke. */
const BROKEN_CODES: readonly unknown[] = ['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'];
/** What the ids of the bridge's own requests start with, so they never meet a client's. */
const OWN_ID_PREFIX = 'mcp-daemon:';

/**
 * Reads what a failed send says about the server.
 *
 * @param error - What the transport threw.
 * @returns The kind of failure.
 */
function failureOf(error: unknown): SendFailure {
  if (error instanceof SdkHttpError) {
    return REFUSED_STATUSES.includes(error.status) ? SendFailure.Refused : SendFailure.Answered;
  }
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  if (cause?.code === CONNECTION_REFUSED) {
    return SendFailure.Refused;
  }
  return BROKEN_CODES.includes(cause?.code) ? SendFailure.Broken : SendFailure.Answered;
}

/**
 * Says what went wrong, for a log line or an error answer.
 *
 * @param error - Anything thrown.
 * @returns Its message.
 */
function textOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Joins a client to a server, and to the server that follows when that one is gone. */
class ReconnectingBridge implements Bridge {
  readonly closed: Promise<void>;
  private readonly client: Transport;
  private readonly source: BridgeSource;
  private readonly settings: DaemonSettings;
  private resolveClosed: () => void = () => {};
  private watcher: NodeJS.Timeout | undefined;
  private isClosing = false;
  /** Whether a look at the source is under way. */
  private isWatching = false;
  /** The connection in use; null while there is none. */
  private current: Connection | null = null;
  /** The connection in use or being made; null while neither. */
  private connecting: Promise<Connection> | null = null;
  /** Client requests not yet answered, by id. */
  private readonly pending = new Map<RequestId, Pending>();
  /** Server requests the client has not answered yet. */
  private readonly asked = new Set<RequestId>();
  /** The client's `initialize`, once answered: repeated to each new server. */
  private initialize: JSONRPCRequest | null = null;
  /** The capabilities that answer gave. */
  private capabilities: unknown;
  /** Whether the client has sent `notifications/initialized`. */
  private isInitialized = false;
  /** What else a new server must be told: one request per subscribed resource, and the log level. */
  private readonly session = new Map<string, JSONRPCRequest>();
  /** Numbers the bridge's own requests. */
  private ownRequests = 0;
  /** The client's era, once its first message has come. */
  private era: ClientEra = ClientEra.Unknown;

  /**
   * Sets the bridge up; `start` connects it.
   *
   * @param target - Where to forward to at first.
   * @param options - The ends, the source and the settings.
   */
  constructor(target: BridgeTarget, options: BridgeOptions) {
    this.client = options.client ?? new StdioServerTransport();
    this.source = options.source ?? { connect: async () => target };
    this.settings = { ...DAEMON_DEFAULTS, ...options.settings };
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  /**
   * Connects both sides.
   *
   * @param target - Where to forward to.
   * @param ends - The ends the caller brought.
   * @returns Nothing once messages flow.
   */
  async start(target: BridgeTarget, ends: BridgeEnds): Promise<void> {
    this.client.onmessage = (message: JSONRPCMessage) => this.onClientMessage(message);
    this.client.onclose = () => void this.close();
    this.client.onerror = (error) => console.error(`[mcp-daemon] stdio: ${error.message}`);
    this.connecting = this.open(target, ends.server);
    await this.connecting;
    await this.client.start();
    if (this.source.find !== undefined) {
      this.watcher = setInterval(() => void this.watch(), this.settings.watchIntervalMs);
      this.watcher.unref();
    }
  }

  /**
   * Closes both sides.
   *
   * @returns Nothing once they are closed.
   */
  async close(): Promise<void> {
    if (this.isClosing) {
      return;
    }
    this.isClosing = true;
    clearInterval(this.watcher);
    await Promise.allSettled([this.client.close(), this.current?.transport.close()]);
    this.resolveClosed();
  }

  /**
   * Takes a message from the client.
   *
   * @param message - The message.
   */
  private onClientMessage(message: JSONRPCMessage): void {
    if (this.era === ClientEra.Unknown) {
      const isHandshake = isRequest(message) && message.method === Method.Initialize;
      this.era = isHandshake ? ClientEra.Legacy : ClientEra.Modern;
    }
    if (isRequest(message)) {
      const entry: Pending = { message, connection: null, resends: 0 };
      this.pending.set(message.id, entry);
      void this.request(entry);
      return;
    }
    if (isNotification(message)) {
      void this.notify(message);
      return;
    }
    const answer = answerOf(message);
    const isAwaited = answer !== null && this.asked.delete(answer.id);
    // An answer to a server that is gone would reach its successor as the answer to some other question.
    if (isAwaited) {
      void this.sendOrDrop(message);
    }
  }

  /**
   * Sends a client request, reconnecting first when there is no server.
   *
   * @param entry - The request.
   * @returns Nothing once the server has taken it, or the client has been told it could not.
   */
  private async request(entry: Pending): Promise<void> {
    const { message } = entry;
    let connection: Connection;
    try {
      connection = await this.connect();
    } catch (error) {
      this.fail(entry, `Could not reach the server: ${textOf(error)}`);
      return;
    }
    const isCancelled = this.pending.get(message.id) !== entry;
    if (isCancelled) {
      return;
    }
    entry.connection = connection;
    try {
      await connection.transport.send(message);
    } catch (error) {
      await this.onRequestFailed(entry, connection, error);
    }
  }

  /**
   * Handles a client request that could not be sent.
   *
   * @param entry - The request.
   * @param connection - The connection it was sent on.
   * @param error - What the transport threw.
   * @returns Nothing once it is on its way again, or the client has been told.
   */
  private async onRequestFailed(entry: Pending, connection: Connection, error: unknown): Promise<void> {
    const isSettled = this.pending.get(entry.message.id) !== entry || entry.connection !== connection;
    if (isSettled) {
      return;
    }
    const failure = failureOf(error);
    if (failure === SendFailure.Answered) {
      this.fail(entry, textOf(error));
      return;
    }
    if (failure === SendFailure.Refused) {
      // Not sent as far as `lose` is concerned, so even a tool call may go to the next server. Requests sent with it
      // are about to be refused too, and the wait lets them say so before `lose` takes them for lost.
      entry.connection = null;
      await sleep(this.settings.refusalGraceMs);
      this.lose(connection);
      this.resend(entry, textOf(error));
      return;
    }
    this.lose(connection);
  }

  /**
   * Sends a client notification, if there is a server to take it.
   *
   * @param message - The notification.
   * @returns Nothing once it is sent or dropped.
   */
  private async notify(message: JSONRPCMessage & { method: string; params?: unknown }): Promise<void> {
    if (message.method === Method.Cancelled) {
      const requestId = (message.params as { requestId?: RequestId } | undefined)?.requestId;
      if (requestId !== undefined) {
        this.pending.delete(requestId);
      }
    }
    await this.sendOrDrop(message);
  }

  /**
   * Sends a message that is not worth reconnecting for: the next server has no use for it.
   *
   * @param message - A notification, or an answer to the server.
   * @returns Nothing once it is sent or dropped.
   */
  private async sendOrDrop(message: JSONRPCMessage): Promise<void> {
    const isInitialized = 'method' in message && message.method === Method.Initialized;
    try {
      const connection = await this.connecting;
      if (isInitialized) {
        this.isInitialized = true;
      }
      // A connection that repeated the handshake has been told already.
      const isRepeat = isInitialized && connection?.isReady === true;
      if (isRepeat === false) {
        await connection?.transport.send(message);
      }
    } catch (error) {
      console.error(`[mcp-daemon] could not forward a message: ${textOf(error)}`);
    }
  }

  /**
   * Takes a message from a server.
   *
   * @param connection - The connection it came on.
   * @param message - The message.
   */
  private onServerMessage(connection: Connection, message: JSONRPCMessage): void {
    const answer = answerOf(message);
    if (answer !== null) {
      const settleOwn = connection.own.get(answer.id);
      if (settleOwn !== undefined) {
        connection.own.delete(answer.id);
        settleOwn(message);
        return;
      }
      const entry = this.pending.get(answer.id);
      this.pending.delete(answer.id);
      if (entry !== undefined && answer.result !== undefined) {
        this.onAnswered(entry.message, answer.result, connection);
      }
    } else if (isRequest(message)) {
      this.asked.add(message.id);
    }
    this.toClient(message);
  }

  /**
   * Notes what an answered request means for a later server.
   *
   * @param request - The client's request.
   * @param result - The server's result.
   * @param connection - The connection it came on.
   */
  private onAnswered(request: JSONRPCRequest, result: Record<string, unknown>, connection: Connection): void {
    const uri = String(request.params?.uri);
    switch (request.method) {
      case Method.Initialize:
        this.initialize = request;
        this.capabilities = result.capabilities;
        this.setVersion(connection, result);
        break;
      case Method.Subscribe:
        this.session.set(`${Method.Subscribe} ${uri}`, request);
        break;
      case Method.Unsubscribe:
        this.session.delete(`${Method.Subscribe} ${uri}`);
        break;
      case Method.SetLevel:
        this.session.set(Method.SetLevel, request);
        break;
      default:
        break;
    }
  }

  /**
   * Makes a connection send the protocol version its server chose.
   *
   * @param connection - The connection.
   * @param result - The result of `initialize`.
   */
  private setVersion(connection: Connection, result: Record<string, unknown>): void {
    if (typeof result.protocolVersion === 'string') {
      connection.transport.setProtocolVersion?.(result.protocolVersion);
    }
  }

  /**
   * Gives the connection in use, or makes one.
   *
   * @returns The connection, ready for the client's messages.
   */
  private connect(): Promise<Connection> {
    if (this.connecting === null) {
      const connecting = this.source.connect().then((target) => this.open(target));
      this.connecting = connecting;
      connecting.catch(() => {
        if (this.connecting === connecting) {
          this.connecting = null;
        }
      });
    }
    return this.connecting;
  }

  /**
   * Connects to a server, repeating the client's handshake when there has been one.
   *
   * @param target - The server.
   * @param [given] - The transport to use, when the caller brought one.
   * @returns The connection.
   */
  private async open(target: BridgeTarget, given?: Transport): Promise<Connection> {
    const transport =
      given ?? new StreamableHTTPClientTransport(new URL(target.url), { requestInit: { headers: target.headers } });
    const connection: Connection = { target, transport, own: new Map(), isReady: false };
    transport.onmessage = (message: JSONRPCMessage) => this.onServerMessage(connection, message);
    transport.onerror = (error) => console.error(`[mcp-daemon] ${target.url}: ${error.message}`);
    transport.onclose = () => this.lose(connection);
    try {
      await transport.start();
      if (this.initialize !== null) {
        await this.repeatHandshake(connection, this.initialize);
      }
    } catch (error) {
      await this.discard(connection);
      throw error;
    }
    if (this.isClosing) {
      await this.discard(connection);
      throw new Error('The bridge is closed');
    }
    this.current = connection;
    this.sendParked();
    return connection;
  }

  /**
   * Sends the requests that waited for a server: a modern client's open `subscriptions/listen` streams.
   */
  private sendParked(): void {
    const parked = [...this.pending.values()].filter((entry) => this.isParked(entry));
    for (const entry of parked) {
      void this.request(entry);
    }
  }

  /**
   * Tells whether a request waits for the next server rather than starting one.
   *
   * @param entry - The request.
   * @returns True for a modern client's `subscriptions/listen` that lost its server.
   */
  private isParked(entry: Pending): boolean {
    return entry.connection === null && entry.message.method === Method.Listen && entry.resends > 0;
  }

  /**
   * Brings a new server to where the last one was with this client.
   *
   * @param connection - The connection to it.
   * @param initialize - The client's `initialize`.
   * @returns Nothing once the server is ready and the client has been told what to fetch again.
   */
  private async repeatHandshake(connection: Connection, initialize: JSONRPCRequest): Promise<void> {
    this.setVersion(connection, await this.ask(connection, initialize));
    if (this.isInitialized) {
      connection.isReady = true;
      await connection.transport.send({ jsonrpc: '2.0', method: Method.Initialized });
    }
    for (const request of this.session.values()) {
      await this.ask(connection, request).catch((error: unknown) => {
        // A resource that is gone, for one. The rest of the session still stands.
        console.error(`[mcp-daemon] could not repeat ${request.method}: ${textOf(error)}`);
      });
    }
    const subscribed = [...this.session.values()]
      .filter((request) => request.method === Method.Subscribe)
      .map((request) => String(request.params?.uri));
    for (const message of refreshNotifications(this.capabilities, subscribed)) {
      this.toClient(message);
    }
    console.error(`[mcp-daemon] reconnected to ${connection.target.url}`);
  }

  /**
   * Sends a server a request of the bridge's own.
   *
   * @param connection - The connection to it.
   * @param request - The request; its id is replaced.
   * @returns The result. Throws on an error answer, or none in time.
   */
  private async ask(connection: Connection, request: JSONRPCRequest): Promise<Record<string, unknown>> {
    this.ownRequests += 1;
    const id = `${OWN_ID_PREFIX}${this.ownRequests}`;
    const { handshakeTimeoutMs } = this.settings;
    let timer: NodeJS.Timeout | undefined;
    const answered = new Promise<JSONRPCMessage>((resolve, reject) => {
      connection.own.set(id, resolve);
      timer = setTimeout(
        () => reject(new Error(`No answer to ${request.method} in ${handshakeTimeoutMs} ms`)),
        handshakeTimeoutMs,
      );
    });
    try {
      const [message] = await Promise.all([answered, connection.transport.send({ ...request, id })]);
      const answer = answerOf(message);
      if (answer?.result === undefined) {
        throw new Error(answer?.error?.message ?? `No result for ${request.method}`);
      }
      return answer.result;
    } finally {
      clearTimeout(timer);
      connection.own.delete(id);
    }
  }

  /**
   * Gives a connection up: its requests are sent again, or answered with an error.
   *
   * @param connection - The connection; nothing happens when it is not the one in use.
   */
  private lose(connection: Connection): void {
    const isOver = this.current !== connection || this.isClosing;
    if (isOver) {
      return;
    }
    this.current = null;
    this.connecting = null;
    console.error(`[mcp-daemon] lost the server at ${connection.target.url}`);
    void this.discard(connection);
    for (const requestId of this.asked) {
      this.toClient({ jsonrpc: '2.0', method: Method.Cancelled, params: { requestId } });
    }
    this.asked.clear();
    const lost = [...this.pending.values()].filter((entry) => entry.connection === connection);
    for (const entry of lost) {
      if (entry.message.method === Method.CallTool) {
        this.fail(entry, 'The server went away during this call. It may or may not have taken effect.');
      } else if (this.era === ClientEra.Modern && entry.message.method === Method.Listen) {
        // A change stream is held open, not answered: it waits for the next server instead of starting one,
        // as a legacy client's subscriptions do, and is opened there again.
        entry.connection = null;
        entry.resends += 1;
      } else {
        this.resend(entry, 'The server went away before it answered.');
      }
    }
  }

  /**
   * Sends a lost request to the next server.
   *
   * @param entry - The request.
   * @param reason - What the client is told when it has been sent often enough.
   */
  private resend(entry: Pending, reason: string): void {
    if (entry.resends >= this.settings.maxResends) {
      this.fail(entry, reason);
      return;
    }
    entry.resends += 1;
    entry.connection = null;
    void this.request(entry);
  }

  /**
   * Closes a connection without hearing from it again.
   *
   * @param connection - The connection.
   * @returns Nothing once it is closed.
   */
  private async discard(connection: Connection): Promise<void> {
    const { transport } = connection;
    transport.onmessage = undefined;
    transport.onerror = undefined;
    transport.onclose = undefined;
    await transport.close().catch(() => {});
  }

  /**
   * Looks whether the server in use is still the one running, and picks up its successor.
   *
   * @returns Nothing once looked.
   *
   * @remarks
   * With nothing to send, a bridge waits for someone else to start the server: `daemon stop` would be pointless if
   * every idle bridge started it again.
   */
  private async watch(): Promise<void> {
    const isConnecting = this.connecting !== null && this.current === null;
    if (this.isWatching || isConnecting || this.isClosing) {
      return;
    }
    this.isWatching = true;
    try {
      const watched = this.current;
      const found = (await this.source.find?.()) ?? null;
      const isGone = watched !== null && isDeepStrictEqual(found, watched.target) === false;
      if (isGone) {
        this.lose(watched);
      }
      // A legacy session waits to be repeated; a modern client waits only through its open change streams.
      const isWaited =
        this.era === ClientEra.Legacy
          ? this.initialize !== null
          : [...this.pending.values()].some((entry) => this.isParked(entry));
      const isBack = found !== null && this.current === null && isWaited;
      if (isBack) {
        await this.connect();
      }
    } catch (error) {
      console.error(`[mcp-daemon] could not reconnect: ${textOf(error)}`);
    } finally {
      this.isWatching = false;
    }
  }

  /**
   * Answers a client request with an error, unless it has been answered.
   *
   * @param entry - The request.
   * @param text - What went wrong.
   */
  private fail(entry: Pending, text: string): void {
    const { id } = entry.message;
    if (this.pending.get(id) === entry) {
      this.pending.delete(id);
      this.toClient(errorAnswer(id, text));
    }
  }

  /**
   * Sends the client a message.
   *
   * @param message - The message.
   */
  private toClient(message: JSONRPCMessage): void {
    this.client.send(message).catch((error: unknown) => {
      console.error(`[mcp-daemon] could not write to stdout: ${textOf(error)}`);
    });
  }
}

/**
 * Passes MCP messages between this process's stdio and an HTTP MCP endpoint, unchanged.
 *
 * @param target - Where to forward to.
 * @param [options] - The transports to join when not stdio and HTTP, and where to look when the server is gone.
 * @returns The bridge, once both sides have started.
 *
 * @remarks
 * The client's era is read from its first message. A 2025-era client (one that opens with `initialize`) is
 * carried across servers: when one goes away, the bridge connects to the next and repeats the client's handshake,
 * subscriptions and log level, so the client notices nothing but the `list_changed` notifications that follow. A
 * 2026-07-28 client carries everything in each request, so its messages pass through unchanged and a new server
 * needs no handshake; its open `subscriptions/listen` streams are opened again on the next server.
 *
 * Either way, a request that was under way is sent again, except a tool call the server may have taken: the client
 * gets an error for that.
 * stdout carries only MCP messages; anything the bridge has to say goes to stderr.
 */
export async function startBridge(target: BridgeTarget, options: BridgeOptions = {}): Promise<Bridge> {
  const bridge = new ReconnectingBridge(target, options);
  await bridge.start(target, options);
  return bridge;
}
