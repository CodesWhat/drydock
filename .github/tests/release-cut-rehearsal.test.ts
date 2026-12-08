import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import { loadWorkflow, type WorkflowStep } from './workflow-test-utils';

// CI-8: release-cut.yml has a verify-only rehearsal mode. Every read-only
// validation runs for the given inputs and every step that writes anywhere is
// skipped. These tests pin that contract so a new publish step can't be added
// without the rehearsal gate.
const workflowPath = fileURLToPath(new URL('../workflows/release-cut.yml', import.meta.url));

const REHEARSAL_GATE = /inputs\.rehearsal\s*!=\s*true/;
// A writer's gate must be the leading conjunct, so no `||` in the existing
// condition can bypass it.
const WRITE_GATE_LEAD = /^inputs\.rehearsal\s*!=\s*true(\s*&&|\s*$)/;
// Read-only steps that need a published image: they run for GA (the
// candidate's registry copies exist) and for real cuts, but not for a
// prerelease rehearsal, which builds nothing.
const IMAGE_READ_GATE_LEAD =
  /^\(inputs\.rehearsal\s*!=\s*true\s*\|\|\s*steps\.tag\.outputs\.is_prerelease\s*==\s*'false'\)(\s*&&|\s*$)/;

// True when the expression has a `||` outside parentheses and string literals.
// Such a condition is `A || B` at the top level, so B alone can run the step
// regardless of any rehearsal exclusion in A.
function hasTopLevelOr(condition: string): boolean {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < condition.length; i += 1) {
    const char = condition[i];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
    } else if (depth === 0 && char === '|' && condition[i + 1] === '|') {
      return true;
    }
  }
  return false;
}

// The rehearsal exclusion must be a top-level conjunct: leading, and with no
// top-level `||` anywhere that could bypass it.
const WRITE_GATE = {
  test: (condition: string) => WRITE_GATE_LEAD.test(condition) && !hasTopLevelOr(condition),
};
const IMAGE_READ_GATE = {
  test: (condition: string) => IMAGE_READ_GATE_LEAD.test(condition) && !hasTopLevelOr(condition),
};

function releaseSteps(): WorkflowStep[] {
  const steps = loadWorkflow(workflowPath).jobs?.release?.steps;
  if (!steps) {
    throw new Error('Expected release-cut.yml to define a release job with steps');
  }
  return steps;
}

// Everything a step executes: its run block plus the command of a
// nick-fields/retry wrapper. Full-line shell comments are dropped so prose
// that mentions a command (the Defect 2/3 comments) never counts as one.
function stepScript(step: WorkflowStep): string {
  const command = (step.with as { command?: unknown } | undefined)?.command;
  const text = [step.run, typeof command === 'string' ? command : '']
    .filter((part): part is string => typeof part === 'string')
    .join('\n');
  return text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
}

const WRITE_COMMAND_PATTERNS: RegExp[] = [
  /docker\s+push\b/,
  /buildx\b[^\n]*--push\b/,
  /imagetools\s+create\b/,
  /cosign\S*\s+(sign|sign-blob|attest|attest-blob)\b/,
  /git\s+push\b/,
  /gh\s+release\s+(create|upload|edit)\b/,
  /gh\s+workflow\s+run\b/,
  /gh\s+api\b[^\n]*dispatches/,
];

function writeReasons(step: WorkflowStep): string[] {
  const reasons: string[] = [];
  const script = stepScript(step);
  for (const pattern of WRITE_COMMAND_PATTERNS) {
    if (pattern.test(script)) {
      reasons.push(`runs ${pattern}`);
    }
  }
  if (step.uses?.startsWith('actions/attest')) {
    reasons.push('uses actions/attest*');
  }
  if (step.uses?.startsWith('docker/build-push-action')) {
    const push = (step.with as { push?: unknown } | undefined)?.push;
    if (push === true || push === 'true') {
      reasons.push('docker/build-push-action with push: true');
    }
  }
  return reasons;
}

