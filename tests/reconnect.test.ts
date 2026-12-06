import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { MODERN_PROTOCOL_VERSION, ProtocolEra } from '@cubicecho/mcp-host';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAEMON_DEFAULTS, readState, statePaths } from '../src/index.ts';
import { isAlive } from '../src/state.ts';

// Sessions that outlive the daemon: each test ends the daemon in some way under a connected client.

const run = promisify(execFile);
const APP = path.join(import.meta.dirname, 'fixtures', 'echo-app.ts');
/** Long enough for a request to have reached the daemon, and shorter than the echo app's slow ones take. */
const UNDER_WAY_MS = 500;
/** Long enough for an idle bridge to have looked at the state file a few times. */
const IDLE_MS = DAEMON_DEFAULTS.watchIntervalMs * 3;
/** How long a bridge may take to notice and reconnect by itself. */
const RECONNECT_MS = 10_000;

/** Long enough for a dead process's sockets to be seen closed, shorter than the bridge's watch. */
const SOCKETS_CLOSED_MS = 100;
/** Each test starts real processes. */
const PROCESS_TEST_TIMEOUT_MS = 30_000;

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS, hookTimeout: PROCESS_TEST_TIMEOUT_MS });

let stateDir: string;
let clients: Client[];

/**
 * Connects a client to the echo app's stdio mode.
 *
 * @param era - Pinned to 2026-07-28, or the 2025-era handshake.
 * @param [version] - The echo app's version.
 * @param [prepare] - Runs before connecting, to set notification handlers.
 * @returns The connected client.
 */
async function connect(
  era: ProtocolEra,
  version = '1.0.0',
  prepare: (client: Client) => void = () => {},
): Promise<Client> {
  const mode = era === ProtocolEra.Modern ? { pin: MODERN_PROTOCOL_VERSION } : 'legacy';
  const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } });
  prepare(client);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [APP, '--state-dir', stateDir],
      env: { ...(process.env as Record<string, string>), ECHO_APP_VERSION: version },
      stderr: 'ignore',
    }),
  );
  clients.push(client);
  return client;
}

/** Calls a tool that answers in JSON. */
async function call(client: Client, name = 'whoami') {
  const result = await client.callTool({ name, arguments: {} });
  const [first] = result.content as { text: string }[];
  return JSON.parse(first?.text ?? 'null');
}

/** Reads the running daemon's pid. */
async function daemonPid(): Promise<number | undefined> {
  return (await readState(statePaths(stateDir)))?.pid;
}

/** Ends the daemon as a crash would, and waits until the bridges' sockets are closed too. */
async function crash(): Promise<void> {
  const pid = (await daemonPid()) ?? Number.NaN;
  process.kill(pid, 'SIGKILL');
  await vi.waitFor(() => expect(isAlive(pid)).toBe(false), RECONNECT_MS);
  await sleep(SOCKETS_CLOSED_MS);
}

/** Stops the daemon as a person would. */
async function stop(): Promise<void> {
  await run(process.execPath, [APP, 'daemon', 'stop', '--state-dir', stateDir]);
}

beforeEach(async () => {
  stateDir = await mkdtemp(path.join(tmpdir(), 'mcp-daemon-'));
  clients = [];
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await stop();
  await rm(stateDir, { recursive: true, force: true });
});

describe.each([ProtocolEra.Legacy, ProtocolEra.Modern])('a %s session whose daemon is gone', (era) => {
  it('goes on with a new daemon after a crash, every parallel call included', async () => {
    const client = await connect(era);
    const before = await call(client);
    await crash();
    const after = await Promise.all([call(client), call(client), call(client), call(client)]);
    const pids = new Set(after.map((answer) => answer.pid));
    expect(pids.size).toBe(1);
    expect(pids.has(before.pid)).toBe(false);
  });

  it('brings every session of a crashed daemon to the same new one', async () => {
    const sessions = await Promise.all([connect(era), connect(era), connect(era), connect(era)]);
    await crash();
    const answers = await Promise.all(sessions.map((client) => call(client)));
    expect(new Set(answers.map((answer) => answer.pid)).size).toBe(1);
  });

  it('goes on after the daemon is stopped', async () => {
    const client = await connect(era);
    const before = await call(client);
    await stop();
    expect((await call(client)).pid).not.toBe(before.pid);
  });

  it('goes on when a call arrives while the daemon is shutting down', async () => {
    const client = await connect(era);
    const before = await call(client);
    const stopping = stop();
    await sleep(UNDER_WAY_MS / 2);
    const after = await call(client).catch(() => call(client));
    await stopping;
    expect([before.pid, await daemonPid()]).toContain(after.pid);
    expect((await call(client)).pid).not.toBe(before.pid);
  });

  it('answers a tool call that was under way with an error, and does not repeat it', async () => {
    const client = await connect(era);
    const slow = expect(call(client, 'slow')).rejects.toThrow('may or may not have taken effect');
    await sleep(UNDER_WAY_MS);
    await crash();
    await slow;
    expect(await call(client)).toHaveProperty('pid');
  });

  it('repeats a read that was under way', async () => {
    const client = await connect(era);
    const before = await daemonPid();
    const reading = client.getPrompt({ name: 'slow' });
    await sleep(UNDER_WAY_MS);
    await crash();
    const [first] = (await reading).messages;
    expect(first?.content).toMatchObject({ text: expect.stringMatching(/"pid":\d+/) });
    expect(first?.content).not.toMatchObject({ text: expect.stringContaining(String(before)) });
  });

  it('leaves a stopped daemon stopped until there is something to send', async () => {
    const client = await connect(era);
    // A pinned client's connect settles before its bridge has started, and a starting bridge starts the daemon.
    await call(client);
    await stop();
    await sleep(IDLE_MS);
    expect(await daemonPid()).toBeUndefined();
    expect(await call(client)).toHaveProperty('pid');
  });
});

