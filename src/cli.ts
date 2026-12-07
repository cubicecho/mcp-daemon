import { type ParseArgsOptionsConfig, parseArgs } from 'node:util';
import { type BridgeTarget, startBridge } from './bridge.ts';
import { ensureDaemon, type RunningServer, runServer, type ServeOptions, stopDaemon } from './daemon.ts';
import { DAEMON_DEFAULTS, type DaemonSettings } from './defaults.ts';
import { Presence, presenceOf } from './process.ts';
import { type DaemonState, RunMode, readState, statePaths } from './state.ts';

/** The values of the app's own flags, as `parseArgs` gives them. */
export type AppValues = Record<string, string | boolean | (string | boolean)[] | undefined>;

/** What an app gives `runCli`. */
export interface McpCliApp {
  /** The bin's name, for the usage text. */
  name: string;
  /** The app's version: a daemon of an older version is replaced by the next new session. */
  version: string;
  /** The app's own flags (`--data-dir`, `--workspace`), passed on to a daemon the bridge starts. */
  options?: ParseArgsOptionsConfig;
  /**
   * Names the dir for the lock, state file and log.
   *
   * @param values - Every flag's value, the app's own included.
   * @returns One state dir per store: two data dirs, two state dirs.
   */
  stateDir(values: AppValues): string;
  /**
   * Starts the app's HTTP server, and opens its store.
   *
   * @param options - Where to listen, and the token it must accept as a bearer credential on its MCP endpoint.
   * @param values - Every flag's value, the app's own included.
   * @returns The server, once it listens.
   */
  serve(options: ServeOptions, values: AppValues): Promise<RunningServer>;
  /**
   * Names the MCP endpoint path a bridge forwards to.
   *
   * @param values - Every flag's value, the app's own included.
   * @returns The path, with its leading slash.
   *
   * @defaultValue The `mcpPath` of `settings`, or of `DAEMON_DEFAULTS`
   */
  endpoint?(values: AppValues): string;
  /**
   * Overrides of the timeouts and paths.
   *
   * @defaultValue `DAEMON_DEFAULTS`
   */
  settings?: Partial<DaemonSettings>;
}

/** The commands, as typed after the bin's name. */
const Command = { Stdio: 'stdio', Serve: 'serve', Daemon: 'daemon', Help: 'help' } as const;
/** What follows `daemon`. */
const DaemonCommand = { Start: 'start', Stop: 'stop', Status: 'status', Run: 'run' } as const;

/** The highest port there is. */
const MAX_PORT = 65_535;

/** The flags this package reads itself. */
const OWN_OPTIONS = {
  url: { type: 'string' },
  key: { type: 'string' },
  host: { type: 'string' },
  port: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const satisfies ParseArgsOptionsConfig;

/**
 * Writes the usage text.
 *
 * @param app - The app, for its name.
 * @returns Nothing.
 */
function printUsage(app: McpCliApp): void {
  console.error(
    [
      `Usage: ${app.name} [command] [options]`,
      '',
      'Commands:',
      '  stdio (default)  An MCP server on stdin/stdout, bridged to the local daemon, which it starts if needed',
      '  serve            Run the HTTP server in the foreground (--host, --port)',
      '  daemon start     Start the local daemon in the background',
      '  daemon stop      Stop it',
      '  daemon status    Say whether it runs, and where',
      '',
      'Bridge options:',
      '  --url <url>      Bridge to this MCP endpoint instead of the local daemon',
      '  --key <key>      The API key to send to --url',
    ].join('\n'),
  );
}

/**
 * Gives an app's settings.
 *
 * @param app - The app, for what it overrides.
 * @returns Every setting.
 */
function settingsOf(app: McpCliApp): DaemonSettings {
  return { ...DAEMON_DEFAULTS, ...app.settings };
}

/**
 * Turns the app's own flags back into arguments, to pass on to a daemon the bridge starts.
 *
 * @param app - The app, for its flags.
 * @param values - Their values.
 * @returns The arguments, such as `['--data-dir=/data']`.
 */
function appArgs(app: McpCliApp, values: AppValues): string[] {
  const args: string[] = [];
  for (const name of Object.keys(app.options ?? {})) {
    for (const value of [values[name] ?? []].flat()) {
      if (value === true) {
        args.push(`--${name}`);
      } else if (typeof value === 'string') {
        // One argument, so that a value with a leading dash is not read as a flag.
        args.push(`--${name}=${value}`);
      }
    }
  }
  return args;
}

/**
 * Builds the command that runs the daemon.
 *
 * @param app - The app.
 * @param values - Every flag's value.
 * @returns The command, as [file, ...args].
 */
function daemonCommand(app: McpCliApp, values: AppValues): string[] {
  const script = process.argv[1];
  if (script === undefined) {
    throw new Error('Cannot tell which script to start the daemon from');
  }
  return [process.execPath, ...process.execArgv, script, Command.Daemon, DaemonCommand.Run, ...appArgs(app, values)];
}

/**
 * Tells whether the process of a state file may still run.
 *
 * @param state - The state file's contents.
 * @returns False when it is known to be gone.
 */
async function isPresent(state: DaemonState): Promise<boolean> {
  return (await presenceOf(state)) !== Presence.Gone;
}

/**
 * Runs the stdio bridge: to `--url` when given, else to the local daemon, started if need be.
 *
 * @param app - The app.
 * @param values - Every flag's value.
 * @returns The exit code, once stdin closes.
 */
async function runStdio(app: McpCliApp, values: AppValues): Promise<number> {
  const url = typeof values.url === 'string' ? values.url : undefined;
  const key = typeof values.key === 'string' ? values.key : undefined;
  if (url !== undefined) {
    const headers: Record<string, string> = key === undefined ? {} : { Authorization: `Bearer ${key}` };
    const bridge = await startBridge({ url, headers }, { settings: app.settings });
    await bridge.closed;
    return 0;
  }

  const paths = statePaths(app.stateDir(values));
  const ensureOptions = {
    paths,
    version: app.version,
    command: daemonCommand(app, values),
    settings: app.settings,
  };
  const endpoint = app.endpoint?.(values) ?? settingsOf(app).mcpPath;
  const targetOf = (state: DaemonState): BridgeTarget => ({
    url: `${state.url}${endpoint}`,
    headers: { Authorization: `Bearer ${state.token}` },
  });
  const bridge = await startBridge(targetOf(await ensureDaemon(ensureOptions)), {
    source: {
      // Only a new session replaces another version's daemon. If running sessions did too, the old and the new
      // version's would keep replacing each other's.
      connect: async () => targetOf(await ensureDaemon({ ...ensureOptions, isReplacing: false })),
      find: async () => {
        const state = await readState(paths);
        return state !== null && (await isPresent(state)) ? targetOf(state) : null;
      },
    },
    settings: app.settings,
  });
  await bridge.closed;
  return 0;
}

/**
 * Parses a port flag.
 *
 * @param value - The flag's value.
 * @returns The port, or undefined when the flag was not given.
 * @throws If the value is no port.
 */
function parsePort(value: AppValues[string]): number | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const port = Number(value);
  const isPort = /^\d+$/.test(value) && port <= MAX_PORT;
  if (isPort === false) {
    throw new Error(`--port must be a whole number from 0 to ${MAX_PORT}, such as 3000, not "${value}"`);
  }
  return port;
}

