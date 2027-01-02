import type { ContainerResult } from '../model/container.js';

let generation = 0;

export function requestTagSuggestionRefresh(): void {
  generation += 1;
}

export function getTagSuggestionGeneration(): number {
  return generation;
}

const suggestionReaders = new WeakMap<ContainerResult, () => string | null>();

export function trackTagSuggestion(result: ContainerResult, read: () => string | null): void {
  suggestionReaders.set(result, read);
  refreshTagSuggestion(result, result);
}

/** Read again just before the watcher writes, since other checks can finish during enrichment. */
export function refreshTagSuggestion(
  result: ContainerResult | undefined,
  comparison: ContainerResult | undefined,
): void {
  const read = comparison && suggestionReaders.get(comparison);
  if (!result || !read) {
    return;
  }
  const suggestion = read();
  if (suggestion === null) {
    delete result.suggestedTag;
  } else {
    result.suggestedTag = suggestion;
  }
}
