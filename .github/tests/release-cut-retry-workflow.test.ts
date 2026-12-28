import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadWorkflow, type WorkflowStep } from './workflow-test-utils';

const workflowPath = fileURLToPath(new URL('../workflows/release-cut.yml', import.meta.url));
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const changelogExtractorPath = fileURLToPath(
  new URL('../../scripts/extract-changelog-entry.mjs', import.meta.url),
);
const changelogPath = fileURLToPath(new URL('../../CHANGELOG.md', import.meta.url));
const gitignorePath = fileURLToPath(new URL('../../.gitignore', import.meta.url));
const retryAction = 'nick-fields/retry@ad984534de44a9489a53aefd81eb77f87c70dc60';
const metadataAction = 'docker/metadata-action@dc802804100637a589fabce1cb79ff13a1411302';
const transientRetryStepNames = [
  'Retry GHCR login',
  'Retry Docker Hub login',
  'Retry Quay.io login',
  'Retry manifest publish on transient registry failure',
  'Sign container images',
  'Verify container image signatures',
  'Generate container SBOM',
  'Generate hardened container SBOM',
  'Sign release artifact',
  'Prepare draft GitHub Release and upload signed assets',
  'Publish release image tags',
  'Publish GitHub Release',
];

function loadReleaseSteps(): WorkflowStep[] {
  const workflow = loadWorkflow(workflowPath);
  return workflow.jobs?.release?.steps ?? [];
}

function getStep(name: string): WorkflowStep | undefined {
  return loadReleaseSteps().find((step) => step.name === name);
}