describe('release-cut rehearsal mode', () => {
  test('declares a rehearsal boolean input that defaults to false', () => {
    const workflow = loadWorkflow(workflowPath);
    const dispatch = workflow.on?.workflow_dispatch as
      | {
          inputs?: Record<
            string,
            { type?: string; default?: unknown; required?: boolean; description?: string }
          >;
        }
      | undefined;
    const input = dispatch?.inputs?.rehearsal;

    expect(input).toBeDefined();
    expect(input?.type).toBe('boolean');
    expect(input?.default).toBe(false);
    expect(input?.required).not.toBe(true);
    expect(input?.description).toMatch(/skips every write/i);
  });

  test('the gate matchers reject a condition with a top-level bypassing OR', () => {
    expect(
      WRITE_GATE.test("inputs.rehearsal != true && steps.tag.outputs.is_prerelease == 'true'"),
    ).toBe(true);
    expect(WRITE_GATE.test('inputs.rehearsal != true && true || true')).toBe(false);
    expect(WRITE_GATE.test('inputs.rehearsal != true || always()')).toBe(false);
    expect(WRITE_GATE.test("inputs.rehearsal != true && (a || b) && c == 'x||y'")).toBe(true);
    expect(
      IMAGE_READ_GATE.test(
        "(inputs.rehearsal != true || steps.tag.outputs.is_prerelease == 'false') && x",
      ),
    ).toBe(true);
    expect(
      IMAGE_READ_GATE.test(
        "(inputs.rehearsal != true || steps.tag.outputs.is_prerelease == 'false') && x || true",
      ),
    ).toBe(false);
  });

  test('finds the publication steps this guard is meant to cover', () => {
    const writers = releaseSteps()
      .filter((step) => writeReasons(step).length > 0)
      .map((step) => step.name);

    // If the detection patterns drift, the gate test below would pass
    // vacuously. These are the known writers it must always see.
    expect(writers).toEqual(
      expect.arrayContaining([
        'Build and push staging image',
        'Retry full build on total build failure',
        'Retry manifest publish on transient registry failure',
        'Sign container images',
        'Attest container build provenance',
        'Attest container SBOM',
        'Sign release artifact',
        'Attest release artifact provenance',
        'Prepare draft GitHub Release and upload signed assets',
        'Publish release image tags',
        'Push release tag',
        'Publish GitHub Release',
      ]),
    );
  });

  test('every step that writes anywhere is skipped when rehearsal is true', () => {
    const ungated = releaseSteps()
      .filter((step) => writeReasons(step).length > 0)
      .filter((step) => !WRITE_GATE.test((step.if ?? '').trim()))
      .map((step) => `${step.name}: ${writeReasons(step).join(', ')}`);

    expect(ungated).toEqual([]);
  });

  test('every rehearsal gate is one of the two audited shapes', () => {
    for (const step of releaseSteps()) {
      const condition = (step.if ?? '').trim();
      if (!REHEARSAL_GATE.test(condition)) continue;
      expect(
        WRITE_GATE.test(condition) || IMAGE_READ_GATE.test(condition),
        `step "${step.name}": ${condition}`,
      ).toBe(true);
    }
  });

  test('steps that need a published image do not run in a prerelease rehearsal', () => {
    // A prerelease rehearsal builds nothing, so there is no staging image to
    // resolve, verify or attest against. GA reads the candidate's registry
    // copies instead, which exist.
    const needsImage = [
      'Resolve image digest',
      'Verify image binaries match their platform',
      'Verify container image signatures',
      'Verify container build provenance attestation',
      'Generate container SBOM',
      'Verify container SBOM attestation',
    ];
    // Prerelease-only follow-ups to a write step, so they skip with it.
    const needsSkippedWrite = [
      'Verify release artifact signature',
      'Export release provenance asset',
      'Verify release artifact provenance attestation',
    ];
    const steps = releaseSteps();
    for (const name of needsImage) {
      const step = steps.find((candidate) => candidate.name === name);
      expect(step, `step "${name}" exists`).toBeDefined();
      expect((step?.if ?? '').trim(), `step "${name}"`).toSatisfy((c: string) =>
        IMAGE_READ_GATE.test(c),
      );
    }
    for (const name of needsSkippedWrite) {
      const step = steps.find((candidate) => candidate.name === name);
      expect(step, `step "${name}" exists`).toBeDefined();
      expect((step?.if ?? '').trim(), `step "${name}"`).toSatisfy((c: string) =>
        WRITE_GATE.test(c),
      );
    }
  });

  test('the GA read-only candidate checks stay enabled in rehearsal', () => {
    const steps = releaseSteps();
    for (const name of [
      'Assert dispatched from main',
      'Assert main is in sync with the active dev branch',
      'Resolve release source and validate GA candidate',
      'Assert tag version matches package versions',
      'Validate CHANGELOG entry for release tag',
      'Validate GA candidate digest in every registry',
      'Download candidate release artifact for promotion',
      'Verify downloaded candidate artifact checksum',
      'Verify candidate artifact provenance attestation',
      'Verify candidate artifact signature',
      'Verify candidate artifact is reproducible from source SHA',
      'Generate release notes from changelog',
    ]) {
      const step = steps.find((candidate) => candidate.name === name);
      expect(step, `step "${name}" exists`).toBeDefined();
      expect(step?.if ?? '', `step "${name}" must still run in rehearsal`).not.toMatch(
        REHEARSAL_GATE,
      );
    }
  });

  test('the already-public release check runs in rehearsal and fails on a public release', () => {
    const steps = releaseSteps();
    const check = steps.find((step) => step.name === 'Refuse an already-public release');
    const draft = steps.find(
      (step) => step.name === 'Prepare draft GitHub Release and upload signed assets',
    );
    expect(check).toBeDefined();
    expect(check?.if ?? '').not.toMatch(REHEARSAL_GATE);
    expect(writeReasons(check as WorkflowStep)).toEqual([]);
    expect(steps.indexOf(check as WorkflowStep)).toBeLessThan(steps.indexOf(draft as WorkflowStep));
    const script = stepScript(check as WorkflowStep);
    expect(script).toContain('gh release view');
    expect(script).toContain('is already public');
    expect(script).toContain('exit 1');
  });

  describe('already-public release check behavior', () => {
    const check = releaseSteps().find((step) => step.name === 'Refuse an already-public release');

    function runCheck(ghBody: string) {
      const workdir = mkdtempSync(join(tmpdir(), 'release-cut-public-check-'));
      try {
        const bin = join(workdir, 'bin');
        mkdirSync(bin);
        writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\n${ghBody}\n`, { mode: 0o755 });
        const scriptPath = join(workdir, 'check.sh');
        writeFileSync(scriptPath, check?.run ?? '');
        const result = spawnSync('bash', [scriptPath], {
          cwd: workdir,
          encoding: 'utf8',
          env: {
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            TMPDIR: workdir,
            RELEASE_TAG: 'v1.9.0',
          },
        });
        return { status: result.status, out: `${result.stdout}${result.stderr}` };
      } finally {
        rmSync(workdir, { recursive: true, force: true });
      }
    }

    test('passes when the release is genuinely not found', () => {
      const result = runCheck('echo "release not found" >&2; exit 1');
      expect(result.status).toBe(0);
    });

    test('fails on any other lookup error (auth, network, rate limit)', () => {
      for (const message of [
        'HTTP 401: Bad credentials',
        'dial tcp: i/o timeout',
        'HTTP 403: rate limit exceeded',
      ]) {
        const result = runCheck(`echo "${message}" >&2; exit 1`);
        expect(result.status, message).not.toBe(0);
        expect(result.out).toContain(message);
      }
    });

    test('accepts a draft and refuses a public release', () => {
      expect(runCheck('echo \'{"isDraft":true}\'').status).toBe(0);
      const pub = runCheck('echo \'{"isDraft":false}\'');
      expect(pub.status).toBe(1);
      expect(pub.out).toContain('is already public');
    });
  });

  describe('rehearsal summary', () => {
    const summary = releaseSteps().find((step) => step.name === 'Rehearsal summary');

    function runSummary(env: Record<string, string>) {
      const workdir = mkdtempSync(join(tmpdir(), 'release-cut-summary-'));
      try {
        const bin = join(workdir, 'bin');
        mkdirSync(bin);
        writeFileSync(join(bin, 'git'), '#!/usr/bin/env bash\necho deadbeef\n', { mode: 0o755 });
        const scriptPath = join(workdir, 'summary.sh');
        const outPath = join(workdir, 'summary.md');
        writeFileSync(scriptPath, summary?.run ?? '');
        writeFileSync(outPath, '');
        const result = spawnSync('bash', [scriptPath], {
          cwd: workdir,
          encoding: 'utf8',
          env: {
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            GITHUB_STEP_SUMMARY: outPath,
            RELEASE_TAG: 'v1.9.0',
            CANDIDATE_TAG: 'v1.9.0-rc.7',
            CANDIDATE_DIGEST: 'sha256:abc',
            SOURCE_SHA: 'cafe',
            IS_PRERELEASE: 'false',
            IS_MAINTENANCE_CUT: 'false',
            ...env,
          },
        });
        expect(result.status).toBe(0);
        return readFileSync(outPath, 'utf8');
      } finally {
        rmSync(workdir, { recursive: true, force: true });
      }
    }

    test('receives the maintenance flag through env', () => {
      expect(summary?.env?.IS_MAINTENANCE_CUT).toBe(
        '${{ steps.source_ref.outputs.is_maintenance_cut }}',
      );
    });

    test('lists provenance checks as run for a normal GA', () => {
      const out = runSummary({});
      expect(out).toContain('provenance and SBOM checks');
      expect(out).toContain('Validations skipped: none');
    });

    test('lists provenance checks as skipped for a maintenance GA', () => {
      const out = runSummary({ IS_MAINTENANCE_CUT: 'true' });
      expect(out).not.toContain('Validations skipped: none');
      expect(out).toMatch(/skipped for maintenance GA[^\n]*provenance/i);
      expect(out).not.toMatch(/ran for GA:[^\n]*provenance/i);
    });
  });

  test('inputs reach shell steps through env, never interpolated into run blocks', () => {
    for (const step of releaseSteps()) {
      expect(stepScript(step), `step "${step.name}"`).not.toContain('${{');
    }
  });

  describe('input validation step', () => {
    const step = releaseSteps().find((candidate) => candidate.id === 'source_ref');

    test('receives the rehearsal input through env', () => {
      expect(step?.env?.REHEARSAL).toBe('${{ inputs.rehearsal }}');
    });

    function runValidation(env: Record<string, string>) {
      const workdir = mkdtempSync(join(tmpdir(), 'release-cut-rehearsal-'));
      try {
        const scriptPath = join(workdir, 'validate.sh');
        const outputPath = join(workdir, 'github_output');
        writeFileSync(scriptPath, step?.run ?? '');
        writeFileSync(outputPath, '');
        const result = spawnSync('bash', [scriptPath], {
          cwd: workdir,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH ?? '',
            GITHUB_OUTPUT: outputPath,
            GITHUB_REPOSITORY: 'CodesWhat/drydock',
            RELEASE_TAG: 'v1.9.0',
            SOURCE_REF: '',
            CANDIDATE_TAG: 'v1.9.0-rc.7',
            CANDIDATE_DIGEST: `sha256:${'0'.repeat(64)}`,
            SOAK_OVERRIDE_REASON: '',
            REHEARSAL: 'false',
            ...env,
          },
        });
        return {
          status: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
          output: readFileSync(outputPath, 'utf8'),
        };
      } finally {
        rmSync(workdir, { recursive: true, force: true });
      }
    }

    test('rejects rehearsal combined with a soak_override_reason', () => {
      const result = runValidation({
        REHEARSAL: 'true',
        SOAK_OVERRIDE_REASON: 'urgent security fix, skipping the soak',
      });

      expect(result.status).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain(
        'rehearsal keeps the full seven-day soak',
      );
    });

    test('rejects any non-empty soak_override_reason, even a lone space', () => {
      const result = runValidation({ REHEARSAL: 'true', SOAK_OVERRIDE_REASON: ' ' });

      expect(result.status).toBe(1);
    });

    test('allows rehearsal with an empty soak_override_reason', () => {
      const result = runValidation({ REHEARSAL: 'true' });

      expect(result.status).toBe(0);
      expect(result.output).toContain('is_maintenance_cut=false');
    });

    test('leaves a real cut with a soak_override_reason to the existing soak checks', () => {
      const result = runValidation({
        REHEARSAL: 'false',
        SOAK_OVERRIDE_REASON: 'urgent security fix, skipping the soak',
      });

      expect(result.status).toBe(0);
    });
  });

  describe('rehearsal summary step', () => {
    const steps = releaseSteps();
    const summary = steps[steps.length - 1];

    test('is the final step and runs only in rehearsal', () => {
      expect(summary.name).toBe('Rehearsal summary');
      expect(summary.if).toMatch(/inputs\.rehearsal\s*==\s*true/);
    });

    test('reports the tags, digest, head SHA and that nothing was written', () => {
      const script = summary.run ?? '';
      expect(script).toContain('GITHUB_STEP_SUMMARY');
      expect(script).toMatch(/release_tag/i);
      expect(script).toMatch(/candidate_tag/i);
      expect(script).toMatch(/candidate_digest/i);
      expect(script).toMatch(/head sha/i);
      expect(script).toContain('no writes performed');
    });

    test('lists skipped validations separately from the ones that ran', () => {
      const script = summary.run ?? '';
      expect(script).toContain('IS_PRERELEASE');
      expect(script).toMatch(/Validations that ran/);
      expect(script).toMatch(/Validations skipped/);
      for (const skipped of ['image binary', 'image signature', 'provenance', 'SBOM']) {
        expect(script).toContain(skipped);
      }
      expect(script).not.toContain('Every read-only validation passed');
    });

    test('the real-cut release summary does not run in rehearsal', () => {
      const releaseSummary = steps.find((step) => step.name === 'Release summary');
      expect((releaseSummary?.if ?? '').trim()).toSatisfy((c: string) => WRITE_GATE.test(c));
    });
  });

  test('release notes are previewed in the job summary during a rehearsal', () => {
    const steps = releaseSteps();
    const notes = steps.findIndex((step) => step.name === 'Generate release notes from changelog');
    const preview = steps.find((step) => step.name === 'Preview release notes in the job summary');

    expect(preview).toBeDefined();
    expect(preview?.if).toMatch(/inputs\.rehearsal\s*==\s*true/);
    expect(steps.indexOf(preview as WorkflowStep)).toBeGreaterThan(notes);
    expect(preview?.run).toContain('GITHUB_STEP_SUMMARY');
  });
});
