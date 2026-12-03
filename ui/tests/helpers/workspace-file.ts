import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Read a file from elsewhere in the monorepo (for example `app/...` from a `ui/` test).
 *
 * A cwd-relative `../app/...` path breaks under Stryker, which runs tests from a sandbox copy of
 * `ui/` at `ui/.stryker-tmp/<sandbox>/` where the sibling workspace does not exist. Walking
 * up from the calling test finds the same file in a normal checkout (first ancestor) and the
 * real repo root from inside the sandbox, so the assertion stays real in both.
 */
export function readWorkspaceFile(fromUrl: string, repoRelativePath: string): string {
  const start = fileURLToPath(fromUrl);
  let dir = dirname(start);
  for (;;) {
    const candidate = join(dir, repoRelativePath);
    if (existsSync(candidate)) {
      return readFileSync(candidate, 'utf8');
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Workspace file not found above ${start}: ${repoRelativePath}`);
    }
    dir = parent;
  }
}

/**
 * Resolve a directory elsewhere in the monorepo, walking up from the calling test like
 * readWorkspaceFile so it also works from a Stryker sandbox copy of `ui/`.
 */
export function resolveWorkspaceDir(fromUrl: string, repoRelativePath: string): string {
  const start = fileURLToPath(fromUrl);
  let dir = dirname(start);
  for (;;) {
    const candidate = join(dir, repoRelativePath);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Workspace directory not found above ${start}: ${repoRelativePath}`);
    }
    dir = parent;
  }
}
