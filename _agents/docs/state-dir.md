# State dir and lifecycle

Where the daemon's lock, state file and log are, how to choose the state dir, and when a daemon starts, stops and is replaced.

One state dir is one owner of the store. Whatever decides which store is opened must decide the state dir too:

```ts
import path from 'node:path';
import { type AppValues, defaultStateDir } from '@cubicecho/mcp-daemon';

export function stateDir(values: AppValues): string {
  return defaultStateDir('notes', path.resolve(String(values['data-dir'] ?? 'data')));
}
```

`defaultStateDir(appName, key)` gives `~/.local/state/<appName>/<hash of key>`. `XDG_STATE_HOME` is not used, because MCP clients often don't pass it on; a test that wants a state dir of its own sets `HOME`, or gives its own `stateDir`. The key is hashed as it is, so make it absolute. Keep the state dir out of the data dir: that may be a network share, where a pid in a lock file means nothing.

## Files

| File | Holds |
| --- | --- |
| `daemon.lock` | The owner's pid and when that process started. Taken before `serve` is called, by the daemon and a foreground `serve` alike |
| `daemon.json` | A `DaemonState`: pid, process start, URL, version, mode, start time and the bridge token. Written once the server listens, readable by its owner only |
| `daemon.epoch` | A random name that each `daemon stop` replaces. A start takes the lock only while the epoch it began in lasts |
| `daemon.log` | Everything daemons wrote to stdout and stderr, appended |

A lock whose process is gone was left by a crash, and the next start takes it over. A process that only has the same pid is told apart by when it started, on Linux and macOS. Elsewhere a lock whose pid is in use counts as held, and `daemon stop` and the upgrade refuse to signal it and say which files to delete. `statePaths(dir)` gives the paths and `readState(paths)` reads the state file.

## Start

A new session reads the state file, and uses the server there when its process runs and it answers HTTP. Otherwise it spawns `daemon run` with the app's flags, this process's environment and working directory, and waits up to `startTimeoutMs`. When several sessions start at once, the lock lets one daemon run, and they all use it. A daemon that exits during its start fails the session at once, with the end of the log. A `daemon stop` while the session waits fails it too.

## Stop

The daemon runs until `daemon stop` or a signal. It doesn't exit when the sessions close or when it is idle.

`daemon stop` also stops a foreground `serve`, since it stops whatever owns the state dir. On SIGTERM or SIGINT the package calls the server's `close()`, then releases the lock and ends with exit code 0. A second SIGTERM doesn't cut that short; a second Ctrl-C does. After `stopTimeoutMs` the process is killed instead. An owner that is still starting finishes `serve` first, and `daemon stop` gives it `startTimeoutMs` more.

No start that began before a `daemon stop` owns the state dir after it, not even one whose process comes up late. Whatever starts afterwards, such as the next request of an open session, starts a daemon as usual.

A server whose state dir is removed, or whose lock becomes another's, closes and ends by itself within about a second. Its exit code is that of a server that may not own the store.

## Upgrade

A new session whose `version` is newer than the running daemon's, by semver precedence, stops that daemon and starts its own. One whose version is older uses the newer daemon, and says so in a line on stderr that names both versions and the pid. To go back to the older version, run `daemon stop` first.

Prereleases count, and build metadata doesn't: versions that differ in it alone are the same. When either version isn't semver, a daemon of a different version is replaced.

Sessions already open move to the new daemon and never replace one. A foreground `serve` is used as it is, whatever its version. Several sessions of different versions that start at once end up on the newest one's daemon.

After a crash, whichever session sends first starts its own version of the daemon, which may be the older one. An app whose store can't go back to an older version must refuse to open it in `serve`.
