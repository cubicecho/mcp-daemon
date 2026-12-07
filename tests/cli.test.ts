import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MODERN_PROTOCOL_VERSION, ProtocolEra } from '@cubicecho/mcp-host';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readState, statePaths } from '../src/index.ts';
import { isAlive } from './helpers.ts';

const run = promisify(execFile);
const APP = path.join(import.meta.dirname, 'fixtures', 'echo-app.ts');
/** Owner read and write only. */
const PRIVATE_FILE_MODE = 0o600;
/** The permission bits of a file mode. */
const PERMISSION_BITS = 0o777;

/** How long a refusal may take before the server counts as started. */
const REFUSED_WITHIN_MS = 15_000;

/** How long a server may take to start. */
const STARTED_WITHIN = { timeout: 20_000 };

/** Each test starts real processes, and a pinned client probes in one more. */
const PROCESS_TEST_TIMEOUT_MS = 30_000;

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS, hookTimeout: PROCESS_TEST_TIMEOUT_MS });

let stateDir: string;

/**
 * Runs the echo app's bin with a command.
 *
 * @param args - The command and its flags, before --state-dir.
 * @param [env] - Extra environment.
 * @returns Its exit code and stderr.
 */
async function bin(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stderr: string }> {
  try {
    const { stderr } = await run(process.execPath, [APP, ...args, '--state-dir', stateDir], {
      env: { ...process.env, ...env },
    });
    return { code: 0, stderr };
  } catch (error) {
    const failed = error as { code: number; stderr: string };
    return { code: failed.code, stderr: failed.stderr };
  }
}

/**
 * Connects an MCP client to the echo app's stdio mode, as an MCP client config would start it.
 *
 * @param era - Pinned to 2026-07-28, or the 2025-era handshake.
 * @param [env] - Extra environment.
 * @param [extraArgs] - Flags after --state-dir.
 * @returns The connected client.
 */
async function stdioClient(
  era: ProtocolEra,
  env: Record<string, string> = {},
  extraArgs: string[] = [],
): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [APP, '--state-dir', stateDir, ...extraArgs],
    env: { ...(process.env as Record<string, string>), ...env },
    stderr: 'pipe',
  });
  const mode = era === ProtocolEra.Modern ? { pin: MODERN_PROTOCOL_VERSION } : 'legacy';
  const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } });
  await client.connect(transport);
  return client;
}

/**
 * Calls `whoami`.
 *
 * @param client - A connected client.
 * @returns The serving process's pid and version.
 */
async function whoami(client: Client): Promise<{ pid: number; version: string }> {
  const result = await client.callTool({ name: 'whoami', arguments: {} });
  const [first] = result.content as { type: string; text: string }[];
  return JSON.parse(first?.text ?? '{}');
}

beforeEach(async () => {
  stateDir = await mkdtemp(path.join(tmpdir(), 'mcp-daemon-'));
});

afterEach(async () => {
  await bin(['daemon', 'stop']);
  await rm(stateDir, { recursive: true, force: true });
});

