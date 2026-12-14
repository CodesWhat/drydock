// Baseline ratchet for the qlty smells gate: the committed numbers can only go down.

export function loadBaseline(raw) {
  const parsed = JSON.parse(raw);
  const isCount = (value) => Number.isInteger(value) && value >= 0;
  if (!isCount(parsed?.total) || typeof parsed.categories !== 'object' || !parsed.categories) {
    throw new Error('Smells baseline must have an integer "total" and a "categories" object.');
  }
  for (const [rule, count] of Object.entries(parsed.categories)) {
    if (!isCount(count)) {
      throw new Error(`Smells baseline count for ${rule} must be a non-negative integer.`);
    }
  }
  return { total: parsed.total, categories: { ...parsed.categories } };
}

export function serializeBaseline(baseline) {
  const categories = Object.fromEntries(
    Object.entries(baseline.categories).sort(
      (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
    ),
  );
  return `${JSON.stringify({ total: baseline.total, categories }, null, 2)}\n`;
}

// current: { total, categories }. A rule missing from the baseline has a ceiling of 0.
export function evaluateBaseline(current, baseline) {
  const exceeded = [];
  const improved = [];

  const compare = (label, now, ceiling) => {
    if (now > ceiling) {
      exceeded.push({ label, now, ceiling });
    } else if (now < ceiling) {
      improved.push({ label, now, ceiling });
    }
  };

  compare('total', current.total, baseline.total);
  const rules = new Set([...Object.keys(baseline.categories), ...Object.keys(current.categories)]);
  for (const rule of [...rules].sort()) {
    compare(rule, current.categories[rule] ?? 0, baseline.categories[rule] ?? 0);
  }

  return { exceeded, improved, ok: exceeded.length === 0 };
}

// Never raises: each number is the smaller of the current count and the baseline.
export function lowerBaseline(current, baseline) {
  const categories = {};
  for (const rule of Object.keys(baseline.categories)) {
    categories[rule] = Math.min(current.categories[rule] ?? 0, baseline.categories[rule]);
  }
  return { total: Math.min(current.total, baseline.total), categories };
}

export function formatBaselineReport(evaluation, baselinePath) {
  const lines = [];
  if (!evaluation.ok) {
    lines.push(
      `AI_ACTION_REQUIRED: qlty smells went above the baseline in ${baselinePath}. Fix the new smells; do not raise the baseline.`,
    );
    for (const { label, now, ceiling } of evaluation.exceeded) {
      lines.push(`- ${label}: ${now} > ${ceiling}`);
    }
    return lines;
  }
  if (evaluation.improved.length > 0) {
    lines.push(
      `Qlty smells are below the baseline. Lower ${baselinePath} to these numbers in this PR (or run with --update-baseline):`,
    );
    for (const { label, now, ceiling } of evaluation.improved) {
      lines.push(`- ${label}: ${ceiling} -> ${now}`);
    }
  }
  return lines;
}
