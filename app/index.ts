import { loadConfigFileIntoLayer } from './configuration/file/loader.js';
import { enableObservationMode } from './runtime/observation-mode.js';

/**
 * `totp` (the offline two-factor commands, `api/totp-offline-cli.ts`) runs
 * after the file layer is loaded and instead of `./main.js`. It needs the
 * merged configuration, drydock.yml included, to know where the store is,
 * which key ring to use and which Basic accounts exist, and it must not start
 * anything: it works on the store while Drydock is stopped. Importing it is
 * what first evaluates `configuration/index.ts`, which reads every secret
 * file, so a secret file that cannot be read fails here exactly as it would
 * fail a normal start. That is reported in one line rather than as a stack.
 */
async function runTotpCommandFromBootstrap(argv: string[]): Promise<number> {
  // SQLite creates the store's `-wal` and `-shm` sidecars under the process
  // umask. Owner-only, as `store/index.ts` sets it before a normal start.
  process.umask(0o077);
  let cli: typeof import('./api/totp-offline-cli.js');
  try {
    cli = await import('./api/totp-offline-cli.js');
  } catch (error) {
    process.stderr.write(
      `The totp command could not load the configuration: ${(error as Error).message}\n`,
    );
    return 1;
  }
  return cli.runTotpCommand(argv);
}

/**
 * `scan` (the one-shot observation-only scan, `cli/scan.ts`) runs after the
 * file layer is loaded and instead of `./main.js`. Observation mode is turned
 * on before anything imports the logger, so logs go to stderr from the first
 * line and stdout carries only the scan output. A scan that timed out can
 * still have registry or Docker requests in flight, so that one outcome
 * exits explicitly, after stdout has drained; every other outcome leaves
 * nothing running and just sets the exit code.
 */
async function runScanFromBootstrap(args: string[]): Promise<void> {
  enableObservationMode();
  process.umask(0o077);
  const { runScanCommand, SCAN_EXIT_TIMEOUT } = await import('./cli/scan.js');
  const exitCode = await runScanCommand(args);
  process.exitCode = exitCode;
  if (exitCode === SCAN_EXIT_TIMEOUT) {
    await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
    process.exit(exitCode);
  }
}

/**
 * Loads `drydock.yml` (if present) into `configuration/file/layer.ts` before
 * anything that transitively imports `configuration/index.ts` is evaluated.
 *
 * `./main.js` carries the real startup sequence (agent mode, the `config
 * migrate` CLI, store/registry/api init, ...) and imports
 * `configuration/index.ts` near the top of its own module graph. Importing
 * `./main.js` at the top of this file — even statically, without calling
 * anything — would let that import chain reach `configuration/index.ts`
 * before `loadConfigFileIntoLayer` runs, since import statements evaluate
 * before any of this file's own top-level code. The dynamic `import()`
 * below is what guarantees ordering: it can't start until `bootstrap()`
 * reaches it, which is after the file layer is set.
 *
 * A load failure (a missing explicit `DD_CONFIG_FILE`, invalid YAML, or a
 * group-/world-writable file) is fatal: print the loader's own message —
 * already written to name the offending path — to stderr, rather than
 * letting the rejection surface as an unhandled-rejection stack trace.
 * `process.stderr.write` runs before `log/index.ts` could: that module
 * itself imports `configuration/index.ts`, so using it here would reintroduce
 * the same ordering bug this file exists to prevent.
 *
 * This sets `process.exitCode` rather than calling `process.exit(1)`. A
 * `process.exit()` right after `stderr.write()` can truncate the message
 * when stderr is a pipe (the write is async under the hood; exit tears the
 * process down before it's guaranteed to have flushed). Setting the exit
 * code and simply returning avoids the race, and it's safe here specifically
 * because nothing on this failure path keeps the event loop alive: this
 * module never imports `./main.js` (the only thing that would), and nothing
 * else in the app imports `./index.js` (this file) — `agent/index.ts` and
 * `tag/index.ts` have same-named modules other files import, but this
 * top-level entrypoint isn't one of them. With no pending handles or timers,
 * Node exits on its own once this module finishes, after the stderr write
 * has drained.
 *
 * `config validate` and `config export` (roadmap 7.1 slice 3) are checked
 * for and dispatched *before* the load above, via `runConfigCommandIfRequested`
 * — see `configuration/config-cli.ts`'s module doc comment for the full
 * reasoning. In short: both build their own candidate file (`--file` for
 * validate, `--out` for export's write target) independently of whatever
 * this bootstrap's own auto-discovery would load, and — the load-bearing
 * reason — a broken *default* drydock.yml must not crash the process before
 * `config validate` gets a chance to report on exactly that breakage itself.
 * `config migrate` isn't part of that dispatch (`runConfigCommandIfRequested`
 * returns `null` for it): it doesn't touch drydock.yml, so it keeps its
 * existing dispatch site in `main.js`, after the load below, unchanged.
 */
async function bootstrap(): Promise<void> {
  if (process.argv.includes('--require-fips', 2)) {
    const { checkFipsRuntime } = await import('./runtime/fips.js');
    if (!checkFipsRuntime()) {
      process.stderr.write(
        'Drydock requires Node FIPS mode and working SHA-256 and TLS providers.\n',
      );
      process.exitCode = 1;
      return;
    }
    process.argv = process.argv.filter((arg, index) => index < 2 || arg !== '--require-fips');
  }
  const argv = process.argv.slice(2);
  if (argv[0] === 'kubernetes-images') {
    const { runKubernetesImages } = await import('./cli/kubernetes-images.js');
    process.exitCode = await runKubernetesImages(process.stdin, argv.slice(1));
    return;
  }
  // `config-cli.ts` reaches `configuration/index.ts` through
  // `file/validate.ts`, and that module merges the file layer the moment it
  // evaluates. A static import of the CLI here evaluated that chain before
  // `loadConfigFileIntoLayer` had run, so every file-sourced value was
  // missing from the merged configuration at runtime while the file still
  // reported as present (caught by e2e `api-config.feature`). Only import it
  // when a `config` subcommand was actually asked for.
  if (argv[0] === 'config') {
    const { runConfigCommandIfRequested } = await import('./configuration/config-cli.js');
    const commandExitCode = await runConfigCommandIfRequested(argv);
    if (commandExitCode !== null) {
      process.exitCode = commandExitCode;
      return;
    }
  }

  try {
    await loadConfigFileIntoLayer();
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
    return;
  }

  if (argv[0] === 'totp') {
    process.exitCode = await runTotpCommandFromBootstrap(argv.slice(1));
    return;
  }

  if (argv[0] === 'scan') {
    await runScanFromBootstrap(argv.slice(1));
    return;
  }

  await import('./main.js');
}

await bootstrap();