describe.each([ProtocolEra.Legacy, ProtocolEra.Modern])('stdio mode, %s client', (era) => {
  it('starts one daemon that every bridge shares, and leaves it running when they close', async () => {
    const [first, second] = await Promise.all([stdioClient(era), stdioClient(era)]);

    const tools = await first.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain('whoami');
    const [a, b] = await Promise.all([whoami(first), whoami(second)]);
    expect(a.pid).toBe(b.pid);

    const state = await readState(statePaths(stateDir));
    expect(state?.pid).toBe(a.pid);
    expect(state?.mode).toBe('daemon');
    const { mode } = await stat(statePaths(stateDir).state);
    expect(mode & PERMISSION_BITS).toBe(PRIVATE_FILE_MODE);

    await Promise.all([first.close(), second.close()]);
    expect(isAlive(a.pid)).toBe(true);

    // A later session reuses it.
    const third = await stdioClient(era);
    expect((await whoami(third)).pid).toBe(a.pid);
    await third.close();
  });

  it('replaces a daemon of an older version', async () => {
    expect((await bin(['daemon', 'start'], { ECHO_APP_VERSION: '1.0.0' })).code).toBe(0);
    const old = await readState(statePaths(stateDir));

    const client = await stdioClient(era, { ECHO_APP_VERSION: '2.0.0' });
    const now = await whoami(client);
    expect(now.version).toBe('2.0.0');
    expect(now.pid).not.toBe(old?.pid);
    expect(isAlive(old?.pid ?? 0)).toBe(false);
    await client.close();
  });

  it.each([
    { running: '2.0.0', session: '1.0.0' },
    { running: '2.0.0', session: '2.0.0-rc.1' },
  ])('uses a daemon of a newer version: $running for a session of $session', async ({ running, session }) => {
    expect((await bin(['daemon', 'start'], { ECHO_APP_VERSION: running })).code).toBe(0);
    const before = await readState(statePaths(stateDir));
    const started = await bin(['daemon', 'start'], { ECHO_APP_VERSION: session });
    expect(started.code).toBe(0);
    const notes = started.stderr.split('\n').filter((line) => line.includes('newer'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(running);
    expect(notes[0]).toContain(session);
    expect(notes[0]).toContain(String(before?.pid));
    expect(notes[0]).toContain('daemon stop');

    const client = await stdioClient(era, { ECHO_APP_VERSION: session });
    expect(await whoami(client)).toEqual({ pid: before?.pid, version: running });
    await client.close();
  });

  it('uses a daemon that differs in build metadata alone', async () => {
    expect((await bin(['daemon', 'start'], { ECHO_APP_VERSION: '1.0.0+one' })).code).toBe(0);
    const before = await readState(statePaths(stateDir));
    expect((await bin(['daemon', 'start'], { ECHO_APP_VERSION: '1.0.0+two' })).stderr).not.toContain('newer');
    expect((await readState(statePaths(stateDir)))?.pid).toBe(before?.pid);
  });

  it('replaces a daemon whose version differs and has no order', async () => {
    expect((await bin(['daemon', 'start'], { ECHO_APP_VERSION: 'main-b' })).code).toBe(0);
    expect((await bin(['daemon', 'start'], { ECHO_APP_VERSION: 'main-a' })).code).toBe(0);
    expect((await readState(statePaths(stateDir)))?.version).toBe('main-a');
  });

  it('downgrades after daemon stop', async () => {
    expect((await bin(['daemon', 'start'], { ECHO_APP_VERSION: '2.0.0' })).code).toBe(0);
    await bin(['daemon', 'stop']);
    expect((await bin(['daemon', 'start'], { ECHO_APP_VERSION: '1.0.0' })).code).toBe(0);
    expect((await readState(statePaths(stateDir)))?.version).toBe('1.0.0');
  });

  it('brings sessions of several versions that start at once to the newest', async () => {
    const versions = ['1.0.0', '3.0.0', '2.0.0', '3.0.0'];
    const started = await Promise.all(
      versions.map((version) => bin(['daemon', 'start'], { ECHO_APP_VERSION: version })),
    );
    expect(started.map(({ code }) => code)).toEqual([0, 0, 0, 0]);
    expect((await readState(statePaths(stateDir)))?.version).toBe('3.0.0');
  });

  it('bridges to --url with --key, starting nothing', async () => {
    expect((await bin(['daemon', 'start'])).code).toBe(0);
    const state = await readState(statePaths(stateDir));
    const client = await stdioClient(era, {}, ['--url', `${state?.url}/mcp`, '--key', state?.token ?? '']);
    expect((await whoami(client)).pid).toBe(state?.pid);
    await client.close();
  });
});

describe("the app's flags", () => {
  it('reach the daemon whatever their values are', async () => {
    const labels = ['-x', '--port', 'a b', ''];
    const flags = labels.map((label) => `--label=${label}`);
    const started = await bin(['daemon', 'start', ...flags]);
    expect(started.code, started.stderr).toBe(0);
    const { pid } = (await readState(statePaths(stateDir))) ?? { pid: 0 };
    const { stdout } = await run('ps', ['-o', 'args=', '-ww', '-p', String(pid)]);
    expect(stdout).toContain(flags.join(' '));
  });
});

describe('--key', () => {
  it('takes a key that starts with a dash, as a random one may', async () => {
    const parsed = await bin(['--url', 'http://127.0.0.1:1/mcp', '--key', '-Ab3', '--help']);
    expect(parsed.code, parsed.stderr).toBe(0);
  });

  it('still refuses a flag where its value should be', async () => {
    const parsed = await bin(['--url', '--key', 'secret', '--help']);
    expect(parsed.code).not.toBe(0);
    expect(parsed.stderr).toContain('--url');
  });
});

describe.each([ProtocolEra.Legacy, ProtocolEra.Modern])("the app's settings, %s client", (era) => {
  it('move the endpoint', async () => {
    const client = await stdioClient(era, { ECHO_APP_SETTINGS: '{"mcpPath":"/other"}', ECHO_APP_PATH: '/other' });
    expect((await whoami(client)).version).toBe('1.0.0');
    await client.close();
  });

  it('move the daemon to another address', async () => {
    const env = { ECHO_APP_SETTINGS: '{"daemonHost":"localhost"}' };
    expect((await bin(['daemon', 'start'], env)).code).toBe(0);
    expect((await readState(statePaths(stateDir)))?.url).toMatch(/^http:\/\/localhost:\d+$/);
  });

  it.each([
    { maxResends: 1, isResent: true },
    { maxResends: 0, isResent: false },
  ])('reach a bridge to --url: $maxResends resends', async ({ maxResends, isResent }) => {
    expect((await bin(['daemon', 'start'])).code).toBe(0);
    const state = await readState(statePaths(stateDir));
    const flags = ['--url', `${state?.url}/mcp`, '--key', state?.token ?? ''];
    const client = await stdioClient(era, { ECHO_APP_SETTINGS: JSON.stringify({ maxResends }) }, flags);
    await bin(['daemon', 'stop']);
    const failure: Error = await whoami(client).then(
      () => new Error('answered'),
      (error: Error) => error,
    );
    // Only a message that is sent again gets as far as looking for another server. A legacy client's resend repeats
    // the handshake while connecting, so its failure says so; a modern one has no handshake and fails at the send, as
    // the first did, so its message can't tell the two apart.
    if (era === ProtocolEra.Legacy) {
      expect(failure.message.includes('Could not reach the server')).toBe(isResent);
    }
    expect(failure.message).toContain('fetch failed');
    await client.close();
  });
});

describe('--host', () => {
  const hasIpv6 = Object.values(networkInterfaces()).some((addresses) =>
    addresses?.some(({ address }) => address === '::1'),
  );
  const hosts = [
    { host: '127.0.0.1', origin: 'http://127.0.0.1' },
    { host: '0.0.0.0', origin: 'http://127.0.0.1' },
    ...(hasIpv6
      ? [
          { host: '::1', origin: 'http://[::1]' },
          { host: '::', origin: 'http://[::1]' },
          { host: '0:0::0', origin: 'http://[::1]' },
        ]
      : []),
  ];

  it.each(hosts)('$host is reached by a session at $origin', async ({ host, origin }) => {
    const serving = bin(['serve', '--host', host]);
    const state = await vi.waitFor(async () => {
      const found = await readState(statePaths(stateDir));
      expect(found).not.toBeNull();
      return found;
    }, STARTED_WITHIN);
    expect(state?.url.startsWith(`${origin}:`)).toBe(true);
    // Addresses, not the protocol: one era is enough.
    const client = await stdioClient(ProtocolEra.Modern, { ECHO_APP_SETTINGS: '{"startTimeoutMs":3000}' });
    expect((await whoami(client)).pid).toBe(state?.pid);
    await client.close();
    await bin(['daemon', 'stop']);
    expect((await serving).code).toBe(0);
  });
});

describe('--port', () => {
  it.each(['3458x', '-1', '1.5', '65536', ''])('refuses "%s"', async (port) => {
    const serve = run(process.execPath, [APP, 'serve', `--port=${port}`, '--state-dir', stateDir], {
      timeout: REFUSED_WITHIN_MS,
    });
    await expect(serve).rejects.toThrow('--port must be a whole number from 0 to 65535');
  });
});

describe('the daemon', () => {
  it('refuses a request without the bridge token', async () => {
    expect((await bin(['daemon', 'start'])).code).toBe(0);
    const state = await readState(statePaths(stateDir));
    const response = await fetch(`${state?.url}/mcp`, { method: 'POST', body: '{}' });
    expect(response.status).toBe(401);
  });

  it('owns the state dir: serve refuses to start beside it', async () => {
    expect((await bin(['daemon', 'start'])).code).toBe(0);
    const serve = await bin(['serve']);
    expect(serve.code).toBe(1);
    expect(serve.stderr).toContain('already owns');
  });

  it('reports its status and stops', async () => {
    expect((await bin(['daemon', 'status'])).code).toBe(1);
    expect((await bin(['daemon', 'start'])).code).toBe(0);
    const status = await bin(['daemon', 'status']);
    expect(status.code).toBe(0);
    expect(status.stderr).toMatch(/^daemon 1\.0\.0, pid \d+/);

    const { pid } = (await readState(statePaths(stateDir))) ?? { pid: 0 };
    expect((await bin(['daemon', 'stop'])).stderr).toContain(`Stopped pid ${pid}`);
    expect(isAlive(pid)).toBe(false);
    expect(await readState(statePaths(stateDir))).toBeNull();
  });
});

describe("a crashed daemon whose pid is another process's now", () => {
  let bystander: ChildProcess;

  beforeEach(async () => {
    expect((await bin(['daemon', 'start'])).code).toBe(0);
    const paths = statePaths(stateDir);
    const crashed = (await readState(paths))?.pid ?? Number.NaN;
    process.kill(crashed, 'SIGKILL');
    await vi.waitFor(() => expect(isAlive(crashed)).toBe(false));
    bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    for (const file of [paths.lock, paths.state]) {
      const text = await readFile(file, 'utf8');
      await writeFile(file, text.replace(String(crashed), String(bystander.pid)));
    }
  });

  afterEach(() => {
    bystander.kill('SIGKILL');
  });

  it('is not running, and stop leaves that process alone', async () => {
    expect((await bin(['daemon', 'status'])).code).toBe(1);
    expect((await bin(['daemon', 'stop'])).stderr).toContain('No daemon is running');
    expect(isAlive(bystander.pid ?? 0)).toBe(true);
  });

  it('is replaced by the next session', async () => {
    // Pids, not the protocol: one era is enough.
    const client = await stdioClient(ProtocolEra.Modern);
    expect((await whoami(client)).pid).not.toBe(bystander.pid);
    await client.close();
    expect(isAlive(bystander.pid ?? 0)).toBe(true);
  });
});

describe('an owner the platform cannot prove', () => {
  it('is neither stopped nor doubled', async () => {
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const unproven = { pid: bystander.pid, processStart: null };
    const paths = statePaths(stateDir);
    await writeFile(paths.lock, JSON.stringify(unproven));
    await writeFile(paths.state, JSON.stringify({ ...unproven, url: 'http://127.0.0.1:1', mode: 'daemon' }));
    try {
      const stop = await bin(['daemon', 'stop']);
      expect(stop.code).toBe(1);
      expect(stop.stderr).toContain(`Cannot prove that pid ${bystander.pid} is the daemon`);
      expect(isAlive(bystander.pid ?? 0)).toBe(true);
      const serve = await bin(['serve']);
      expect(serve.code).toBe(1);
      expect(serve.stderr).toContain('already owns');
      expect(serve.stderr).toContain(paths.lock);
    } finally {
      bystander.kill('SIGKILL');
      await rm(paths.state);
    }
  });
});
