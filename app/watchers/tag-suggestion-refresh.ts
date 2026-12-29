let generation = 0;

export function requestTagSuggestionRefresh(): void {
  generation += 1;
}

export function getTagSuggestionGeneration(): number {
  return generation;
}
