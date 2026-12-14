#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

import { isExcludedFromMutation } from './stryker-excluded-paths.mjs';

function usage(message) {
  if (message) {
    console.error(message);
    console.error('');
  }
  console.error(
    'Usage: node scripts/aggregate-stryker-score.mjs --input <dir> [--expected-count <n>] [--max-missing <n>] [--ignore-static-shards <a,b>] --summary-out <file> --score-out <file>',
  );
  console.error('       node scripts/aggregate-stryker-score.mjs --summarize <summary.json>');
  process.exit(1);
}

function summarizeToMarkdown(summaryPath) {
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  const totals = summary.totals;
  const expectedLabel =
    summary.expectedReportCount != null ? ` / ${summary.expectedReportCount} expected` : '';
  const shardsTotalLabel = summary.shardsTotal != null ? ` / ${summary.shardsTotal}` : '';
  const lines = [
    '### Aggregate Mutation Score',
    `- Shards run: ${summary.shardsRun ?? summary.mutationReportCount}${shardsTotalLabel}.`,
    `- Reports aggregated: ${summary.mutationReportCount}${expectedLabel}.`,
    `- Mutation score: ${totals.mutationScore.toFixed(2)}%.`,
    `- Detected / valid: ${totals.detected} / ${totals.valid}.`,
    `- Undetected: ${totals.undetected}.`,
    `- Invalid: ${totals.invalid}.`,
    `- Ignored: ${totals.ignored}.`,
    `- Static survivors excluded: ${totals.staticSurvivors ?? 0}.`,
    `- Stale excluded (files outside the mutate globs): ${totals.staleExcluded ?? 0}.`,
  ];
  if (summary.isComplete === false && summary.missingReportCount > 0) {
    const detail =
      summary.isAcceptable === false
        ? `${summary.missingReportCount} reports missing, more than the ${summary.maxMissing} allowed`
        : `${summary.missingReportCount} reports missing`;
    lines.push(`- Status: ${summary.isAcceptable === false ? 'FAILED' : 'PARTIAL'} (${detail}).`);
  } else if (summary.mutationReportCount === 0) {
    lines.push('- Status: FAILED (no mutation reports found).');
  }
  if ((summary.reports ?? []).length > 0) {
    lines.push('', '#### Shards by non-static survivors', '', ...formatShardTable(summary.reports));
  }
  console.log(lines.join('\n'));
}

function rankShards(reports) {
  return [...reports].sort(
    (left, right) =>
      right.survived - left.survived ||
      right.noCoverage - left.noCoverage ||
      left.shard.localeCompare(right.shard),
  );
}

function formatShardTable(reports) {
  const rows = rankShards(reports).map((report) => [
    report.shard,
    `${report.mutationScore.toFixed(2)}%`,
    String(report.survived),
    String(report.staticSurvivors),
    String(report.noCoverage),
    String(report.staleExcluded ?? 0),
  ]);
  const header = ['shard', 'score', 'survived', 'static excluded', 'no coverage', 'stale excluded'];
  return [header, ...rows].map(
    (row, index) => `| ${row.join(' | ')} |${index === 0 ? '\n|---|---|---|---|---|---|' : ''}`,
  );
}

function requireArgValue(argv, index, argName, usage) {
  const value = argv[index + 1];
  if (!value) {
    usage(`Missing value for ${argName}`);
  }
  return value;
}

function setParsedArg(args, arg, value) {
  switch (arg) {
    case '--expected-count':
      args.expectedCount = Number.parseInt(value, 10);
      return;
    case '--ignore-static-shards':
      args.ignoreStaticShards = value
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean);
      return;
    case '--input':
      args.input = value;
      return;
    case '--max-missing':
      args.maxMissing = Number.parseInt(value, 10);
      return;
    case '--score-out':
      args.scoreOut = value;
      return;
    case '--summarize':
      args.summarize = value;
      return;
    case '--summary-out':
      args.summaryOut = value;
      return;
    default:
      throw new Error(`Unknown argument: ${arg}`);
  }
}

