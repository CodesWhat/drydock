import { fileURLToPath } from 'node:url';

import { loadWorkflow, type WorkflowStep } from './workflow-test-utils';

// HARD-1 / 14.6 slice S4: release-cut builds, signs and publishes the opt-in
// `hardened` image next to the default one. These tests pin the additive shape:
// the default image's steps stay as they were, the hardened steps mirror their
// conditions, and nothing hardened runs for a source tree without the target.

const workflowPath = fileURLToPath(new URL('../workflows/release-cut.yml', import.meta.url));

function releaseSteps(): WorkflowStep[] {
  return loadWorkflow(workflowPath).jobs?.release?.steps ?? [];
}

function getStep(name: string): WorkflowStep {
  const step = releaseSteps().find((candidate) => candidate.name === name);
  if (!step) {
    throw new Error(`release-cut has no step named "${name}"`);
  }
  return step;
}

function indexOf(name: string): number {
  return releaseSteps().findIndex((step) => step.name === name);
}

const ENABLED = "steps.hardened.outputs.enabled == 'true'";

describe('hardened image steps in release-cut', () => {
  test('detects the hardened target from the Dockerfile of the checked-out release source', () => {
    const detect = getStep('Detect hardened image target');

    expect(detect.id).toBe('hardened');
    expect(detect.run).toContain("grep -Eq '^FROM .* AS hardened$' Dockerfile");
    expect(detect.run).toContain('enabled=true');
    expect(detect.run).toContain('enabled=false');
    // The Dockerfile on disk is the source's only after this checkout.
    expect(indexOf('Detect hardened image target')).toBeGreaterThan(
      indexOf('Checkout exact release source'),
    );
  });

  test('every hardened step except the detector is skipped when the target is absent', () => {
    const hardenedSteps = releaseSteps().filter(
      (step) =>
        step.name !== 'Detect hardened image target' &&
        /hardened|dhi\.io/i.test(step.name ?? '') &&
        !/^Log out of dhi\.io$/.test(step.name ?? ''),
    );

    expect(hardenedSteps.length).toBeGreaterThanOrEqual(16);
    for (const step of hardenedSteps) {
      expect(step.if, step.name).toContain(ENABLED);
    }
    // The logout only follows a login that actually ran, which is already gated.
    expect(getStep('Log out of dhi.io').if).toBe(
      "always() && steps.dhi_login.outcome == 'success'",
    );
    expect(getStep('Log in to dhi.io for the hardened build').id).toBe('dhi_login');
  });

  test('the hardened block sits after the default image is signed, attested and verified', () => {
    const first = indexOf('Detect hardened image target');

    expect(first).toBeGreaterThan(indexOf('Verify container SBOM attestation'));
    expect(first).toBeGreaterThan(indexOf('Install cosign image signer'));
    expect(first).toBeLessThan(indexOf('Build release artifact'));
    expect(indexOf('Attest hardened container SBOM')).toBeLessThan(
      indexOf('Build release artifact'),
    );
  });
});

