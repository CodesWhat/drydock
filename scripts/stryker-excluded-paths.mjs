// Paths every mutation shard excludes from --mutate (see quality-mutation-monthly.yml):
// !**/*.test.ts, !**/*.test.helpers.ts, !**/*.fuzz.test.ts, !**/*.d.ts,
// !**/*.typecheck.ts and !test/**. Shared by the score aggregator and the incremental
// baseline pruner so both agree on what counts as outside the mutate globs.
const EXCLUDED_SUFFIXES = [
  '.test.ts',
  '.test.helpers.ts',
  '.fuzz.test.ts',
  '.d.ts',
  '.typecheck.ts',
];

export function isExcludedFromMutation(filePath) {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  return (
    normalized.startsWith('test/') ||
    EXCLUDED_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  );
}