function parseArgs(argv) {
  const args = {
    expectedCount: null,
    ignoreStaticShards: [],
    input: null,
    maxMissing: 0,
    scoreOut: null,
    summarize: null,
    summaryOut: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) {
      usage(`Unknown argument: ${arg}`);
    }

    const next = requireArgValue(argv, index, arg, usage);
    setParsedArg(args, arg, next);
    index += 1;
  }

  if (args.summarize) {
    return args;
  }

  if (!args.input || !args.scoreOut || !args.summaryOut) {
    usage('Missing one or more required arguments');
  }

  if (
    args.expectedCount !== null &&
    (!Number.isInteger(args.expectedCount) || args.expectedCount < 1)
  ) {
    usage('--expected-count must be a positive integer');
  }

  if (!Number.isInteger(args.maxMissing) || args.maxMissing < 0) {
    usage('--max-missing must be a non-negative integer');
  }

  if (args.maxMissing > 0 && args.expectedCount === null) {
    usage('--max-missing requires --expected-count');
  }

  return args;
}

function createCounts() {
  return {
    compileErrors: 0,
    covered: 0,
    detected: 0,
    ignored: 0,
    invalid: 0,
    killed: 0,
    noCoverage: 0,
    pending: 0,
    runtimeErrors: 0,
    staleExcluded: 0,
    staticSurvivors: 0,
    survived: 0,
    timeout: 0,
    total: 0,
    undetected: 0,
    valid: 0,
  };
}

function addCounts(target, source) {
  for (const key of Object.keys(target)) {
    const value = source[key];
    if (typeof value === 'number') {
      target[key] += value;
    }
  }
}

function finalizeCounts(counts) {
  counts.detected = counts.killed + counts.timeout;
  counts.undetected = counts.survived + counts.noCoverage;
  counts.covered = counts.detected + counts.survived;
  counts.invalid = counts.runtimeErrors + counts.compileErrors;
  counts.valid = counts.detected + counts.undetected;
  counts.mutationScore =
    counts.valid === 0 ? 0 : Number(((counts.detected / counts.valid) * 100).toFixed(2));
  counts.coveredMutationScore =
    counts.covered === 0 ? 0 : Number(((counts.detected / counts.covered) * 100).toFixed(2));
  return counts;
}

const MUTANT_STATUS_TO_COUNT = {
  CompileError: 'compileErrors',
  Ignored: 'ignored',
  Killed: 'killed',
  NoCoverage: 'noCoverage',
  Pending: 'pending',
  RuntimeError: 'runtimeErrors',
  Survived: 'survived',
  Timeout: 'timeout',
};

function addMutantStatus(counts, mutantStatus, reportPath) {
  const key = MUTANT_STATUS_TO_COUNT[mutantStatus];
  if (!key) {
    throw new Error(`Unknown mutant status "${mutantStatus}" in ${reportPath}`);
  }
  counts[key] += 1;
}

function collectMutationReports(root) {
  const reports = [];
  const queue = [root];

  while (queue.length > 0) {
    const current = queue.pop();
    const stat = fs.statSync(current);

    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        queue.push(path.join(current, entry.name));
      }
      continue;
    }

    if (path.basename(current) === 'mutation.json') {
      reports.push(current);
    }
  }

  return reports.sort((left, right) => left.localeCompare(right));
}

// Stryker 9.6.1 still runs module-load mutants under --ignoreStatic and reports them
// Survived even though tests cover them, so on those shards they are counted apart
// from the score.
function summarizeCountsFromMutants(counts, file, reportPath, ignoreStatic) {
  for (const mutant of file.mutants ?? []) {
    counts.total += 1;
    if (ignoreStatic && mutant.static === true && mutant.status === 'Survived') {
      counts.staticSurvivors += 1;
      continue;
    }
    addMutantStatus(counts, mutant.status, reportPath);
  }
}

// Artifacts are named mutation-report-<shard>-<runId>-<attempt>; fall back to the
// report's parent directory for any other layout.
function shardNameFor(reportPath) {
  const dirName = path.basename(path.dirname(reportPath));
  const match = /^mutation-report-(.+)-\d+-\d+$/.exec(dirName);
  return match ? match[1] : dirName;
}

function readShardMeta(reportPath) {
  const metaPath = path.join(path.dirname(reportPath), 'shard-meta.json');
  if (!fs.existsSync(metaPath)) {
    return {};
  }
  return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
}

function buildReportSummary(raw, counts, reportPath) {
  return {
    file: reportPath,
    framework: raw.framework?.name ?? null,
    mutationScore: counts.mutationScore,
    mutationScoreBasedOnCoveredCode: counts.coveredMutationScore,
    projectRoot: raw.projectRoot ?? null,
    reportType: raw.config?.dashboard?.reportType ?? null,
    thresholds: raw.thresholds ?? null,
    ...counts,
  };
}