function blockLines(value: string | undefined): string[] {
  return (value ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

test('release-cut uses multi-attempt retry action steps for transient release operations', () => {
  for (const stepName of transientRetryStepNames) {
    const step = getStep(stepName);
    const maxAttempts = Number(step?.with?.max_attempts);

    expect(step?.uses).toBe(retryAction);
    expect(Number.isInteger(maxAttempts)).toBe(true);
    expect(maxAttempts).toBeGreaterThanOrEqual(2);
  }
});

test('release-cut waits out registry referrers lag before failing signature verification', () => {
  const step = getStep('Verify container image signatures');
  const maxAttempts = Number(step?.with?.max_attempts);
  const waitSeconds = Number(step?.with?.retry_wait_seconds);
  const pollWindowSeconds = (maxAttempts - 1) * waitSeconds;

  expect(step?.uses).toBe(retryAction);
  // Docker Hub took about 5 minutes to list a fresh signature referrer.
  expect(waitSeconds).toBeGreaterThanOrEqual(60);
  expect(pollWindowSeconds).toBeGreaterThanOrEqual(10 * 60);
  expect(pollWindowSeconds).toBeLessThanOrEqual(20 * 60);
});

test('release-cut has no hand-rolled fixed retry loops', () => {
  const handRolledRetrySteps = loadReleaseSteps()
    .filter((step) => step.run && /for (attempt|i) in 1 2 3/.test(step.run))
    .map((step) => step.name);

  expect(handRolledRetrySteps).toStrictEqual([]);
});

test('release-cut gates on Playwright for the exact release source SHA', () => {
  const workflow = loadWorkflow(workflowPath);
  const step = getStep('Wait for successful E2E Playwright on release source SHA');

  expect(workflow.env?.E2E_PLAYWRIGHT_WORKFLOW_FILE).toBe('e2e-playwright.yml');
  expect(step).toMatchObject({
    uses: './.github/actions/wait-for-successful-branch-ci',
    with: {
      'workflow-file': '${{ env.E2E_PLAYWRIGHT_WORKFLOW_FILE }}',
      'target-sha': '${{ steps.source.outputs.source_sha }}',
    },
  });
});

test('release-cut asserts package and lockfile versions for every workspace package', () => {
  const versionStep = getStep('Assert tag version matches package versions');
  const expectedVersionFiles = [
    'package.json',
    'package-lock.json',
    'app/package.json',
    'app/package-lock.json',
    'ui/package.json',
    'ui/package-lock.json',
    'e2e/package.json',
    'e2e/package-lock.json',
  ];

  for (const versionFile of expectedVersionFiles) {
    expect(versionStep?.run).toContain(versionFile);
  }
});

test('release-cut requires exact changelog entries for prerelease tags', () => {
  const validateStep = getStep('Validate CHANGELOG entry for release tag');
  const notesStep = getStep('Generate release notes from changelog');

  for (const step of [validateStep, notesStep]) {
    expect(step?.run).toContain('--version "${RELEASE_TAG}"');
    expect(step?.run).not.toContain('--version "Unreleased"');
    expect(step?.run).not.toMatch(/used_unreleased_fallback|Using \[Unreleased\]/);
  }

  expect(validateStep?.run).toContain('CHANGELOG entry for ${RELEASE_TAG} missing');
  expect(notesStep?.run).toContain('Release notes generation failed');
});

test('release-cut can extract the apparent next prerelease changelog entry', () => {
  const entry = execFileSync(
    process.execPath,
    [changelogExtractorPath, '--version', 'v1.5.0-rc.34', '--file', changelogPath],
    {
      cwd: repoRoot,
      encoding: 'utf8',
    },
  );

  expect(entry).toContain('## [1.5.0-rc.34]');
});

test('internal Codex review artifacts are ignored', () => {
  const gitignore = readFileSync(gitignorePath, 'utf8');

  expect(gitignore).toMatch(/^\.codex\/$/m);
});

test('release-cut delegates image tags and labels to docker metadata-action', () => {
  const metadataStep = getStep('Docker metadata');

  expect(metadataStep).toMatchObject({
    id: 'meta',
    uses: metadataAction,
  });
  expect(blockLines(metadataStep?.with?.images)).toStrictEqual([
    'ghcr.io/${{ steps.target.outputs.repo_lower }}',
    '${{ env.DOCKERHUB_REPO }}',
    '${{ env.QUAY_REPO }}',
  ]);
  expect(metadataStep?.with?.flavor?.trim()).toBe('latest=false');
  expect(blockLines(metadataStep?.with?.tags)).toStrictEqual([
    'type=semver,pattern={{version}},value=${{ steps.next.outputs.release_tag }}',
    'type=match,pattern=^v(\\d+\\.\\d+)\\.\\d+-rc\\.\\d+$,group=1,suffix=-rc,value=${{ steps.next.outputs.release_tag }}',
    "type=semver,pattern={{major}}.{{minor}},value=${{ steps.next.outputs.release_tag }},enable=${{ steps.tag.outputs.is_prerelease == 'false' }}",
    "type=semver,pattern={{major}},value=${{ steps.next.outputs.release_tag }},enable=${{ steps.tag.outputs.is_prerelease == 'false' }}",
    "type=raw,value=latest,enable=${{ steps.tag.outputs.is_prerelease == 'false' }}",
  ]);

  expect(getStep('Build and push staging image')?.with).toMatchObject({
    tags: '${{ steps.staging_meta.outputs.tags }}',
    labels: '${{ steps.meta.outputs.labels }}',
  });
  expect(getStep('Compute image tags')).toBeUndefined();

  const shellTagComputations = loadReleaseSteps()
    .filter((step) => step.run && /(^|\n)\s*(IMAGE_TAGS|image_tags|tags)=/.test(step.run))
    .map((step) => step.name);
  expect(shellTagComputations).toStrictEqual([]);
});

// DR-119: docker/metadata-action defaults org.opencontainers.image.revision
// to github.sha, which is the run's own checkout (main's head at cut time),
// not the release source SHA. For a maintenance cut those differ, so the
// shipped image labeled the wrong commit (v1.6.1-rc.9 carried main's head
// instead of the dev-branch commit it was actually built from). Both
// metadata-action invocations must override the label explicitly.
test('release-cut pins the revision label to the release source SHA, not github.sha', () => {
  const metadataStep = getStep('Docker metadata');
  const stagingMetadataStep = getStep('Docker staging metadata');

  for (const step of [metadataStep, stagingMetadataStep]) {
    expect(blockLines(step?.with?.labels)).toStrictEqual([
      'org.opencontainers.image.revision=${{ steps.source.outputs.source_sha }}',
    ]);
  }

  const releaseStepText = JSON.stringify(loadReleaseSteps());
  expect(releaseStepText).not.toContain('org.opencontainers.image.revision=${{ github.sha }}');
});

// REL-ANNOTATION-REVISION: metadata-action also computes a manifest-level
// annotation whose revision defaults to github.sha. The build steps never pass
// it today (v1.8.1-rc.1 shipped with only the correct label), but the computed
// output and DOCKER_METADATA_OUTPUT_ANNOTATIONS env still named main's head.
// Pin it to the source SHA too so nothing can pick up the wrong value later.
test('release-cut pins the revision annotation to the release source SHA', () => {
  for (const name of ['Docker metadata', 'Docker staging metadata']) {
    expect(blockLines(getStep(name)?.with?.annotations)).toStrictEqual([
      'org.opencontainers.image.revision=${{ steps.source.outputs.source_sha }}',
    ]);
  }

  for (const name of ['Build and push staging image', 'Retry full build on total build failure']) {
    const annotations = getStep(name)?.with?.annotations;
    if (annotations !== undefined) {
      expect(annotations).toBe('${{ steps.meta.outputs.annotations }}');
    }
  }
});

test('release-cut defines external registry repositories once at job scope', () => {
  const workflow = loadWorkflow(workflowPath);
  const releaseJob = workflow.jobs?.release;

  expect(releaseJob?.env).toMatchObject({
    DOCKERHUB_REPO: 'docker.io/codeswhat/drydock',
    QUAY_REPO: 'quay.io/codeswhat/drydock',
  });
  const releaseStepText = JSON.stringify(loadReleaseSteps());
  expect(releaseStepText).not.toContain('docker.io/codeswhat/drydock');
  expect(releaseStepText).not.toContain('quay.io/codeswhat/drydock');
  expect(blockLines(getStep('Docker metadata')?.with?.images)).toContain(
    '${{ env.DOCKERHUB_REPO }}',
  );
  expect(blockLines(getStep('Docker metadata')?.with?.images)).toContain('${{ env.QUAY_REPO }}');
  expect(getStep('Validate GA candidate digest in every registry')?.run).toContain(
    '${DOCKERHUB_REPO}:${CANDIDATE_TAG#v}',
  );
  expect(getStep('Validate GA candidate digest in every registry')?.run).toContain(
    '${QUAY_REPO}:${CANDIDATE_TAG#v}',
  );
  expect(getStep('Retry manifest publish on transient registry failure')?.with?.command).toContain(
    '${DOCKERHUB_REPO}@${BUILD_DIGEST}',
  );
  expect(getStep('Retry manifest publish on transient registry failure')?.with?.command).toContain(
    '${QUAY_REPO}@${BUILD_DIGEST}',
  );
  expect(getStep('Resolve image source references')?.run).toContain(
    '${DOCKERHUB_REPO}:${CANDIDATE_TAG#v}',
  );
  expect(getStep('Resolve image source references')?.run).toContain(
    '${QUAY_REPO}:${CANDIDATE_TAG#v}',
  );
});

test('release-cut requires an exact, seven-day-old RC candidate for GA promotion', () => {
  const workflow = loadWorkflow(workflowPath);
  const inputs = workflow.on?.workflow_dispatch?.inputs;
  const sourceStep = getStep('Resolve release source and validate GA candidate');

  expect(inputs).toMatchObject({
    candidate_tag: {
      required: false,
      type: 'string',
    },
    candidate_digest: {
      required: false,
      type: 'string',
    },
    soak_override_reason: {
      required: false,
      type: 'string',
      default: '',
    },
  });
  expect(sourceStep?.id).toBe('source');
  expect(sourceStep?.run).toContain('publishedAt');
  expect(sourceStep?.run).toContain('isPrerelease');
  expect(sourceStep?.run).toContain('604800');
  expect(sourceStep?.run).toContain('^{commit}');
  expect(sourceStep?.run).toContain('^sha256:[0-9a-f]{64}$');
  expect(sourceStep?.run).toContain('source_sha=');
  expect(sourceStep?.run).toContain('image_digest=');
  expect(sourceStep?.run).toContain('soak_override_used=');
});

test('release-cut never interpolates soak_override_reason directly into a run: script body', () => {
  const releaseSteps = loadReleaseSteps();
  const stepsReferencingReason = releaseSteps.filter((step) =>
    JSON.stringify(step).includes('soak_override_reason'),
  );

  expect(stepsReferencingReason.length).toBeGreaterThan(0);
  for (const step of stepsReferencingReason) {
    // The raw input must only ever appear on the right-hand side of an `env:`
    // mapping (e.g. `SOAK_OVERRIDE_REASON: ${{ inputs.soak_override_reason }}`),
    // never templated straight into `run:`, which is how a candidate_tag-style
    // template-injection finding would happen.
    expect(step.run ?? '').not.toContain('inputs.soak_override_reason');
  }
});

test('release-cut validates the promoted digest in every registry', () => {
  const validationStep = getStep('Validate GA candidate digest in every registry');

  expect(validationStep?.if).toContain("steps.tag.outputs.is_prerelease == 'false'");
  expect(validationStep?.run).toContain('ghcr.io/${GHCR_REPO}:${CANDIDATE_TAG#v}');
  expect(validationStep?.run).toContain('${DOCKERHUB_REPO}:${CANDIDATE_TAG#v}');
  expect(validationStep?.run).toContain('${QUAY_REPO}:${CANDIDATE_TAG#v}');
  expect(validationStep?.run).toContain('raw_manifest');
  expect(validationStep?.run).toContain('computed_digest');
  expect(validationStep?.run).toContain('CANDIDATE_DIGEST');
});

test('release-cut builds prereleases under staging tags and promotes final tags by digest', () => {
  const stagingMetadata = getStep('Docker staging metadata');
  const buildStep = getStep('Build and push staging image');
  const publishStep = getStep('Publish release image tags');

  expect(stagingMetadata).toMatchObject({
    id: 'staging_meta',
    uses: metadataAction,
  });
  expect(stagingMetadata?.with?.tags).toContain(
    'release-staging-${{ github.run_id }}-${{ github.run_attempt }}',
  );
  expect(buildStep?.if).toContain("steps.tag.outputs.is_prerelease == 'true'");
  expect(buildStep?.with?.tags).toBe('${{ steps.staging_meta.outputs.tags }}');
  expect(publishStep?.env).toMatchObject({
    DIGEST: '${{ steps.digest.outputs.value }}',
    TAGS: '${{ steps.meta.outputs.tags }}',
  });
  expect(publishStep?.with?.command).toContain('docker buildx imagetools create');
  expect(publishStep?.with?.command).toContain('${source_ref}');
  expect(publishStep?.with?.command).toContain('${DIGEST}');
});

test('release-cut prepares a draft before its recoverable public finalization sequence', () => {
  const steps = loadReleaseSteps();
  const indexOf = (name: string) => steps.findIndex((step) => step.name === name);
  const draftStep = getStep('Prepare draft GitHub Release and upload signed assets');
  const tagStep = getStep('Push release tag');
  const publishStep = getStep('Publish GitHub Release');

  expect(draftStep?.with?.command).toContain('--draft');
  expect(draftStep?.with?.command).toContain('--target "${SOURCE_SHA}"');
  expect(tagStep?.env).toMatchObject({
    SOURCE_SHA: '${{ steps.source.outputs.source_sha }}',
  });
  expect(tagStep?.run).toContain('"${SOURCE_SHA}"');
  expect(publishStep?.with?.command).toContain('gh release edit "${RELEASE_TAG}" --draft=false');

  expect(indexOf('Prepare draft GitHub Release and upload signed assets')).toBeLessThan(
    indexOf('Publish release image tags'),
  );
  expect(indexOf('Publish release image tags')).toBeLessThan(indexOf('Push release tag'));
  expect(indexOf('Push release tag')).toBeLessThan(indexOf('Publish GitHub Release'));
});

test('release-cut generates the container SBOM with a pinned Syft image', () => {
  const sbomStep = getStep('Generate container SBOM');

  expect(sbomStep?.env).toMatchObject({
    SYFT_IMAGE:
      'ghcr.io/anchore/syft@sha256:4cc92b64ca74ffca4c94d4c8fcc01f217731375300be14d0b6eeb2e82eaa110a',
  });
  expect(sbomStep?.with?.command).toContain('"${SYFT_IMAGE}"');
  expect(sbomStep?.with?.command).toContain('"registry:${image_ref}"');
  expect(sbomStep?.with?.command).toContain('--output "spdx-json=/out/');
  expect(sbomStep?.with?.command).not.toMatch(/trivy/i);
});

test('release-cut image signing retries as a fresh keyless cosign invocation per attempt', () => {
  const step = getStep('Sign container images');
  const command = step?.with?.command as string;

  expect(step?.run).toBeUndefined();
  expect(step?.if).toBe("inputs.rehearsal != true && steps.tag.outputs.is_prerelease == 'true'");
  expect(step?.['continue-on-error']).toBeUndefined();
  expect(Number(step?.with?.max_attempts)).toBeGreaterThanOrEqual(2);
  expect(command).toContain('"${HOME}/.cosign-image-signer/cosign" sign --yes "${images[@]}"');
  expect(command).not.toMatch(/--key|COSIGN_PRIVATE_KEY/);
  // Signing happens before the verify step, which accepts any matching signature.
  const names = loadReleaseSteps().map((s) => s.name);
  expect(names.indexOf('Sign container images')).toBeLessThan(
    names.indexOf('Verify container image signatures'),
  );
});