describe('hardened image tags', () => {
  const meta = () => String(getStep('Docker hardened metadata').with?.tags ?? '');

  test('tags every registry the default image goes to', () => {
    const images = String(getStep('Docker hardened metadata').with?.images ?? '');

    expect(images).toContain('ghcr.io/${{ steps.target.outputs.repo_lower }}');
    expect(images).toContain('${{ env.DOCKERHUB_REPO }}');
    expect(images).toContain('${{ env.QUAY_REPO }}');
    expect(String(getStep('Docker hardened metadata').with?.flavor)).toContain('latest=false');
  });

  test('versioned tags carry a -hardened suffix and match the default scheme', () => {
    const tags = meta();
    const defaultTags = String(getStep('Docker metadata').with?.tags ?? '');

    expect(tags).toContain(
      'type=semver,pattern={{version}},suffix=-hardened,value=${{ steps.next.outputs.release_tag }}',
    );
    expect(tags).toContain(
      'type=match,pattern=^v(\\d+\\.\\d+)\\.\\d+-rc\\.\\d+$,group=1,suffix=-rc-hardened,',
    );
    // Same lines as the default image, one for one, so the two schemes can't drift.
    expect(tags.split('\n').filter(Boolean)).toHaveLength(
      defaultTags.split('\n').filter(Boolean).length,
    );
    expect(defaultTags).toContain('type=raw,value=latest,');
    expect(tags).toContain('type=semver,pattern={{major}}.{{minor}},suffix=-hardened,');
    expect(tags).toContain('type=semver,pattern={{major}},suffix=-hardened,');
  });

  test('the moving hardened tag follows GA exactly like latest', () => {
    const tags = meta();
    const defaultTags = String(getStep('Docker metadata').with?.tags ?? '');

    expect(tags).toContain(
      "type=raw,value=hardened,enable=${{ steps.tag.outputs.is_prerelease == 'false' }}",
    );
    expect(defaultTags).toContain(
      "type=raw,value=latest,enable=${{ steps.tag.outputs.is_prerelease == 'false' }}",
    );
    // Prereleases never move major, minor or the floating tag.
    const moving = tags
      .split('\n')
      .filter((line) => line.includes('pattern={{major}}') || line.includes('value=hardened'));
    expect(moving).toHaveLength(3);
    for (const line of moving) {
      expect(line).toContain("is_prerelease == 'false'");
    }
  });

  test('prereleases build under a run-scoped staging tag with its own suffix', () => {
    const staging = getStep('Docker hardened staging metadata');

    expect(staging.if).toContain("steps.tag.outputs.is_prerelease == 'true'");
    expect(String(staging.with?.tags)).toContain(
      'type=raw,value=release-staging-${{ github.run_id }}-${{ github.run_attempt }}-hardened',
    );
  });

  test('the revision label names the release source, not the workflow checkout', () => {
    for (const name of ['Docker hardened metadata', 'Docker hardened staging metadata']) {
      expect(String(getStep(name).with?.labels)).toContain(
        'org.opencontainers.image.revision=${{ steps.source.outputs.source_sha }}',
      );
    }
  });
});