function summarizeReport(reportPath, ignoreStaticShards) {
  const raw = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const counts = createCounts();
  const shard = shardNameFor(reportPath);
  const ignoreStatic =
    readShardMeta(reportPath).ignoreStatic === true || ignoreStaticShards.includes(shard);

  for (const [filePath, file] of Object.entries(raw.files ?? {})) {
    // An old incremental baseline carries files forward that the mutate globs now
    // exclude (test helpers); they are not part of the score.
    if (isExcludedFromMutation(filePath)) {
      counts.staleExcluded += (file.mutants ?? []).length;
      continue;
    }
    summarizeCountsFromMutants(counts, file, reportPath, ignoreStatic);
  }

  finalizeCounts(counts);

  return { ...buildReportSummary(raw, counts, reportPath), shard, ignoreStatic };
}

function ensureDirectory(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.summarize) {
    summarizeToMarkdown(path.resolve(args.summarize));
    return;
  }

  const inputPath = path.resolve(args.input);

  if (!fs.existsSync(inputPath)) {
    usage(`Input path does not exist: ${inputPath}`);
  }

  const mutationReports = collectMutationReports(inputPath);

  const totals = createCounts();
  const reports = mutationReports.map((reportPath) => {
    const summary = summarizeReport(reportPath, args.ignoreStaticShards);
    addCounts(totals, summary);
    return {
      file: summary.file,
      shard: summary.shard,
      ignoreStatic: summary.ignoreStatic,
      survived: summary.survived,
      noCoverage: summary.noCoverage,
      staticSurvivors: summary.staticSurvivors,
      staleExcluded: summary.staleExcluded,
      mutationScore: summary.mutationScore,
      mutationScoreBasedOnCoveredCode: summary.mutationScoreBasedOnCoveredCode,
      projectRoot: summary.projectRoot,
      total: summary.total,
      valid: summary.valid,
      detected: summary.detected,
      undetected: summary.undetected,
      ignored: summary.ignored,
      runtimeErrors: summary.runtimeErrors,
      compileErrors: summary.compileErrors,
    };
  });

  finalizeCounts(totals);

  const missingReportCount =
    args.expectedCount !== null ? Math.max(args.expectedCount - mutationReports.length, 0) : 0;

  // Zero reports is always a failure; otherwise up to --max-missing shards may be absent
  // (a crashed or flaky shard must not block the dashboard publish for a whole month).
  const isAcceptable = mutationReports.length > 0 && missingReportCount <= args.maxMissing;

  const summaryOutput = {
    generatedAt: new Date().toISOString(),
    input: inputPath,
    mutationReportCount: mutationReports.length,
    shardsRun: mutationReports.length,
    ...(args.expectedCount !== null && {
      expectedReportCount: args.expectedCount,
      shardsTotal: args.expectedCount,
      missingReportCount,
      maxMissing: args.maxMissing,
      isComplete: missingReportCount === 0,
    }),
    isAcceptable,
    totals,
    reports,
  };
  const scoreOutput = {
    mutationScore: totals.mutationScore,
  };

  const summaryOutPath = path.resolve(args.summaryOut);
  const scoreOutPath = path.resolve(args.scoreOut);
  ensureDirectory(summaryOutPath);
  ensureDirectory(scoreOutPath);
  fs.writeFileSync(summaryOutPath, `${JSON.stringify(summaryOutput, null, 2)}\n`);
  fs.writeFileSync(scoreOutPath, `${JSON.stringify(scoreOutput, null, 2)}\n`);

  const shardsLabel =
    args.expectedCount !== null
      ? `${mutationReports.length}/${args.expectedCount} shards`
      : `${mutationReports.length} reports`;
  console.log(
    `Aggregated ${shardsLabel}. Mutation score ${totals.mutationScore.toFixed(2)} (${totals.detected}/${totals.valid}).`,
  );
  console.log(`Static survivors excluded: ${totals.staticSurvivors}.`);
  console.log(`Stale excluded (files outside the mutate globs): ${totals.staleExcluded}.`);
  if (reports.length > 0) {
    console.log(formatShardTable(reports).join('\n'));
  }

  if (mutationReports.length === 0) {
    throw new Error(`No mutation.json files found under ${inputPath}`);
  }
  if (missingReportCount > args.maxMissing) {
    throw new Error(
      `Only ${mutationReports.length} of ${args.expectedCount} shards produced a mutation report (${missingReportCount} missing, at most ${args.maxMissing} allowed) under ${inputPath}`,
    );
  }
}

main();
