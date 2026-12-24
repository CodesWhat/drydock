import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { assessGates, hasCurrentApproval } from './release-pr-gates.mjs';

const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'b'.repeat(40);
const BOT = 'coderabbitai[bot]';

const run = (name, conclusion = 'SUCCESS') => ({
  __typename: 'CheckRun',
  name,
  conclusion,
});

const makePr = (overrides = {}) => ({
  headRefOid: HEAD,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  statusCheckRollup: [run('build'), run('test'), run('CodeQL')],
  ...overrides,
});

const makeRules = () => [
  {
    type: 'required_status_checks',
    parameters: {
      required_status_checks: [{ context: 'build' }, { context: 'test' }],
    },
  },
  {
    type: 'code_scanning',
    parameters: {
      code_scanning_tools: [{ tool: 'CodeQL', security_alerts_threshold: 'all' }],
    },
  },
];

const summaryBody = (sourceCommitId, coveredCommitId, kind = 'reviewed', extra = {}) =>
  `Walkthrough\n<!-- final_review_risk_coverage:${JSON.stringify({
    sourceCommitId,
    coveredCommitId,
    kind,
    ...extra,
  })} -->`;

const botComment = (body, login = BOT) => ({ user: { login }, body });

const assess = (overrides = {}) =>
  assessGates({
    pr: makePr(),
    rules: makeRules(),
    comments: [],
    reviews: [],
    expectedHead: HEAD,
    allowedSkips: [],
    ...overrides,
  });

const pendingText = (result) => result.pending.join('\n');

describe('assessGates: ready path', () => {
  test('approved, clean, current head with all required contexts and CodeQL is ready', () => {
    const result = assess();
    assert.equal(result.ready, true);
    assert.deepEqual(result.pending, []);
    assert.equal(result.quota, false);
    assert.equal(result.summaryReviewed, false);
  });

  test('an allowed skip on a non-scanner context does not block', () => {
    const result = assess({
      pr: makePr({
        statusCheckRollup: [run('build'), run('test'), run('CodeQL'), run('e2e', 'SKIPPED')],
      }),
      allowedSkips: ['e2e'],
    });
    assert.equal(result.ready, true);
    assert.deepEqual(result.pending, []);
  });

  test('CodeRabbit is optional: no CodeRabbit activity still ready', () => {
    const result = assess({ comments: [], reviews: [] });
    assert.equal(result.ready, true);
    assert.equal(result.summaryReviewed, false);
  });
});

describe('assessGates: scanner gate', () => {
  test('missing scanner blocks', () => {
    const result = assess({
      pr: makePr({ statusCheckRollup: [run('build'), run('test')] }),
    });
    assert.equal(result.ready, false);
    assert.match(pendingText(result), /CodeQL/);
  });

  test('failed scanner blocks', () => {
    const result = assess({
      pr: makePr({
        statusCheckRollup: [run('build'), run('test'), run('CodeQL', 'FAILURE')],
      }),
    });
    assert.equal(result.ready, false);
    assert.match(pendingText(result), /CodeQL/);
  });

  test('missing scanner blocks even when allowedSkips lists it', () => {
    const result = assess({
      pr: makePr({ statusCheckRollup: [run('build'), run('test')] }),
      allowedSkips: ['CodeQL'],
    });
    assert.equal(result.ready, false);
    assert.match(pendingText(result), /CodeQL/);
  });

  test('skipped scanner blocks even when allowedSkips lists it', () => {
    const result = assess({
      pr: makePr({
        statusCheckRollup: [run('build'), run('test'), run('CodeQL', 'SKIPPED')],
      }),
      allowedSkips: ['CodeQL'],
    });
    assert.equal(result.ready, false);
    assert.match(pendingText(result), /CodeQL/);
  });

  test('failed scanner blocks even when allowedSkips lists it', () => {
    const result = assess({
      pr: makePr({
        statusCheckRollup: [run('build'), run('test'), run('CodeQL', 'FAILURE')],
      }),
      allowedSkips: ['CodeQL'],
    });
    assert.equal(result.ready, false);
  });
});

