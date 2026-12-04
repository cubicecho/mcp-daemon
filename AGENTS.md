# AGENTS.md: @cubicecho/mcp-daemon

A library: one bin, three run modes (`stdio`, `serve`, `daemon`) for an MCP app that owns a store. Read
[README.md](README.md) for what it does and the contract an app's `serve` must meet.

| File | Holds |
| --- | --- |
| `src/cli.ts` | `runCli`: parses the command and dispatches |
| `src/daemon.ts` | `runServer` (lock, serve, state file, wait for a signal), `ensureDaemon`, `stopDaemon` |
| `src/bridge.ts` | `startBridge`: stdio ⇄ streamable HTTP, messages passed unchanged, reconnecting when the server goes; the client's era (2025 `initialize` or 2026-07-28) decides what carries over |
| `src/messages.ts` | reading JSON-RPC messages, as far as reconnecting needs |
| `src/state.ts` | the state dir: lock, state file, `defaultStateDir` |
| `src/defaults.ts` | `DAEMON_DEFAULTS`: timeouts and paths |

## Commands

```bash
npm run check   # biome check --write, then tsc --noEmit
npm test        # vitest run: tests/ spawns tests/fixtures/echo-app.ts as real processes, with clients of both eras
npm run build   # tsc -p tsconfig.build.json into dist/
```

## Rules

- Never send a `tools/call` again once the server may have taken it.
- Only `acquireLock` takes a lock and only `removeDeadLock` removes another's: two owners means a corrupt store.
- In stdio mode stdout carries only MCP messages. Anything said goes to stderr, and the daemon's output to its log.
- Follow the cubicecho TypeScript standards (`cubicecho_typescript` skill): ESM, `.ts` relative imports, erasable
  syntax only, a doc block on every function, tunables in `defaults.ts`.
- Conventional Commits; semantic-release publishes from `main`. No `Co-Authored-By` trailers.