/** Ends the options: what follows is positional. */
const END_OF_OPTIONS = '--';

/**
 * Joins each string option to its value (`--key -Ab3` becomes `--key=-Ab3`), so a value that starts with a dash, as a
 * random key may, is read as the value. A value that is itself one of the options is left alone, so a forgotten value
 * is still refused.
 *
 * @param argv - The arguments.
 * @param options - The options they are parsed against.
 * @returns The arguments, with those values joined.
 */
function withJoinedValues(argv: readonly string[], options: ParseArgsOptionsConfig): string[] {
  const names = new Set(Object.keys(options).map((name) => `--${name}`));
  const takesValue = (arg: string) => names.has(arg) && options[arg.slice(2)]?.type === 'string';
  const isOption = (arg: string) => names.has(arg.split('=')[0] ?? arg);
  const joined: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === END_OF_OPTIONS) {
      joined.push(...argv.slice(index));
      break;
    }
    const value = argv[index + 1];
    const shouldJoin = takesValue(arg) && value !== undefined && isOption(value) === false;
    if (shouldJoin) {
      joined.push(`${arg}=${value}`);
      index += 1;
      continue;
    }
    joined.push(arg);
  }
  return joined;
}

/**
 * Runs the bin: picks the mode from the command and runs it.
 *
 * @param app - The app.
 * @param [argv] - The arguments after the script.
 * @returns The exit code.
 */
export async function runCli(app: McpCliApp, argv: string[] = process.argv.slice(2)): Promise<number> {
  const options: ParseArgsOptionsConfig = { ...app.options, ...OWN_OPTIONS };
  const { values, positionals } = parseArgs({
    args: withJoinedValues(argv, options),
    options,
    allowPositionals: true,
  });
  const [command = Command.Stdio, subcommand] = positionals;
  const paths = () => statePaths(app.stateDir(values));
  const serve = (options: ServeOptions) => app.serve(options, values);

  if (values.help === true || command === Command.Help) {
    printUsage(app);
    return 0;
  }
  if (command === Command.Stdio) {
    return runStdio(app, values);
  }
  if (command === Command.Serve) {
    return runServer({
      paths: paths(),
      version: app.version,
      serve,
      mode: RunMode.Serve,
      host: typeof values.host === 'string' ? values.host : undefined,
      port: parsePort(values.port),
    });
  }
  if (command === Command.Daemon && subcommand === DaemonCommand.Run) {
    return runServer({
      paths: paths(),
      version: app.version,
      serve,
      mode: RunMode.Daemon,
      host: settingsOf(app).daemonHost,
      port: 0,
    });
  }
  if (command === Command.Daemon && subcommand === DaemonCommand.Start) {
    const state = await ensureDaemon({
      paths: paths(),
      version: app.version,
      command: daemonCommand(app, values),
      settings: app.settings,
    });
    console.error(`${app.name} daemon ${state.version} is running as pid ${state.pid} at ${state.url}`);
    return 0;
  }
  if (command === Command.Daemon && subcommand === DaemonCommand.Stop) {
    const stopped = await stopDaemon(paths(), app.settings);
    console.error(stopped === null ? 'No daemon is running' : `Stopped pid ${stopped.pid}`);
    return 0;
  }
  if (command === Command.Daemon && subcommand === DaemonCommand.Status) {
    const state = await readState(paths());
    const isRunning = state !== null && (await isPresent(state));
    if (isRunning) {
      console.error(`${state.mode} ${state.version}, pid ${state.pid}, at ${state.url}, since ${state.startedAt}`);
    } else {
      console.error('Not running');
    }
    return isRunning ? 0 : 1;
  }
  printUsage(app);
  return 1;
}