describe('assessGates: required contexts', () => {
  test('missing required context blocks', () => {
    const result = assess({
      pr: makePr({ statusCheckRollup: [run('build'), run('CodeQL')] }),
    });
    assert.equal(result.ready, false);
    assert.match(pendingText(result), /test/);
  });

  test('failed required context blocks', () => {
    const result = assess({
      pr: makePr({
        statusCheckRollup: [run('build'), run('test', 'FAILURE'), run('CodeQL')],
      }),
    });
    assert.equal(result.ready, false);
    assert.match(pendingText(result), /test/);
  });

  test('skipped required context blocks unless allowed', () => {
    const rollup = [run('build'), run('test', 'SKIPPED'), run('CodeQL')];
    const blocked = assess({ pr: makePr({ statusCheckRollup: rollup }) });
    assert.equal(blocked.ready, false);
    const allowed = assess({
      pr: makePr({ statusCheckRollup: rollup }),
      allowedSkips: ['test'],
    });
    assert.equal(allowed.ready, true);
  });

  test('duplicate result for a required context fails closed', () => {
    const result = assess({
      pr: makePr({
        statusCheckRollup: [run('build'), run('test'), run('test', 'FAILURE'), run('CodeQL')],
      }),
    });
    assert.equal(result.ready, false);
    assert.match(pendingText(result), /test/);
  });

  test('duplicate result fails closed even when both are green', () => {
    const result = assess({
      pr: makePr({
        statusCheckRollup: [run('build'), run('build'), run('test'), run('CodeQL')],
      }),
    });
    assert.equal(result.ready, false);
    assert.match(pendingText(result), /build/);
  });

  test('duplicate scanner result fails closed', () => {
    const result = assess({
      pr: makePr({
        statusCheckRollup: [run('build'), run('test'), run('CodeQL'), run('CodeQL', 'FAILURE')],
      }),
    });
    assert.equal(result.ready, false);
    assert.match(pendingText(result), /CodeQL/);
  });
});

describe('assessGates: head and PR state', () => {
  test('stale head blocks', () => {
    const result = assess({ pr: makePr({ headRefOid: OLD_HEAD }) });
    assert.equal(result.ready, false);
    assert.ok(result.pending.length > 0);
  });

  test('review decision other than APPROVED blocks', () => {
    const result = assess({ pr: makePr({ reviewDecision: 'REVIEW_REQUIRED' }) });
    assert.equal(result.ready, false);
  });

  test('non-clean merge state blocks', () => {
    const result = assess({ pr: makePr({ mergeStateStatus: 'BLOCKED' }) });
    assert.equal(result.ready, false);
  });

  test('draft PR blocks', () => {
    const result = assess({ pr: makePr({ isDraft: true }) });
    assert.equal(result.ready, false);
  });

  test('closed PR blocks', () => {
    const result = assess({ pr: makePr({ state: 'CLOSED' }) });
    assert.equal(result.ready, false);
  });

  test('conflicting PR blocks', () => {
    const result = assess({ pr: makePr({ mergeable: 'CONFLICTING' }) });
    assert.equal(result.ready, false);
  });
});

describe('assessGates: CodeRabbit quota', () => {
  test('quota notice in a review body sets quota and does not block an approved PR', () => {
    const result = assess({
      reviews: [
        {
          user: { login: BOT },
          state: 'COMMENTED',
          commit_id: HEAD,
          body: 'Rate limit exceeded. Please wait 12 minutes before requesting another review.',
        },
      ],
    });
    assert.equal(result.quota, true);
    assert.equal(result.ready, true);
  });

  test('quota notice in a comment sets quota', () => {
    const result = assess({
      comments: [botComment('> [!WARNING]\n> Rate limit exceeded\n\nretry later')],
    });
    assert.equal(result.quota, true);
    assert.equal(result.ready, true);
  });

  test('quota stays false without the notice', () => {
    const result = assess({
      comments: [botComment('Walkthrough: looks fine')],
      reviews: [{ user: { login: BOT }, state: 'COMMENTED', body: 'No issues.' }],
    });
    assert.equal(result.quota, false);
  });

  test('a quota notice never substitutes for the required approval', () => {
    const result = assess({
      pr: makePr({ reviewDecision: 'REVIEW_REQUIRED' }),
      comments: [botComment('Rate limit exceeded')],
    });
    assert.equal(result.quota, true);
    assert.equal(result.ready, false);
  });
});

