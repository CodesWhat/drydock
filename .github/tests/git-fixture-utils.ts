import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repositoryEnvNames = [
  ...execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
    .trim()
    .split('\n'),
  'GIT_CEILING_DIRECTORIES',
];

/**
 * Environment for throwaway fixture repositories. Hook-exported repository
 * paths would otherwise redirect every command at the real checkout.
 */
export function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of repositoryEnvNames) delete env[name];
  for (const name of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(name)) delete env[name];
  }
  return {
    ...env,
    GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'gc.auto',
    GIT_CONFIG_VALUE_0: '0',
    GIT_CONFIG_KEY_1: 'protocol.version',
    GIT_CONFIG_VALUE_1: '2',
    // git fetch/commit spawn a detached `git maintenance run --auto` that outlives the
    // command and can touch .git/shallow while the next fixture command reads it
    // ("shallow file has changed since we read it"). gc.auto=0 alone doesn't stop it.
    GIT_CONFIG_KEY_2: 'maintenance.auto',
    GIT_CONFIG_VALUE_2: 'false',
    GIT_CONFIG_KEY_3: 'gc.autoDetach',
    GIT_CONFIG_VALUE_3: 'false',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.test',
  };
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', stdio: 'pipe' }).trim();
}

export function commitAll(cwd: string, subject: string): string {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '--allow-empty', '-m', `test(fixtures): ${subject}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

export interface RepositoryFixture {
  root: string;
  /** Working copy used to author commits and push them to the remote. */
  seed: string;
  remoteUrl: string;
}

/** Creates a bare remote plus a seed clone on `main`, then removes both afterwards. */
export function withRemote(run: (fixture: RepositoryFixture) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'drydock-gha-'));
  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  try {
    git(root, 'init', '--bare', '--initial-branch=main', remote);
    git(root, 'init', '--initial-branch=main', seed);
    git(seed, 'remote', 'add', 'origin', remote);
    run({ root, seed, remoteUrl: pathToFileURL(remote).href });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Shallow single-commit checkout of `sha`, like actions/checkout on a PR merge ref. */
export function shallowCheckout(fixture: RepositoryFixture, name: string, sha: string): string {
  const work = join(fixture.root, name);
  git(fixture.root, 'init', '--quiet', work);
  git(work, 'remote', 'add', 'origin', fixture.remoteUrl);
  git(work, 'fetch', '--quiet', '--no-tags', '--depth=1', 'origin', sha);
  git(work, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
  return work;
}

/** Runs a workflow `run:` body the way GitHub's default bash shell does. */
export function runScript(cwd: string, script: string, env: Record<string, string>): void {
  execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    cwd,
    env: { ...gitEnv(), ...env },
    stdio: 'pipe',
  });
}