describe('hardened image build', () => {
  test('logs in to dhi.io with the DHI secrets just before the build, and out right after', () => {
    const login = getStep('Log in to dhi.io for the hardened build');
    const logout = getStep('Log out of dhi.io');

    expect(login.uses).toContain('docker/login-action@');
    expect(login.with).toMatchObject({
      registry: 'dhi.io',
      username: '${{ secrets.DHI_USERNAME }}',
      password: '${{ secrets.DHI_PASSWORD }}',
    });
    expect(login.if).toContain('inputs.rehearsal != true');
    expect(login.if).toContain("steps.tag.outputs.is_prerelease == 'true'");
    expect(indexOf('Log in to dhi.io for the hardened build')).toBeLessThan(
      indexOf('Build and push hardened staging image'),
    );
    expect(indexOf('Log out of dhi.io')).toBeGreaterThan(
      indexOf('Retry hardened build once on failure'),
    );
    expect(logout.run).toBe('docker logout dhi.io');
    // Logout runs even when the build failed.
    expect(logout.if).toMatch(/^always\(\)/);
  });

  test('dhi.io credentials appear only in the hardened login step', () => {
    const carriers = releaseSteps().filter((step) => JSON.stringify(step).includes('DHI_'));

    expect(carriers.map((step) => step.name)).toEqual(['Log in to dhi.io for the hardened build']);
  });

  test('builds the hardened target for both platforms into the staging tags', () => {
    for (const name of [
      'Build and push hardened staging image',
      'Retry hardened build once on failure',
    ]) {
      const step = getStep(name);

      expect(step.uses).toContain('docker/build-push-action@');
      expect(step.with).toMatchObject({
        context: '.',
        target: 'hardened',
        push: true,
        platforms: '${{ env.DOCKER_PLATFORMS }}',
        tags: '${{ steps.hardened_staging_meta.outputs.tags }}',
        labels: '${{ steps.hardened_meta.outputs.labels }}',
        'build-args': 'DD_VERSION=${{ steps.next.outputs.next_version }}',
        sbom: true,
        provenance: 'mode=min',
      });
      expect(step.if).toContain('inputs.rehearsal != true');
      expect(step.if).toContain("steps.tag.outputs.is_prerelease == 'true'");
    }
    expect(getStep('Build and push hardened staging image')['continue-on-error']).toBe(true);
    expect(getStep('Retry hardened build once on failure').if).toContain(
      "steps.hardened_build.outcome == 'failure'",
    );
  });

  test('reads the default image cache but never writes to its scope', () => {
    for (const name of [
      'Build and push hardened staging image',
      'Retry hardened build once on failure',
    ]) {
      const step = getStep(name);

      expect(step.with?.['cache-from']).toBe('type=gha,scope=drydock');
      expect(String(step.with?.['cache-to'])).toContain('scope=drydock-hardened');
      expect(String(step.with?.['cache-to'])).not.toMatch(/scope=drydock[,\s]/);
    }
  });

  test('GA promotes the candidate hardened digest and never rebuilds', () => {
    const candidate = getStep('Resolve hardened GA candidate digest');

    expect(candidate.if).toContain("steps.tag.outputs.is_prerelease == 'false'");
    expect(candidate.run).toContain('${CANDIDATE_TAG#v}-hardened');
    expect(candidate.run).toContain('"ghcr.io/${GHCR_REPO}" "${DOCKERHUB_REPO}" "${QUAY_REPO}"');
    expect(candidate.run).toContain('docker buildx imagetools inspect --raw');
    expect(candidate.run).toContain('another registry holds');
    for (const name of [
      'Build and push hardened staging image',
      'Retry hardened build once on failure',
    ]) {
      expect(getStep(name).if).toContain("steps.tag.outputs.is_prerelease == 'true'");
    }
  });

  test('the resolved digest must be a sha256 and comes from the candidate, retry or build, in that order', () => {
    const digest = getStep('Resolve hardened image digest');

    expect(digest.env).toMatchObject({
      CANDIDATE_DIGEST: '${{ steps.hardened_candidate.outputs.value }}',
      BUILD_RETRY_DIGEST: '${{ steps.hardened_build_retry.outputs.digest }}',
      BUILD_DIGEST: '${{ steps.hardened_build.outputs.digest }}',
    });
    expect(digest.run).toContain('${CANDIDATE_DIGEST:-${BUILD_RETRY_DIGEST:-${BUILD_DIGEST:-}}}');
    expect(digest.run).toContain('^sha256:[0-9a-f]{64}$');
  });

  test('GA source references are the candidate -hardened tags in all three registries', () => {
    const refs = getStep('Resolve hardened image source references');

    expect(refs.env).toMatchObject({
      STAGING_TAGS: '${{ steps.hardened_staging_meta.outputs.tags }}',
    });
    expect(refs.run).toContain('"ghcr.io/${GHCR_REPO}:${CANDIDATE_TAG#v}-hardened"');
    expect(refs.run).toContain('"${DOCKERHUB_REPO}:${CANDIDATE_TAG#v}-hardened"');
    expect(refs.run).toContain('"${QUAY_REPO}:${CANDIDATE_TAG#v}-hardened"');
  });
});