describe('assessGates: CodeRabbit summary marker', () => {
  test('exact reviewed marker for the expected head is recognised', () => {
    const result = assess({ comments: [botComment(summaryBody(HEAD, HEAD))] });
    assert.equal(result.summaryReviewed, true);
    assert.equal(result.ready, true);
  });

  test('stale sourceCommitId is rejected', () => {
    const result = assess({ comments: [botComment(summaryBody(OLD_HEAD, HEAD))] });
    assert.equal(result.summaryReviewed, false);
  });

  test('mismatched coveredCommitId is rejected', () => {
    const result = assess({ comments: [botComment(summaryBody(HEAD, OLD_HEAD))] });
    assert.equal(result.summaryReviewed, false);
  });

  test('marker for an older head on both ids is rejected', () => {
    const result = assess({ comments: [botComment(summaryBody(OLD_HEAD, OLD_HEAD))] });
    assert.equal(result.summaryReviewed, false);
  });

  test('kind other than reviewed is rejected', () => {
    const result = assess({
      comments: [botComment(summaryBody(HEAD, HEAD, 'skipped'))],
    });
    assert.equal(result.summaryReviewed, false);
  });

  test('marker from a non-bot user is rejected', () => {
    const result = assess({
      comments: [botComment(summaryBody(HEAD, HEAD), 'someone-else')],
    });
    assert.equal(result.summaryReviewed, false);
  });

  test('a look-alike bot login is rejected', () => {
    const result = assess({
      comments: [botComment(summaryBody(HEAD, HEAD), 'coderabbitai')],
    });
    assert.equal(result.summaryReviewed, false);
  });

  test('marker in a review body from the bot is recognised', () => {
    const result = assess({
      reviews: [
        {
          user: { login: BOT },
          state: 'COMMENTED',
          commit_id: HEAD,
          body: summaryBody(HEAD, HEAD),
        },
      ],
    });
    assert.equal(result.summaryReviewed, true);
  });

  test('malformed marker JSON is rejected', () => {
    const result = assess({
      comments: [botComment('<!-- final_review_risk_coverage:{not json} -->')],
    });
    assert.equal(result.summaryReviewed, false);
  });

  test('summary cannot substitute for the required approval', () => {
    const result = assess({
      pr: makePr({ reviewDecision: 'REVIEW_REQUIRED' }),
      comments: [botComment(summaryBody(HEAD, HEAD))],
    });
    assert.equal(result.summaryReviewed, true);
    assert.equal(result.ready, false);
  });

  test('summary does not rescue a failed required check', () => {
    const result = assess({
      pr: makePr({
        statusCheckRollup: [run('build'), run('test', 'FAILURE'), run('CodeQL')],
      }),
      comments: [botComment(summaryBody(HEAD, HEAD))],
    });
    assert.equal(result.ready, false);
  });
});

test('the latest decision from a non-author must approve this head', () => {
  const approval = { user: { login: 'reviewer' }, state: 'APPROVED', commit_id: HEAD };
  const current = (...reviews) => hasCurrentApproval(reviews, 'author', HEAD);
  assert.ok(current(approval, { ...approval, state: 'COMMENTED' }));
  assert.ok(!current({ ...approval, user: { login: 'author' } }));
  assert.ok(!current({ ...approval, user: { login: BOT } }));
  assert.ok(!current({ ...approval, commit_id: OLD_HEAD }));
  assert.ok(!current(approval, { ...approval, state: 'DISMISSED' }));
  assert.ok(!current(approval, { ...approval, state: 'CHANGES_REQUESTED' }));
});
test('a quota notice or excluded files cannot count as a complete summary', () => {
  for (const body of [
    `Rate limit exceeded ${summaryBody(HEAD, HEAD)}`,
    summaryBody(HEAD, HEAD, 'reviewed', { pathFiltersExcludedFiles: true }),
  ]) {
    assert.equal(assess({ comments: [botComment(body)] }).summaryReviewed, false);
  }
});
