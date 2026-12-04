import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MODERN_PROTOCOL_VERSION, ProtocolEra } from '@cubicecho/mcp-host';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readState, statePaths } from '../src/index.ts';
import { isAlive } from '../src/state.ts';

const run = promisify(execFile);
const APP = path.join(import.meta.dirname, 'fixtures', 'echo-app.ts');
/** Owner read and write only. */
const PRIVATE_FILE_MODE = 0o600;
/** The permission bits of a file mode. */
const PERMISSION_BITS = 0o777;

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

  it('replaces a daemon of another version', async () => {
    expect((await bin(['daemon', 'start'], { ECHO_APP_VERSION: '1.0.0' })).code).toBe(0);
    const old = await readState(statePaths(stateDir));

    const client = await stdioClient(era, { ECHO_APP_VERSION: '2.0.0' });
    const now = await whoami(client);
    expect(now.version).toBe('2.0.0');
    expect(now.pid).not.toBe(old?.pid);
    expect(isAlive(old?.pid ?? 0)).toBe(false);
    await client.close();
  });

  it('bridges to --url with --key, starting nothing', async () => {
    expect((await bin(['daemon', 'start'])).code).toBe(0);
    const state = await readState(statePaths(stateDir));
    const client = await stdioClient(era, {}, ['--url', `${state?.url}/mcp`, '--key', state?.token ?? '']);
    expect((await whoami(client)).pid).toBe(state?.pid);
    await client.close();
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
