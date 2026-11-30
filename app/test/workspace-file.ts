import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Find a file from elsewhere in the monorepo (for example `ui/src/...`, `Dockerfile` or
 * `drydock.example.yml` from an `app/` test) and return its absolute path.
 *
 * A fixed `../../ui/...` hop breaks under Stryker, which runs tests from a sandbox copy of
 * `app/` at `app/.stryker-tmp/<sandbox>/` where the sibling workspace and the repo-root files do
 * not exist. Walking up from the calling test finds the same file in a normal checkout (first
 * ancestor) and the real repo root from inside the sandbox, so the assertion stays real in both.
 */
export function resolveWorkspaceFile(fromUrl: string, repoRelativePath: string): string {
  const start = fileURLToPath(fromUrl);
  let dir = dirname(start);
  for (;;) {
    const candidate = join(dir, repoRelativePath);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Workspace file not found above ${start}: ${repoRelativePath}`);
    }
    dir = parent;
  }
}

/** Read a monorepo file located by {@link resolveWorkspaceFile} as UTF-8 text. */
export function readWorkspaceFile(fromUrl: string, repoRelativePath: string): string {
  return readFileSync(resolveWorkspaceFile(fromUrl, repoRelativePath), 'utf8');
}
