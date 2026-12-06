# AGENTS.md

`@cubicecho/mcp-daemon`: one bin, three run modes (`stdio`, `serve`, `daemon`) for an MCP app that owns a store. A
library; the app's bin calls it.

## Commands

| | |
| --- | --- |
| `npm ci` | installs exactly what the lockfile says |
| `npm run check` | `check:biome`, then `check:types` |
| `npm run check:biome` | biome, writing its fixes; CI runs `npx biome ci .`, which writes none |
| `npm run check:types` | `tsc --noEmit` over src and tests |
| `npm test` | vitest, one pass; `tests/` spawns `tests/fixtures/echo-app.ts` as real processes, with clients of both eras |
| `npm test -- --testTimeout=60000` | the same where starting a process is slow, such as a checkout on a network share |
| `npm run build` | emits `dist/` |
| `npm run llms` | writes `llms.txt` from `_agents/docs/` and the exports; gitignored |
| `npm run docs:check` | page sizes, links, the README pointer, and what ships; run `llms` first |

`prepack` runs `build` and `llms`, so the published `llms.txt` always matches. `tsconfig.json` checks everything and
emits nothing; `tsconfig.build.json` is the only config that emits.

## Stack

Node >= 22.18, ESM only, strict TypeScript, Biome, Vitest. The MCP SDK v2 (`@modelcontextprotocol/client` and `server`) is a peer dependency.

## Layout

| File | Holds |
| --- | --- |
| `src/index.ts` | what is exported, and the only file that re-exports |
| `src/cli.ts` | parsing the command and dispatching |
| `src/daemon.ts` | running the server, and finding, starting and stopping the daemon |
| `src/bridge.ts` | stdio to streamable HTTP, messages passed unchanged, reconnecting when the server goes; the client's era (2025 `initialize` or 2026-07-28) decides what carries over |
| `src/messages.ts` | reading JSON-RPC messages, as far as reconnecting needs |
| `src/process.ts` | telling a process from a later one with its pid |
| `src/state.ts` | the state dir: lock, state file, where it is |
| `src/version.ts` | semver precedence |
| `src/defaults.ts` | timeouts and paths |
| `tests/` | one file per concern; `fixtures/echo-app.ts` is an app's bin |
| `_agents/docs/` | pages for agents using the package; they ship with it |

## Always

- Run `npm run check` and `npm test` before a commit, and `npm run llms` and `npm run docs:check` after a docs change.
- Update `_agents/docs/` with an API or behaviour change, and run the snippets that changed. The README keeps only the
  pitch, the install and one quick start, with absolute links.
- Make the first sentence of a doc comment stand alone, because `agent-docs llms` takes it verbatim as the index entry
  for that export.
- In stdio mode, write only MCP messages to stdout. Anything said goes to stderr, and the daemon's output to its log.

## Ask first

- A new dependency, or a change to the peer range.
- Removing or renaming an export, or changing a default, a flag or an exit code.
- Changing what an app's `serve` must do, or the state file: daemons and bridges of different versions meet there.

## Never

- Send a `tools/call` again once the server may have taken it.
- Take a lock outside `acquireLock`, or remove another's outside `removeDeadLock`: two owners means a corrupt store.
- Start the server without `acquireLockInEpoch`, or look for an owner to stop before `endEpoch`: a start could outlive
  the stop.
- Signal a process that `presenceOf` does not say is `Running`.
- Commit `llms.txt` or `_agents/docs/exports/`, or edit the version or `CHANGELOG.md`; releases write those.
- Add `Co-Authored-By` trailers or other AI attribution.

## Pointers

The generic rules (TypeScript, Biome, doc comments, commits and releases) are in the `cubicecho_typescript` skill, the
code rules are in the `coding-standards` skill, and the docs rules are in the `agent-docs-standards` skill. This file
holds only what is true of this repo.