describe('hardened image checks, signing and attestation mirror the default image', () => {
  const pairs: Array<[string, string]> = [
    [
      'Verify image binaries match their platform',
      'Verify hardened image binaries match their platform',
    ],
    ['Sign container images', 'Sign hardened container images'],
    ['Verify container image signatures', 'Verify hardened container image signatures'],
    ['Attest container build provenance', 'Attest hardened container build provenance'],
    [
      'Verify container build provenance attestation',
      'Verify hardened container build provenance attestation',
    ],
    ['Generate container SBOM', 'Generate hardened container SBOM'],
    ['Attest container SBOM', 'Attest hardened container SBOM'],
    ['Verify container SBOM attestation', 'Verify hardened container SBOM attestation'],
  ];

  test.each(pairs)('%s has the same conditions as %s', (defaultName, hardenedName) => {
    // Rehearsal, prerelease/GA and maintenance-cut (Defect 3) gating is copied
    // exactly; the only addition is the hardened-target guard.
    // The hardened-target guard goes in right behind the leading rehearsal gate
    // (the audited shape in release-cut-rehearsal.test.ts), nowhere else.
    const defaultIf = String(getStep(defaultName).if);
    const withGuard = defaultIf.startsWith('(')
      ? defaultIf.replace(/^(\([^)]*\))/, `$1 && ${ENABLED}`)
      : defaultIf.replace('inputs.rehearsal != true', `inputs.rehearsal != true && ${ENABLED}`);
    expect(getStep(hardenedName).if).toBe(withGuard);
  });

  test('the architecture check reads the hardened paths for every platform', () => {
    const step = getStep('Verify hardened image binaries match their platform');

    expect(step.env).toMatchObject({
      DIGEST: '${{ steps.hardened_digest.outputs.value }}',
      TAGS: '${{ steps.hardened_image_refs.outputs.tags }}',
    });
    expect(step.run).toContain('scripts/check-image-arch.sh "${image_ref}" "${platform}" hardened');
    expect(step.run).toContain("${DOCKER_PLATFORMS//,/$'\\n'}");
  });

  test('signing and signature verification use the same identity and signer as the default', () => {
    const sign = getStep('Sign hardened container images');
    const verify = getStep('Verify hardened container image signatures');
    const defaultSign = getStep('Sign container images');
    const defaultVerify = getStep('Verify container image signatures');

    expect(sign.with).toMatchObject({
      timeout_minutes: defaultSign.with?.timeout_minutes,
      max_attempts: defaultSign.with?.max_attempts,
    });
    expect(String(sign.with?.command)).toContain(
      '"${HOME}/.cosign-image-signer/cosign" sign --yes',
    );
    expect(String(verify.with?.command)).toContain(
      'identity_regex="^https://github.com/${GITHUB_REPOSITORY}/.github/workflows/release-cut.yml@refs/heads/main$"',
    );
    expect(String(verify.with?.command)).toContain(
      'issuer="https://token.actions.githubusercontent.com"',
    );
    expect(verify.with).toMatchObject({
      timeout_minutes: defaultVerify.with?.timeout_minutes,
      max_attempts: defaultVerify.with?.max_attempts,
      retry_wait_seconds: defaultVerify.with?.retry_wait_seconds,
    });
    expect(sign.env).toMatchObject({
      DIGEST: '${{ steps.hardened_digest.outputs.value }}',
      TAGS: '${{ steps.hardened_image_refs.outputs.tags }}',
    });
  });

  test('provenance and SBOM attest the hardened digest, not the default one', () => {
    const provenance = getStep('Attest hardened container build provenance');
    const sbom = getStep('Attest hardened container SBOM');

    expect(provenance.with).toMatchObject({
      'subject-name': 'ghcr.io/${{ steps.target.outputs.repo_lower }}',
      'subject-digest': '${{ steps.hardened_digest.outputs.value }}',
      'push-to-registry': true,
    });
    expect(sbom.with).toMatchObject({
      'subject-digest': '${{ steps.hardened_digest.outputs.value }}',
      'sbom-path': 'dist/drydock-${{ steps.next.outputs.release_tag }}.hardened.image.spdx.json',
      'push-to-registry': true,
    });
    for (const name of [
      'Verify hardened container build provenance attestation',
      'Verify hardened container SBOM attestation',
    ]) {
      expect(getStep(name).env).toMatchObject({
        DIGEST: '${{ steps.hardened_digest.outputs.value }}',
      });
      expect(getStep(name).run).toContain('--source-digest "${SOURCE_SHA}"');
    }
  });

  test('the hardened SBOM has its own file name so it cannot overwrite the default one', () => {
    const generate = getStep('Generate hardened container SBOM');

    expect(generate.with?.command).toContain(
      'sbom_path="dist/drydock-${RELEASE_TAG}.hardened.image.spdx.json"',
    );
    expect(getStep('Generate container SBOM').with?.command).toContain(
      'sbom_path="dist/drydock-${RELEASE_TAG}.image.spdx.json"',
    );
  });
});

