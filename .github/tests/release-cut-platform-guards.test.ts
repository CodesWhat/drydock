import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadWorkflow, type WorkflowStep } from './workflow-test-utils';

const workflowPath = fileURLToPath(new URL('../workflows/release-cut.yml', import.meta.url));
const baseIndexScriptPath = fileURLToPath(
  new URL('../../scripts/check-dockerfile-base-indexes.sh', import.meta.url),
);
const imageArchScriptPath = fileURLToPath(
  new URL('../../scripts/check-image-arch.sh', import.meta.url),
);

function loadReleaseSteps(): WorkflowStep[] {
  return loadWorkflow(workflowPath).jobs?.release?.steps ?? [];
}

function getStep(name: string): WorkflowStep | undefined {
  return loadReleaseSteps().find((step) => step.name === name);
}

function indexOf(name: string): number {
  return loadReleaseSteps().findIndex((step) => step.name === name);
}

test('release-cut checks base image pins against the platforms it builds for', () => {
  const step = getStep('Verify base image pins are multi-arch indexes');

  expect(loadWorkflow(workflowPath).env?.DOCKER_PLATFORMS).toBe('linux/amd64,linux/arm64');
  // GA promotes an existing digest instead of building, so the Dockerfile it
  // would check is not the one the promoted image came from.
  expect(step?.if).toContain("steps.tag.outputs.is_prerelease == 'true'");
  expect(step?.run).toContain('scripts/check-dockerfile-base-indexes.sh Dockerfile');
  expect(step?.run).toContain('"${DOCKER_PLATFORMS}"');
});

test('release-cut checks base image pins before it builds anything', () => {
  const guardIndex = indexOf('Verify base image pins are multi-arch indexes');

  expect(guardIndex).toBeGreaterThan(-1);
  expect(guardIndex).toBeLessThan(indexOf('Build and push staging image'));
  expect(guardIndex).toBeLessThan(indexOf('Retry full build on total build failure'));
});

test('release-cut reads the shipped binaries of every platform it publishes', () => {
  const step = getStep('Verify image binaries match their platform');

  expect(step?.env).toMatchObject({
    DIGEST: '${{ steps.digest.outputs.value }}',
    TAGS: '${{ steps.image_refs.outputs.tags }}',
  });
  expect(step?.run).toContain('scripts/check-image-arch.sh "${image_ref}" "${platform}"');
  expect(step?.run).toContain("${DOCKER_PLATFORMS//,/$'\\n'}");
  expect(step?.run).toContain('"${tag}@${DIGEST}"');
  // #1021 shipped x86-64 arm64 images for seven release candidates. A GA
  // promotes an RC digest without rebuilding, so this guard has to run on the
  // promotion path too or the broken digest walks straight through.
  // Only a prerelease rehearsal skips it (nothing was built, so there is no
  // image to read); GA rehearsals and every real cut still run it.
  expect(step?.if).toBe("(inputs.rehearsal != true || steps.tag.outputs.is_prerelease == 'false')");
});

test('release-cut verifies platform binaries after the build and before it publishes anything', () => {
  const guardIndex = indexOf('Verify image binaries match their platform');

  expect(guardIndex).toBeGreaterThan(indexOf('Build and push staging image'));
  expect(guardIndex).toBeGreaterThan(indexOf('Retry full build on total build failure'));
  expect(guardIndex).toBeGreaterThan(
    indexOf('Retry manifest publish on transient registry failure'),
  );
  expect(guardIndex).toBeGreaterThan(indexOf('Resolve image digest'));
  expect(guardIndex).toBeGreaterThan(indexOf('Resolve image source references'));
  expect(guardIndex).toBeLessThan(indexOf('Sign container images'));
  expect(guardIndex).toBeLessThan(indexOf('Publish release image tags'));
  expect(guardIndex).toBeLessThan(indexOf('Push release tag'));
  expect(guardIndex).toBeLessThan(indexOf('Publish GitHub Release'));
});

test('both platform guards are committed executable', () => {
  for (const scriptPath of [baseIndexScriptPath, imageArchScriptPath]) {
    expect(statSync(scriptPath).mode & 0o111).toBeGreaterThan(0);
  }
});

test('release-cut signs images with cosign v3.1.4 and verifies with the patched default', () => {
  const signer = getStep('Install cosign image signer');
  const verifier = getStep('Install cosign');

  // The signer pin matches the installer default now. Docker Hub's referrers
  // index lags a fresh signature, which the verify step retries through, and
  // verify-blob must stay on a version past GHSA-fx35-mq7g-6g98 (> 3.1.2).
  expect(signer?.uses).toMatch(/^sigstore\/cosign-installer@[0-9a-f]{40}$/);
  expect(signer?.with?.['cosign-release']).toBe('v3.1.4');
  expect(signer?.with?.['install-dir']).toBe('$HOME/.cosign-image-signer');
  expect(verifier?.uses).toBe(signer?.uses);
  expect(verifier?.with?.['cosign-release']).toBeUndefined();
  // The default install must run second so its directory is first on PATH.
  expect(indexOf('Install cosign image signer')).toBeLessThan(indexOf('Install cosign'));
  expect(indexOf('Install cosign')).toBeLessThan(indexOf('Sign container images'));

  const signCommand = String(getStep('Sign container images')?.with?.command ?? '');
  expect(signCommand).toContain('"${HOME}/.cosign-image-signer/cosign" sign --yes');
  expect(signCommand).not.toMatch(/^\s*cosign sign/mu);

  const verifyCommand = String(getStep('Verify container image signatures')?.with?.command ?? '');
  expect(verifyCommand).toMatch(/^\s*cosign verify \\$/mu);
  expect(verifyCommand).not.toContain('.cosign-image-signer');

  for (const name of [
    'Verify candidate artifact signature',
    'Sign release artifact',
    'Verify release artifact signature',
  ]) {
    const step = getStep(name);
    const run = String(step?.run ?? step?.with?.command ?? '');
    expect(run, name).toMatch(/^\s*cosign (?:sign|verify)-blob\b/mu);
    expect(run, name).not.toContain('.cosign-image-signer');
  }
});
