# Using the parts

Finding, starting and stopping the daemon, and running a bridge, from code that doesn't go through `runCli`.

| Function | Does |
| --- | --- |
| `readState(paths)` | Reads the state file; `null` when there is none. It doesn't check that the process is alive |
| `ensureDaemon(options)` | Finds the server that owns the state dir, or spawns `command` and waits for it |
| `stopDaemon(paths, settings?)` | Stops the owner; `null` when nothing was running |
| `runServer(options)` | Takes the lock, calls `serve`, writes the state file, and stays up until SIGTERM or SIGINT |
| `startBridge(target, options?)` | Joins this process's stdio to an HTTP MCP endpoint |

## Call the daemon over HTTP

A script or another server on the same machine can use the daemon directly, with the token from its state:

```ts
import path from 'node:path';
import { defaultStateDir, ensureDaemon, statePaths } from '@cubicecho/mcp-daemon';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const dataDir = path.resolve('data');
const state = await ensureDaemon({
  paths: statePaths(defaultStateDir('counter', dataDir)),
  version: '1.0.0',
  command: [process.execPath, path.resolve('counter.mjs'), 'daemon', 'run', '--data-dir', dataDir],
});

const client = new Client({ name: 'script', version: '1.0.0' });
await client.connect(
  new StreamableHTTPClientTransport(new URL(`${state.url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${state.token}` } },
  }),
);
console.log(await client.callTool({ name: 'count', arguments: {} }));
await client.close();
```

`version` must be the app's own: with a newer one, or one that isn't semver, `ensureDaemon` stops the running daemon and starts `command`. Pass `isReplacing: false` to use the daemon that runs, whatever its version.

## Bridge with a source

Without `source`, a bridge reconnects to the same target. `source.connect` finds or starts the server, and `source.find` only looks, which is what lets an idle bridge notice a restart:

```ts
import {
  type BridgeTarget,
  type DaemonState,
  ensureDaemon,
  type EnsureDaemonOptions,
  readState,
  startBridge,
} from '@cubicecho/mcp-daemon';

function targetOf(state: DaemonState): BridgeTarget {
  return { url: `${state.url}/mcp`, headers: { Authorization: `Bearer ${state.token}` } };
}

export async function bridge(options: EnsureDaemonOptions): Promise<void> {
  const running = await startBridge(targetOf(await ensureDaemon(options)), {
    source: {
      connect: async () => targetOf(await ensureDaemon({ ...options, isReplacing: false })),
      find: async () => {
        const state = await readState(options.paths);
        return state === null ? null : targetOf(state);
      },
    },
  });
  await running.closed;
}
```

A bridge takes over this process's stdin and stdout. Write nothing else to stdout.
