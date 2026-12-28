import { getDockerWatcherRegistryId } from './container-init.js';

/**
 * The engine client of a container's Docker watcher, when the watcher is registered and its
 * `dockerApi` has every method in `requiredMethods`. Anything else, such as a missing watcher
 * or a watcher with no engine connection, resolves undefined so callers can fall back.
 */
export function findWatcherDockerApi<Api>(
  watchers: Record<string, unknown>,
  watcherName: string,
  agent: string | undefined,
  requiredMethods: readonly (keyof Api & string)[],
): Api | undefined {
  const watcher = watchers[getDockerWatcherRegistryId(watcherName, agent)];
  if (!watcher || typeof watcher !== 'object') {
    return undefined;
  }
  const dockerApi = (watcher as { dockerApi?: Record<string, unknown> | null }).dockerApi;
  if (!dockerApi) {
    return undefined;
  }
  return requiredMethods.every((method) => typeof dockerApi[method] === 'function')
    ? (dockerApi as Api)
    : undefined;
}