describe('a legacy session whose daemon is gone', () => {
  it('picks up a new daemon while idle: subscriptions repeated, lists and resources to be fetched again', async () => {
    const onTools = vi.fn();
    const onResource = vi.fn();
    const first = await connect(ProtocolEra.Legacy, '1.0.0', (client) => {
      client.setNotificationHandler('notifications/tools/list_changed', onTools);
      client.setNotificationHandler('notifications/resources/updated', ({ params }) => onResource(params.uri));
    });
    await first.subscribeResource({ uri: 'echo://one' });
    await crash();
    const second = await connect(ProtocolEra.Legacy);
    await vi.waitFor(() => expect(onResource).toHaveBeenCalledWith('echo://one'), RECONNECT_MS);
    expect(onTools).toHaveBeenCalled();
    expect(await call(first, 'subscriptions')).toEqual(['echo://one']);
    expect((await call(first)).pid).toBe((await call(second)).pid);
  });
});

describe('a modern session whose daemon is gone', () => {
  it('opens its change stream again on the new daemon, which it waits for rather than starts', async () => {
    const onTools = vi.fn();
    const first = await connect(ProtocolEra.Modern, '1.0.0', (client) => {
      client.setNotificationHandler('notifications/tools/list_changed', onTools);
    });
    await first.listen({ toolsListChanged: true });
    const crashed = await daemonPid();
    await crash();
    await sleep(IDLE_MS);
    // A crash leaves the state file behind: the pid in it is still the dead one, so nothing was started.
    expect(await daemonPid()).toBe(crashed);
    const second = await connect(ProtocolEra.Modern);
    await vi.waitFor(async () => {
      await call(second, 'touch');
      expect(onTools).toHaveBeenCalled();
    }, RECONNECT_MS);
  });
});

describe.each([ProtocolEra.Legacy, ProtocolEra.Modern])('an upgrade under a running %s session', (era) => {
  it('moves the old session to the new daemon, which neither then replaces', async () => {
    const old = await connect(era, '1.0.0');
    await call(old);
    const upgraded = await connect(era, '2.0.0');
    const now = await call(upgraded);
    expect(now.version).toBe('2.0.0');
    await sleep(IDLE_MS);
    expect(await call(old)).toEqual(now);
    expect(await call(upgraded)).toEqual(now);
  });
});

describe('starting the daemon', () => {
  it('reports a start that fails at once, with the log', async () => {
    const startedAt = Date.now();
    const failed = run(process.execPath, [APP, 'daemon', 'start', '--state-dir', stateDir], {
      env: { ...process.env, ECHO_APP_FAILS: 'true' },
    });
    await expect(failed).rejects.toThrow(/exited[\s\S]*told to fail/);
    expect(Date.now() - startedAt).toBeLessThan(DAEMON_DEFAULTS.startTimeoutMs / 2);
  });

  it('keeps one owner when many start on a crashed daemon’s lock', async () => {
    await connect(ProtocolEra.Legacy);
    const dead = (await daemonPid()) ?? 0;
    await crash();
    await Promise.all(clients.splice(0).map((client) => client.close()));
    expect(isAlive(dead)).toBe(false);
    const start = () => run(process.execPath, [APP, 'daemon', 'start', '--state-dir', stateDir]);
    const started = await Promise.all(Array.from({ length: 6 }, start));
    const pids = started.map(({ stderr }) => stderr.match(/pid (\d+)/)?.[1]);
    expect(new Set(pids)).toEqual(new Set([String(await daemonPid())]));
  });
});
