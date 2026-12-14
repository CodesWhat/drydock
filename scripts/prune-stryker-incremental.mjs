#!/usr/bin/env node

// Stryker carries every file in the incremental baseline forward, even ones the current
// --mutate globs exclude (IncrementalDiffer keeps old mutants that are no longer in
// mutated scope). A baseline recorded before test helpers were excluded therefore keeps
// reporting their mutants forever. Drop those entries before the run so they stop
// resurfacing in mutation.json.
import fs from 'node:fs';
import path from 'node:path';

import { isExcludedFromMutation } from './stryker-excluded-paths.mjs';

const [incrementalArg] = process.argv.slice(2);
if (!incrementalArg || process.argv.length > 3) {
  console.error('Usage: node scripts/prune-stryker-incremental.mjs <incremental-file>');
  process.exit(1);
}

const incrementalPath = path.resolve(incrementalArg);
// Read first and treat ENOENT as "no baseline" rather than checking existence and then
// reading, so nothing can change the file between the check and the use.
let raw;
try {
  raw = fs.readFileSync(incrementalPath, 'utf8');
} catch (error) {
  if (error?.code === 'ENOENT') {
    console.log(`No incremental file at ${incrementalPath}; nothing to prune.`);
    process.exit(0);
  }
  throw error;
}

const report = JSON.parse(raw);
const files = report.files ?? {};
let prunedFiles = 0;
let prunedMutants = 0;
const kept = {};
for (const [filePath, entry] of Object.entries(files)) {
  if (isExcludedFromMutation(filePath)) {
    prunedFiles += 1;
    prunedMutants += entry.mutants?.length ?? 0;
  } else {
    kept[filePath] = entry;
  }
}

if (prunedFiles > 0) {
  fs.writeFileSync(incrementalPath, JSON.stringify({ ...report, files: kept }));
}
console.log(`Pruned ${prunedFiles} file(s) (${prunedMutants} mutant(s)) from ${incrementalPath}.`);