describe('hardened image publication', () => {
  test('hardened public tags are created after the default ones and before the git tag', () => {
    const defaultPublish = indexOf('Publish release image tags');
    const hardenedPublish = indexOf('Publish hardened release image tags');

    expect(hardenedPublish).toBeGreaterThan(defaultPublish);
    expect(hardenedPublish).toBeLessThan(indexOf('Push release tag'));
  });

  test('publishes the verified digest to every public tag and re-reads each result', () => {
    const publish = getStep('Publish hardened release image tags');
    const defaultPublish = getStep('Publish release image tags');

    expect(publish.if).toBe(`inputs.rehearsal != true && ${ENABLED}`);
    expect(publish.env).toEqual({
      DIGEST: '${{ steps.hardened_digest.outputs.value }}',
      SOURCE_REFS: '${{ steps.hardened_image_refs.outputs.tags }}',
      TAGS: '${{ steps.hardened_meta.outputs.tags }}',
    });
    const command = String(publish.with?.command);
    expect(command).toContain('docker buildx imagetools create --tag "${tag}" "${source_ref}"');
    expect(command).toContain('expected ${DIGEST}');
    expect(command).toContain('does not expose exact hardened source digest');
    expect(publish.with).toMatchObject({
      timeout_minutes: defaultPublish.with?.timeout_minutes,
      max_attempts: defaultPublish.with?.max_attempts,
    });
  });

  test('uploads the hardened SBOM with the release assets only when it exists', () => {
    const upload = getStep('Prepare draft GitHub Release and upload signed assets');
    const command = String(upload.with?.command);

    expect(command).toContain('if [ -f "dist/drydock-${RELEASE_TAG}.hardened.image.spdx.json" ]');
    expect(command).toContain('assets+=("dist/drydock-${RELEASE_TAG}.hardened.image.spdx.json")');
  });

  test('the release summary reports the hardened digest only when there is one', () => {
    const summary = getStep('Release summary');

    expect(summary.env).toMatchObject({
      HARDENED_DIGEST: '${{ steps.hardened_digest.outputs.value }}',
    });
    expect(summary.run).toContain('if [ -n "${HARDENED_DIGEST}" ]');
    expect(summary.run).toContain('Hardened image digest');
  });
});

describe('the default image is untouched', () => {
  test('the default build, retry and metadata steps never mention the hardened target', () => {
    for (const name of [
      'Docker metadata',
      'Docker staging metadata',
      'Build and push staging image',
      'Retry full build on total build failure',
      'Resolve image digest',
      'Resolve image source references',
      'Publish release image tags',
    ]) {
      expect(JSON.stringify(getStep(name)), name).not.toMatch(/hardened|dhi\.io|DHI_/);
    }
    expect(getStep('Build and push staging image').with?.target).toBeUndefined();
  });

  test('the default tag list and digest sources are exactly what they were', () => {
    expect(String(getStep('Docker metadata').with?.tags).split('\n').filter(Boolean)).toEqual([
      'type=semver,pattern={{version}},value=${{ steps.next.outputs.release_tag }}',
      'type=match,pattern=^v(\\d+\\.\\d+)\\.\\d+-rc\\.\\d+$,group=1,suffix=-rc,value=${{ steps.next.outputs.release_tag }}',
      "type=semver,pattern={{major}}.{{minor}},value=${{ steps.next.outputs.release_tag }},enable=${{ steps.tag.outputs.is_prerelease == 'false' }}",
      "type=semver,pattern={{major}},value=${{ steps.next.outputs.release_tag }},enable=${{ steps.tag.outputs.is_prerelease == 'false' }}",
      "type=raw,value=latest,enable=${{ steps.tag.outputs.is_prerelease == 'false' }}",
    ]);
    expect(getStep('Resolve image digest').env).toEqual({
      CANDIDATE_DIGEST: '${{ steps.source.outputs.image_digest }}',
      RETRY_DIGEST: '${{ steps.manifest-retry.outputs.digest }}',
      BUILD_RETRY_DIGEST: '${{ steps.build-retry.outputs.digest }}',
      BUILD_DIGEST: '${{ steps.build.outputs.digest }}',
    });
    expect(getStep('Publish release image tags').env).toEqual({
      DIGEST: '${{ steps.digest.outputs.value }}',
      SOURCE_REFS: '${{ steps.image_refs.outputs.tags }}',
      TAGS: '${{ steps.meta.outputs.tags }}',
    });
  });

  test('the default architecture check still takes no flavor argument', () => {
    expect(getStep('Verify image binaries match their platform').run).toContain(
      'scripts/check-image-arch.sh "${image_ref}" "${platform}"\n',
    );
  });
});
