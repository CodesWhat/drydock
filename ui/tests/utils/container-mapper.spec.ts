vi.mock('@/services/image-icon', () => ({
  getEffectiveDisplayIcon: vi.fn((_display: string, image: string) => `icon-${image}`),
}));

import { computeSecurityDelta, mapApiContainer, mapApiContainers } from '@/utils/container-mapper';
import { daysToMs } from '@/utils/maturity-policy';

it('carries the watcher through so the volume browser can address its host', () => {
  expect(mapApiContainer(makeApiContainer({ watcher: 'local' })).watcher).toBe('local');
  expect(mapApiContainer(makeApiContainer({ watcher: '' })).watcher).toBeUndefined();
});

it('retains release maturity blockers when mapping API containers', () => {
  const c = mapApiContainer(
    makeApiContainer({
      updateAvailable: false,
      result: { tag: '2.0.2' },
      updateKind: { kind: 'tag', localValue: '1.25', remoteValue: '2.0.2', semverDiff: 'major' },
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 5, maturitySkipReleases: 2 },
      updateEligibility: {
        eligible: true,
        evaluatedAt: '2026-08-20T00:00:00.000Z',
        blockers: [
          {
            reason: 'maturity-releases-not-reached',
            severity: 'soft',
            actionable: true,
            message: 'Waiting for releases',
            details: { requiredReleases: 2, evidenceAvailable: false },
          },
        ],
      },
    }),
  );
  expect(c.updateEligibility?.blockers[0]?.reason).toBe('maturity-releases-not-reached');
  expect(c.updatePolicyState).toBe('maturity-blocked');
});

function makeApiContainer(overrides: Record<string, any> = {}) {
  return {
    id: 'c1',
    name: 'my-container',
    displayName: '',
    status: 'running',
    watcher: 'local',
    agent: null,
    image: {
      registry: { name: 'hub', url: 'https://registry-1.docker.io' },
      name: 'nginx',
      tag: { value: '1.25' },
    },
    result: null,
    updateAvailable: false,
    updateKind: null,
    security: null,
    labels: null,
    displayIcon: '',
    ...overrides,
  };
}

describe('container-mapper', () => {
  it('preserves lossless label values separately from display labels', () => {
    const labels = { empty: '', disabled: false, zero: 0, expression: 'a=b', absent: null };
    const mapped = mapApiContainer(makeApiContainer({ labels }));
    expect(mapped.labels).toEqual(labels);
    expect(mapped.labels).not.toBe(labels);
    expect(mapApiContainer(makeApiContainer()).labels).toEqual({});
  });

  describe('deriveServer', () => {
    it('returns agent name when agent is set', () => {
      const c = mapApiContainer(makeApiContainer({ agent: 'remote-agent-1' }));
      expect(c.server).toBe('remote-agent-1');
    });

    it('returns Local when no agent', () => {
      const c = mapApiContainer(makeApiContainer({ agent: null }));
      expect(c.server).toBe('Local');
    });

    it('returns Local when watcher value is not a string', () => {
      const c = mapApiContainer(makeApiContainer({ watcher: { id: 'local' } }));
      expect(c.server).toBe('Local');
    });

    it('capitalizes non-local watcher names when agent is absent', () => {
      const c = mapApiContainer(makeApiContainer({ agent: null, watcher: 'remote-host' }));
      expect(c.server).toBe('Remote-host');
    });
  });

  describe('deriveRegistry', () => {
    it('detects dockerhub from registry name', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.registry).toBe('dockerhub');
    });

    it('detects dockerhub from url', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'custom', url: 'https://docker.io/v2' },
            name: 'img',
            tag: { value: 'latest' },
          },
        }),
      );
      expect(c.registry).toBe('dockerhub');
    });

    it('detects dockerhub from known docker registry hosts', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'custom', url: 'https://registry-1.docker.io/v2' },
            name: 'img',
            tag: { value: 'latest' },
          },
        }),
      );
      expect(c.registry).toBe('dockerhub');
    });

    it('does not treat docker.io substrings in non-matching hosts as dockerhub', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'custom', url: 'https://docker.io.evil.example/v2' },
            name: 'img',
            tag: { value: 'latest' },
          },
        }),
      );
      expect(c.registry).toBe('custom');
    });

    it('detects ghcr from registry name', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: { registry: { name: 'ghcr', url: '' }, name: 'img', tag: { value: 'latest' } },
        }),
      );
      expect(c.registry).toBe('ghcr');
    });

    it('detects ghcr from url', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'other', url: 'https://ghcr.io/v2' },
            name: 'img',
            tag: { value: 'latest' },
          },
        }),
      );
      expect(c.registry).toBe('ghcr');
    });

    it('detects ghcr from scheme-less registry urls', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'other', url: 'ghcr.io/v2' },
            name: 'img',
            tag: { value: 'latest' },
          },
        }),
      );
      expect(c.registry).toBe('ghcr');
    });

    it('does not treat ghcr subdomains as ghcr', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'custom', url: 'https://packages.ghcr.io/v2' },
            name: 'img',
            tag: { value: 'latest' },
          },
        }),
      );
      expect(c.registry).toBe('custom');
    });

    it('does not treat ghcr.io substrings in non-matching hosts as ghcr', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'custom', url: 'https://ghcr.io.evil.example/v2' },
            name: 'img',
            tag: { value: 'latest' },
          },
        }),
      );
      expect(c.registry).toBe('custom');
    });

    it('returns custom for unknown registries', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'acr', url: 'https://myacr.azurecr.io' },
            name: 'img',
            tag: { value: 'latest' },
          },
        }),
      ) as any;
      expect(c.registry).toBe('custom');
      expect(c.registryName).toBe('acr');
      expect(c.registryUrl).toBe('https://myacr.azurecr.io');
    });

    it('returns custom when registry url is not a string', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'custom', url: { href: 'https://example.com' } },
            name: 'img',
            tag: { value: 'latest' },
          },
        }),
      );
      expect(c.registry).toBe('custom');
      expect(c.registryUrl).toBeUndefined();
    });

    it('returns custom when registry url cannot be parsed', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'custom', url: 'https://[::1' },
            name: 'img',
            tag: { value: 'latest' },
          },
        }),
      );
      expect(c.registry).toBe('custom');
      expect(c.registryName).toBe('custom');
      expect(c.registryUrl).toBe('https://[::1');
    });
  });

  describe('deriveBouncer', () => {
    it('returns safe when no security data', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.bouncer).toBe('safe');
      expect(c.securityScanState).toBe('not-scanned');
    });

    it('reports scanning while the server flags a scan in progress', () => {
      const c = mapApiContainer(makeApiContainer({ securityScanState: 'scanning' }));
      expect(c.securityScanState).toBe('scanning');
    });

    it('keeps the persisted verdict while scanning and ignores unknown flag values', () => {
      const scanning = mapApiContainer(
        makeApiContainer({
          securityScanState: 'scanning',
          security: { scan: { status: 'blocked', summary: null } },
        }),
      );
      expect(scanning.securityScanState).toBe('scanning');
      expect(scanning.bouncer).toBe('blocked');

      const ignored = mapApiContainer(makeApiContainer({ securityScanState: 'bogus' }));
      expect(ignored.securityScanState).toBe('not-scanned');
    });

    it('returns blocked when scan status is blocked', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: { scan: { status: 'blocked', summary: null } },
        }),
      );
      expect(c.bouncer).toBe('blocked');
      expect(c.securityScanState).toBe('scanned');
    });

    it('returns unsafe when critical vulns exist', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: { scan: { status: 'done', summary: { critical: 2, high: 0 } } },
        }),
      );
      expect(c.bouncer).toBe('unsafe');
    });

    it('returns unsafe when high vulns exist', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: { scan: { status: 'done', summary: { critical: 0, high: 5 } } },
        }),
      );
      expect(c.bouncer).toBe('unsafe');
    });

    it('returns safe when only low/medium vulns', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: { scan: { status: 'done', summary: { critical: 0, high: 0, medium: 3 } } },
        }),
      );
      expect(c.bouncer).toBe('safe');
    });

    it('maps the full security severity summary when present', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: {
            scan: {
              status: 'done',
              summary: { unknown: 1, low: 2, medium: 3, high: 4, critical: 5 },
            },
          },
        }),
      );
      expect(c.securitySummary).toEqual({
        unknown: 1,
        low: 2,
        medium: 3,
        high: 4,
        critical: 5,
      });
    });
  });

  describe('deriveUpdateKind', () => {
    it('returns null when no update available', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.updateKind).toBeNull();
    });

    it('returns digest for digest updates', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'digest' },
        }),
      );
      expect(c.updateKind).toBe('digest');
    });

    it('returns major for semver major diff', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'major' },
        }),
      );
      expect(c.updateKind).toBe('major');
    });

    it('returns minor for semver minor diff', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
        }),
      );
      expect(c.updateKind).toBe('minor');
    });

    it('returns patch for semver patch diff', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'patch' },
        }),
      );
      expect(c.updateKind).toBe('patch');
    });

    it('returns patch for prerelease diff', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'prerelease' },
        }),
      );
      expect(c.updateKind).toBe('patch');
    });

    it('returns patch for unknown tag kind', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag' },
        }),
      );
      expect(c.updateKind).toBe('patch');
    });

    it('returns null when updateAvailable but no updateKind', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: null,
        }),
      );
      expect(c.updateKind).toBeNull();
    });

    it('returns null for unknown update kinds', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'manual', semverDiff: 'build' },
        }),
      );
      expect(c.updateKind).toBeNull();
    });
  });

  describe('mapApiContainer', () => {
    it('maps basic fields', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.id).toBe('c1');
      expect(c.name).toBe('my-container');
      expect(c.image).toBe('nginx');
      expect(c.currentTag).toBe('1.25');
      expect(c.status).toBe('running');
    });

    it('keeps the Docker name beside a display name', () => {
      const c = mapApiContainer(makeApiContainer({ name: 'nginx', displayName: 'My Nginx' }));
      expect(c.dockerName).toBe('nginx');
    });

    it('uses displayName over name when set', () => {
      const c = mapApiContainer(makeApiContainer({ displayName: 'My Nginx' }));
      expect(c.name).toBe('My Nginx');
    });

    it('falls back to name when displayName is not a string', () => {
      const c = mapApiContainer(
        makeApiContainer({
          displayName: { text: 'My Nginx' },
        }),
      );
      expect(c.name).toBe('my-container');
    });

    it('defaults currentTag to latest when missing', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: { registry: { name: 'hub', url: '' }, name: 'nginx', tag: {} },
        }),
      );
      expect(c.currentTag).toBe('latest');
    });

    it('sets newTag from result when update available', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
          result: { tag: '1.26' },
        }),
      );
      expect(c.newTag).toBe('1.26');
    });

    it('maps release link from result.link', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
          result: { tag: '1.26', link: 'https://example.com/changelog' },
        }),
      );
      expect((c as any).releaseLink).toBe('https://example.com/changelog');
    });

    it('ignores non-http release links', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
          result: { tag: '1.26', link: 'ftp://example.com/changelog' },
        }),
      );
      expect((c as any).releaseLink).toBeUndefined();
    });

    it('sets newTag to null when no update', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.newTag).toBeNull();
    });

    it('maps agent and portLabel through unchanged (trimmed) when present', () => {
      const c = mapApiContainer(
        makeApiContainer({ agent: 'remote-agent-1', portLabel: '  80=Web UI,443/tcp=Admin  ' }),
      );
      expect(c.agent).toBe('remote-agent-1');
      expect(c.portLabel).toBe('80=Web UI,443/tcp=Admin');
    });

    it('leaves agent and portLabel undefined when absent from the payload', () => {
      const c = mapApiContainer(makeApiContainer({ agent: null }));
      expect(c.agent).toBeUndefined();
      expect(c.portLabel).toBeUndefined();
    });

    it('maps the doc, changelog and upstream links', () => {
      const c = mapApiContainer(
        makeApiContainer({
          links: {
            doc: ' https://docs.example.com ',
            changelog: 'https://example.com/changes',
            upstream: 'http://example.com/repo',
          },
        }),
      );
      expect(c.links).toEqual({
        doc: 'https://docs.example.com',
        changelog: 'https://example.com/changes',
        upstream: 'http://example.com/repo',
      });
    });

    it('drops link values that are not http(s) urls and leaves links undefined when none remain', () => {
      const mixed = mapApiContainer(
        makeApiContainer({
          links: {
            doc: 'javascript:alert(1)',
            changelog: 42,
            upstream: 'https://example.com/repo',
          },
        }),
      );
      expect(mixed.links).toEqual({ upstream: 'https://example.com/repo' });

      const none = mapApiContainer(
        makeApiContainer({ links: { doc: 'data:text/html,hi', changelog: '', upstream: null } }),
      );
      expect(none.links).toBeUndefined();
    });

    it('leaves links undefined when the payload has none or a non-object', () => {
      expect(mapApiContainer(makeApiContainer()).links).toBeUndefined();
      expect(mapApiContainer(makeApiContainer({ links: 'https://example.com' })).links).toBe(
        undefined,
      );
    });

    it('maps stopped status', () => {
      const c = mapApiContainer(makeApiContainer({ status: 'exited' }));
      expect(c.status).toBe('stopped');
    });

    it('calls getEffectiveDisplayIcon for icon', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.icon).toBe('icon-nginx');
    });

    it('maps registry error message from error.message', () => {
      const c = mapApiContainer(
        makeApiContainer({
          error: { message: 'Registry request failed' },
        }),
      );
      expect((c as any).registryError).toBe('Registry request failed');
    });

    it('carries updateKind.baseImage through as baseImageUpdate', () => {
      const flagged = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor', baseImage: true },
        }),
      );
      expect(flagged.baseImageUpdate).toBe(true);

      const off = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor', baseImage: false },
        }),
      );
      expect(off.baseImageUpdate).toBeUndefined();

      const absent = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
        }),
      );
      expect(absent.baseImageUpdate).toBeUndefined();
    });

    it('maps no-update reason from result.noUpdateReason', () => {
      const c = mapApiContainer(
        makeApiContainer({
          result: {
            tag: '1.2.3-ls132',
            noUpdateReason:
              'Strict tag-family policy filtered out 1 higher semver tag(s) outside the inferred family.',
          },
        }),
      );
      expect((c as any).noUpdateReason).toContain(
        'Strict tag-family policy filtered out 1 higher semver',
      );
    });

    it('marks suppressed snoozed updates for dashboard rendering', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: { kind: 'tag', semverDiff: 'minor', remoteValue: '1.26' },
          result: { tag: '1.26' },
          updatePolicy: {
            snoozeUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          },
        }),
      );

      expect((c as any).updatePolicyState).toBe('snoozed');
      expect((c as any).suppressedUpdateTag).toBe('1.26');
    });

    it('marks suppressed skipped digest updates for dashboard rendering', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'digest',
            semverDiff: 'unknown',
            remoteValue: 'sha256:newdigest',
          },
          result: { digest: 'sha256:newdigest' },
          updatePolicy: {
            skipDigests: ['sha256:newdigest'],
          },
        }),
      );

      expect((c as any).updatePolicyState).toBe('skipped');
      expect((c as any).suppressedUpdateTag).toBe('sha256:newdigest');
    });

    it('marks skipped tag updates when remote tag is in skipTags', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
            remoteValue: '1.26',
          },
          updatePolicy: {
            skipTags: ['1.26'],
          },
        }),
      );

      expect((c as any).updatePolicyState).toBe('skipped');
      expect((c as any).suppressedUpdateTag).toBe('1.26');
    });

    it('ignores non-object updatePolicy payloads', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
            remoteValue: '1.26',
          },
          updatePolicy: 'invalid-shape',
        }),
      );

      expect((c as any).updatePolicyState).toBeUndefined();
      expect((c as any).suppressedUpdateTag).toBeUndefined();
    });

    it('leaves update policy state undefined when snooze/skip do not match', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
            remoteValue: '1.26',
          },
          updatePolicy: {
            skipTags: ['1.25'],
            skipDigests: ['sha256:other'],
          },
        }),
      );

      expect((c as any).updatePolicyState).toBeUndefined();
      expect((c as any).suppressedUpdateTag).toBeUndefined();
    });

    it('does not mark snoozed updates when snoozeUntil is in the past', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
            remoteValue: '1.26',
          },
          updatePolicy: {
            snoozeUntil: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          },
        }),
      );

      expect((c as any).updatePolicyState).toBeUndefined();
      expect((c as any).suppressedUpdateTag).toBeUndefined();
    });

    it('marks updates as maturity-blocked when mature-only policy hides a fresh update', () => {
      const freshDate = new Date(Date.now() - daysToMs(2)).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
            remoteValue: '1.26',
          },
          result: { tag: '1.26' },
          updateDetectedAt: freshDate,
          updatePolicy: {
            maturityMode: 'mature',
          },
        }),
      );

      expect((c as any).updatePolicyState).toBe('maturity-blocked');
      expect((c as any).suppressedUpdateTag).toBe('1.26');
      expect(c.newTag).toBe('1.26');
      expect(c.updateKind).toBe('minor');
    });

    it('exposes a maturity-blocked digest candidate without marking other suppressed updates available', () => {
      const freshDate = new Date(Date.now() - daysToMs(2)).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'digest',
            semverDiff: 'unknown',
            localValue: 'sha256:old',
            remoteValue: 'sha256:new',
          },
          result: { tag: 'latest', digest: 'sha256:new' },
          updateDetectedAt: freshDate,
          updatePolicy: {
            maturityMode: 'mature',
          },
        }),
      );

      expect(c.updatePolicyState).toBe('maturity-blocked');
      expect(c.updateKind).toBe('digest');
      expect(c.newDigest).toBe('sha256:new');
    });

    it('marks maturity-blocked when updateDetectedAt is missing', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
            remoteValue: '1.26',
          },
          result: { tag: '1.26' },
          updatePolicy: {
            maturityMode: 'mature',
          },
        }),
      );

      expect((c as any).updatePolicyState).toBe('maturity-blocked');
      expect((c as any).suppressedUpdateTag).toBe('1.26');
    });

    it('does not mark maturity-blocked when mature-only policy threshold is met', () => {
      const oldDate = new Date(Date.now() - daysToMs(10)).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
            remoteValue: '1.26',
          },
          result: { tag: '1.26' },
          updateDetectedAt: oldDate,
          updatePolicy: {
            maturityMode: 'mature',
            maturityMinAgeDays: 7,
          },
        }),
      );

      expect((c as any).updatePolicyState).toBeUndefined();
      expect((c as any).suppressedUpdateTag).toBeUndefined();
    });

    it('falls back to default maturity min age when configured threshold is out of bounds', () => {
      const oldDate = new Date(Date.now() - daysToMs(10)).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
            remoteValue: '1.26',
          },
          result: { tag: '1.26' },
          updateDetectedAt: oldDate,
          updatePolicy: {
            maturityMode: 'mature',
            maturityMinAgeDays: 366,
          },
        }),
      );

      expect((c as any).updatePolicyState).toBeUndefined();
      expect((c as any).suppressedUpdateTag).toBeUndefined();
    });

    it('fallback isMaturityBlocked uses a trusted publishedAt to clear the gate despite a recent updateDetectedAt (#556)', () => {
      // No updateEligibility payload, so this exercises the local fallback. A
      // recent updateDetectedAt alone would still be gated at the 7-day minimum;
      // a trusted publishedAt from 10 days ago must be honored instead.
      const freshDate = new Date(Date.now() - daysToMs(2)).toISOString();
      const publishedAt = new Date(Date.now() - daysToMs(10)).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: { kind: 'tag', semverDiff: 'minor', remoteValue: '1.26' },
          result: { tag: '1.26', publishedAt, publishedAtTrusted: true },
          updateDetectedAt: freshDate,
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        }),
      );

      expect((c as any).updatePolicyState).toBeUndefined();
      expect((c as any).suppressedUpdateTag).toBeUndefined();
    });

    it('fallback isMaturityBlocked ignores an untrusted publishedAt and stays blocked on a recent updateDetectedAt (#556)', () => {
      const freshDate = new Date(Date.now() - daysToMs(2)).toISOString();
      const publishedAt = new Date(Date.now() - daysToMs(10)).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: { kind: 'tag', semverDiff: 'minor', remoteValue: '1.26' },
          // publishedAtTrusted omitted — must not be used to clear the gate.
          result: { tag: '1.26', publishedAt },
          updateDetectedAt: freshDate,
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        }),
      );

      expect((c as any).updatePolicyState).toBe('maturity-blocked');
    });

    it('fallback isMaturityBlocked falls back to firstSeenAt when updateDetectedAt is absent and clears the gate (#678)', () => {
      // No updateDetectedAt at all — only firstSeenAt, old enough to clear the
      // 7-day gate. Mirrors the app-side resolver's firstSeenAt fallback; the
      // UI must resolve the same clock or it drifts from the backend (#556/#678).
      const firstSeenAt = new Date(Date.now() - daysToMs(10)).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: { kind: 'tag', semverDiff: 'minor', remoteValue: '1.26' },
          result: { tag: '1.26' },
          firstSeenAt,
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        }),
      );

      expect((c as any).updatePolicyState).toBeUndefined();
      expect((c as any).suppressedUpdateTag).toBeUndefined();
    });

    it('fallback isMaturityBlocked stays blocked on a recent firstSeenAt when updateDetectedAt is absent (#678)', () => {
      const firstSeenAt = new Date(Date.now() - daysToMs(2)).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: { kind: 'tag', semverDiff: 'minor', remoteValue: '1.26' },
          result: { tag: '1.26' },
          firstSeenAt,
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        }),
      );

      expect((c as any).updatePolicyState).toBe('maturity-blocked');
    });

    it('prefers a backend maturity-not-reached verdict over a met legacy threshold (#display-honesty)', () => {
      // Legacy computation alone (old detection date, threshold met) would NOT mark this
      // maturity-blocked; a backend eligibility payload saying otherwise must win.
      const oldDate = new Date(Date.now() - daysToMs(10)).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
            remoteValue: '1.26',
          },
          result: { tag: '1.26' },
          updateDetectedAt: oldDate,
          updatePolicy: {
            maturityMode: 'mature',
            maturityMinAgeDays: 7,
          },
          updateEligibility: {
            eligible: false,
            evaluatedAt: '2026-07-20T00:00:00.000Z',
            blockers: [{ reason: 'maturity-not-reached', message: 'Not mature yet.' }],
          },
        }),
      );

      expect((c as any).updatePolicyState).toBe('maturity-blocked');
      expect((c as any).suppressedUpdateTag).toBe('1.26');
    });

    it('prefers a backend non-blocked verdict over a fresh legacy detection, ignoring malformed blocker entries (#display-honesty)', () => {
      // Legacy computation alone (fresh detection, no updateDetectedAt override) would
      // mark this maturity-blocked; the backend payload says otherwise and must win. The
      // blockers array also carries a falsy entry and a non-object entry to exercise every
      // guard in findBackendMaturityBlocked()'s .some() predicate.
      const freshDate = new Date(Date.now() - daysToMs(2)).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
            remoteValue: '1.26',
          },
          result: { tag: '1.26' },
          updateDetectedAt: freshDate,
          updatePolicy: {
            maturityMode: 'mature',
          },
          updateEligibility: {
            eligible: true,
            evaluatedAt: '2026-07-20T00:00:00.000Z',
            blockers: [null, 'not-an-object', { reason: 'skip-tag' }] as any,
          },
        }),
      );

      expect((c as any).updatePolicyState).toBeUndefined();
      expect((c as any).suppressedUpdateTag).toBeUndefined();
    });

    it('falls back to result.digest for suppressed digest updates when remote digest is missing', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'digest',
            semverDiff: 'unknown',
          },
          result: { digest: 'sha256:from-result' },
          updatePolicy: {
            snoozeUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          },
        }),
      );

      expect((c as any).updatePolicyState).toBe('snoozed');
      expect((c as any).suppressedUpdateTag).toBe('sha256:from-result');
    });

    it('returns undefined suppressed digest tag when no digest values are available', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'digest',
            semverDiff: 'unknown',
          },
          result: {},
          updatePolicy: {
            snoozeUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          },
        }),
      );

      expect((c as any).updatePolicyState).toBe('snoozed');
      expect((c as any).suppressedUpdateTag).toBeUndefined();
    });

    it('falls back to result.tag for suppressed tag updates when remote tag is missing', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
          },
          result: { tag: '1.27' },
          updatePolicy: {
            snoozeUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          },
        }),
      );

      expect((c as any).updatePolicyState).toBe('snoozed');
      expect((c as any).suppressedUpdateTag).toBe('1.27');
    });

    it('returns undefined suppressed tag when no tag values are available', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
          },
          result: {},
          updatePolicy: {
            snoozeUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          },
        }),
      );

      expect((c as any).updatePolicyState).toBe('snoozed');
      expect((c as any).suppressedUpdateTag).toBeUndefined();
    });

    it('maps updateDetectedAt from api payload when valid', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateDetectedAt: '2026-02-28T12:34:56.789Z',
        }),
      );
      expect(c.updateDetectedAt).toBe('2026-02-28T12:34:56.789Z');
    });

    it('ignores invalid updateDetectedAt values', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateDetectedAt: 'not-a-date',
        }),
      );
      expect(c.updateDetectedAt).toBeUndefined();
    });

    it('fallback isMaturityBlocked ignores an invalid firstSeenAt value, not resolving a clock from it (#678)', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: { kind: 'tag', semverDiff: 'minor', remoteValue: '1.26' },
          result: { tag: '1.26' },
          firstSeenAt: 'not-a-date',
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        }),
      );
      // No resolvable clock at all (no updateDetectedAt, malformed firstSeenAt) —
      // hasSuppressedUpdateCandidate + undefined start still means "gated".
      expect((c as any).updatePolicyState).toBe('maturity-blocked');
    });

    it('maps imageCreated from api image.created when valid', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: { name: 'nginx', tag: { value: '1.0' }, created: '2025-06-15T10:00:00.000Z' },
        }),
      );
      expect(c.imageCreated).toBe('2025-06-15T10:00:00.000Z');
    });

    it('ignores invalid imageCreated values', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: { name: 'nginx', tag: { value: '1.0' }, created: 'bad-date' },
        }),
      );
      expect(c.imageCreated).toBeUndefined();
    });

    it('sets imageCreated to undefined when not provided', () => {
      const c = mapApiContainer(makeApiContainer({}));
      expect(c.imageCreated).toBeUndefined();
    });

    it('sets updateMaturityTooltip for a recently detected update', () => {
      const recentDate = new Date(Date.now() - 2 * 86_400_000).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
          result: { tag: '2.0.0' },
          updateDetectedAt: recentDate,
        }),
      );
      expect(c.updateMaturityTooltip).toMatch(/^Detected 2 days? ago$/);
    });

    it('sets updateMaturityTooltip for an update detected a while ago', () => {
      const oldDate = new Date(Date.now() - 14 * 86_400_000).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
          result: { tag: '2.0.0' },
          updateDetectedAt: oldDate,
        }),
      );
      expect(c.updateMaturityTooltip).toMatch(/^Detected 14 days ago$/);
    });

    it('leaves updateMaturityTooltip undefined when no update available', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.updateMaturityTooltip).toBeUndefined();
    });

    it('updateMaturityTooltip duration comes from a trusted publishedAt when earlier than updateDetectedAt (#556)', () => {
      const recentDate = new Date(Date.now() - 2 * 86_400_000).toISOString();
      const publishedAt = new Date(Date.now() - 10 * 86_400_000).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
          result: { tag: '2.0.0', publishedAt, publishedAtTrusted: true },
          updateDetectedAt: recentDate,
        }),
      );
      expect(c.updateMaturityTooltip).toMatch(/^Detected 10 days? ago$/);
    });

    it('updateMaturityTooltip ignores an untrusted publishedAt even when earlier than updateDetectedAt (#556)', () => {
      const recentDate = new Date(Date.now() - 2 * 86_400_000).toISOString();
      const publishedAt = new Date(Date.now() - 10 * 86_400_000).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
          result: { tag: '2.0.0', publishedAt },
          updateDetectedAt: recentDate,
        }),
      );
      expect(c.updateMaturityTooltip).toMatch(/^Detected 2 days? ago$/);
    });

    it('updateMaturityTooltip duration falls back to firstSeenAt when updateDetectedAt is absent (#678)', () => {
      const firstSeenAt = new Date(Date.now() - 14 * 86_400_000).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
          result: { tag: '2.0.0' },
          firstSeenAt,
        }),
      );
      expect(c.updateMaturityTooltip).toMatch(/^Detected 14 days ago$/);
    });

    it('extracts labels from object', () => {
      const c = mapApiContainer(
        makeApiContainer({
          labels: { 'dd.watch': 'true', 'dd.tag.include': '^\\d' },
        }),
      );
      expect(c.details.labels).toEqual(['dd.watch=true', 'dd.tag.include=^\\d']);
    });

    it('maps tag filter regex config fields', () => {
      const c = mapApiContainer(
        makeApiContainer({
          includeTags: '^v\\d+\\.\\d+\\.\\d+$',
          excludeTags: '-beta$',
          transformTags: '^v(.*) => $1',
        }),
      );
      expect(c.includeTags).toBe('^v\\d+\\.\\d+\\.\\d+$');
      expect(c.excludeTags).toBe('-beta$');
      expect(c.transformTags).toBe('^v(.*) => $1');
    });

    it('maps trigger include/exclude config fields', () => {
      const c = mapApiContainer(
        makeApiContainer({
          triggerInclude: 'slack.default:major',
          triggerExclude: 'discord.default',
        }),
      ) as any;
      expect(c.triggerInclude).toBe('slack.default:major');
      expect(c.triggerExclude).toBe('discord.default');
    });

    it('maps tag and image metadata fields used by the containers view', () => {
      const c = mapApiContainer(
        makeApiContainer({
          tagFamily: 'loose',
          image: {
            registry: { name: 'hub', url: 'https://registry-1.docker.io' },
            name: 'nginx',
            variant: 'v8',
            tag: { value: '1.25', semver: true },
            digest: { watch: true, value: 'sha256:abc123', repo: 'sha256:abc123' },
          },
        }),
      ) as any;

      expect(c.tagFamily).toBe('loose');
      expect(c.imageVariant).toBe('v8');
      expect(c.imageDigestWatch).toBe(true);
      expect(c.imageTagSemver).toBe(true);
    });

    it('maps tagPrecision when present in API response', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'hub', url: 'https://registry-1.docker.io' },
            name: 'nginx',
            tag: { value: 'latest', tagPrecision: 'floating' },
          },
        }),
      );
      expect(c.tagPrecision).toBe('floating');
    });

    it('maps tagPinned when present in API response', () => {
      const c = mapApiContainer(
        makeApiContainer({
          tagPinned: true,
          image: {
            registry: { name: 'hub', url: 'https://registry-1.docker.io' },
            name: 'nginx',
            tag: { value: '16-alpine', tagPrecision: 'floating' },
          },
        }),
      );
      expect(c.tagPinned).toBe(true);
    });

    it('maps tagPinGated when present in API response', () => {
      const c = mapApiContainer(
        makeApiContainer({
          tagPinGated: true,
          image: {
            registry: { name: 'hub', url: 'https://registry-1.docker.io' },
            name: 'nginx',
            tag: { value: '1.2.3', tagPrecision: 'specific' },
          },
        }),
      );
      expect(c.tagPinGated).toBe(true);
    });

    it('leaves tagPinGated undefined when absent from the API response', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.tagPinGated).toBeUndefined();
    });

    it('leaves tagPinGated undefined when the API response value is not a boolean', () => {
      const c = mapApiContainer(
        makeApiContainer({
          tagPinGated: 'true' as unknown as boolean,
        }),
      );
      expect(c.tagPinGated).toBeUndefined();
    });

    it('maps the label-owned field sources and drops unknown fields and values', () => {
      const c = mapApiContainer(
        makeApiContainer({
          labelOwnedSources: {
            displayName: 'override',
            displayIcon: 'label',
            dependsOn: 'compose',
            dependsOnAction: 'default',
            notificationTriggerInclude: 'watcher',
            notificationTriggerExclude: 'unset',
            actionTriggerInclude: 'nonsense',
            actionTriggerExclude: 7,
            mystery: 'label',
          },
        }),
      );
      expect(c.labelOwnedSources).toEqual({
        displayName: 'override',
        displayIcon: 'label',
        dependsOn: 'compose',
        dependsOnAction: 'default',
        notificationTriggerInclude: 'watcher',
        notificationTriggerExclude: 'unset',
      });
    });

    it('leaves labelOwnedSources undefined when absent or not an object', () => {
      expect(mapApiContainer(makeApiContainer()).labelOwnedSources).toBeUndefined();
      expect(
        mapApiContainer(makeApiContainer({ labelOwnedSources: 'label' })).labelOwnedSources,
      ).toBeUndefined();
      expect(
        mapApiContainer(makeApiContainer({ labelOwnedSources: ['label'] })).labelOwnedSources,
      ).toBeUndefined();
      expect(
        mapApiContainer(makeApiContainer({ labelOwnedSources: null })).labelOwnedSources,
      ).toBeUndefined();
    });

    it('maps dependencyCount and dependentCount when present in API response', () => {
      const c = mapApiContainer(
        makeApiContainer({
          dependencyCount: 2,
          dependentCount: 3,
        }),
      );
      expect(c.dependencyCount).toBe(2);
      expect(c.dependentCount).toBe(3);
    });

    it('maps dependencyCount/dependentCount of zero (a legitimate value, not absence)', () => {
      const c = mapApiContainer(
        makeApiContainer({
          dependencyCount: 0,
          dependentCount: 0,
        }),
      );
      expect(c.dependencyCount).toBe(0);
      expect(c.dependentCount).toBe(0);
    });

    it('leaves dependencyCount/dependentCount undefined when absent from the API response', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.dependencyCount).toBeUndefined();
      expect(c.dependentCount).toBeUndefined();
    });

    it('leaves dependencyCount/dependentCount undefined when negative', () => {
      const c = mapApiContainer(
        makeApiContainer({
          dependencyCount: -1,
          dependentCount: -1,
        }),
      );
      expect(c.dependencyCount).toBeUndefined();
      expect(c.dependentCount).toBeUndefined();
    });

    it('leaves dependencyCount/dependentCount undefined when not an integer', () => {
      const c = mapApiContainer(
        makeApiContainer({
          dependencyCount: 1.5,
          dependentCount: 'two',
        }),
      );
      expect(c.dependencyCount).toBeUndefined();
      expect(c.dependentCount).toBeUndefined();
    });

    it('parses numeric-string dependencyCount/dependentCount', () => {
      const c = mapApiContainer(
        makeApiContainer({
          dependencyCount: '4',
          dependentCount: '0',
        }),
      );
      expect(c.dependencyCount).toBe(4);
      expect(c.dependentCount).toBe(0);
    });

    it('leaves dependencyCount undefined when the numeric string overflows a safe integer', () => {
      const c = mapApiContainer(
        makeApiContainer({
          dependencyCount: '99999999999999999999',
        }),
      );
      expect(c.dependencyCount).toBeUndefined();
    });

    it('maps tagPrecision as specific when set', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'hub', url: 'https://registry-1.docker.io' },
            name: 'nginx',
            tag: { value: '1.25.3', tagPrecision: 'specific' },
          },
        }),
      );
      expect(c.tagPrecision).toBe('specific');
    });

    it('leaves tagPrecision undefined when not present', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.tagPrecision).toBeUndefined();
    });

    it('handles labels with empty values', () => {
      const c = mapApiContainer(
        makeApiContainer({
          labels: { 'dd.watch': '' },
        }),
      );
      expect(c.details.labels).toEqual(['dd.watch']);
    });

    it('returns empty labels when labels is null', () => {
      const c = mapApiContainer(makeApiContainer({ labels: null }));
      expect(c.details.labels).toEqual([]);
    });

    it('renders label key alone when value is null or undefined', () => {
      const c = mapApiContainer(
        makeApiContainer({ labels: { 'flag-a': null, 'flag-b': undefined, normal: 'val' } }),
      );
      expect(c.details.labels).toEqual(['flag-a', 'flag-b', 'normal=val']);
    });

    it('maps runtime details from api payload', () => {
      const c = mapApiContainer(
        makeApiContainer({
          details: {
            ports: ['0.0.0.0:8080->80/tcp', '443/tcp'],
            volumes: ['config-vol:/config', '/host/data:/data:ro'],
            env: [
              { key: 'NODE_ENV', value: 'production' },
              { key: 'EMPTY', value: '' },
            ],
          },
        }),
      );
      expect(c.details.ports).toEqual(['0.0.0.0:8080->80/tcp', '443/tcp']);
      expect(c.details.volumes).toEqual(['config-vol:/config', '/host/data:/data:ro']);
      expect(c.details.env).toEqual([
        { key: 'NODE_ENV', value: 'production' },
        { key: 'EMPTY', value: '' },
      ]);
    });

    it('preserves sensitive flag on env entries when present', () => {
      const c = mapApiContainer(
        makeApiContainer({
          details: {
            ports: [],
            volumes: [],
            env: [
              { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
              { key: 'PATH', value: '/usr/local/bin', sensitive: false },
              { key: 'PLAIN', value: 'no-flag' },
            ],
          },
        }),
      );
      expect(c.details.env).toEqual([
        { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
        { key: 'PATH', value: '/usr/local/bin', sensitive: false },
        { key: 'PLAIN', value: 'no-flag' },
      ]);
    });

    it('normalizes non-string runtime detail values and filters invalid env keys', () => {
      const c = mapApiContainer(
        makeApiContainer({
          id: null,
          name: null,
          image: {
            registry: null,
            tag: { value: '1.25' },
          },
          details: {
            env: [
              { key: 'OBJECT', value: { nested: true } },
              { key: 'EMPTY', value: undefined },
              { key: 123, value: 'ignored' },
            ],
          },
        }),
      );

      expect(c.id).toBe('');
      expect(c.name).toBe('');
      expect(c.image).toBe('');
      expect(c.registry).toBe('custom');
      expect(c.details.env).toEqual([
        { key: 'OBJECT', value: '[object Object]' },
        { key: 'EMPTY', value: '' },
      ]);
    });

    it('maps startedAt when a valid ISO date string is present', () => {
      const c = mapApiContainer(
        makeApiContainer({
          details: {
            ports: [],
            volumes: [],
            env: [],
            startedAt: '2024-06-15T10:00:00.000Z',
          },
        }),
      );
      expect(c.details.startedAt).toBe('2024-06-15T10:00:00.000Z');
    });

    it('leaves startedAt undefined when missing from payload', () => {
      const c = mapApiContainer(
        makeApiContainer({
          details: { ports: [], volumes: [], env: [] },
        }),
      );
      expect(c.details.startedAt).toBeUndefined();
    });

    it('leaves startedAt undefined when value is not a valid date string', () => {
      const c = mapApiContainer(
        makeApiContainer({
          details: {
            ports: [],
            volumes: [],
            env: [],
            startedAt: 'not-a-date',
          },
        }),
      );
      expect(c.details.startedAt).toBeUndefined();
    });

    it('leaves startedAt undefined when value is not a string', () => {
      const c = mapApiContainer(
        makeApiContainer({
          details: {
            ports: [],
            volumes: [],
            env: [],
            startedAt: 12345,
          },
        }),
      );
      expect(c.details.startedAt).toBeUndefined();
    });
  });

  describe('mapApiContainers', () => {
    it('maps an array of containers', () => {
      const result = mapApiContainers([
        makeApiContainer({ id: 'a' }),
        makeApiContainer({ id: 'b' }),
      ]);
      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('a');
      expect(result[1].id).toBe('b');
    });

    it('returns empty array for empty input', () => {
      expect(mapApiContainers([])).toEqual([]);
    });
  });

  describe('updateMaturityTooltip t() threading', () => {
    it('uses t() for updateMaturityTooltip when t is provided to mapApiContainer', () => {
      const mockT = vi.fn((key: string, params?: Record<string, unknown>) =>
        params ? `t:${key}:${JSON.stringify(params)}` : `t:${key}`,
      );
      const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor' },
          result: { tag: '2.0.0' },
          updateDetectedAt: twoDaysAgo,
        }),
        mockT,
      );
      expect(mockT).toHaveBeenCalledWith('containerComponents.updateAge.availableDaysPlural', {
        count: 2,
      });
      // formatUpdateAge composes the day-count translation into the "Detected {duration}
      // ago" template — both calls go through the same mocked t().
      expect(c.updateMaturityTooltip).toBe(
        't:containerComponents.maturityBadge.new:{"duration":"t:containerComponents.updateAge.availableDaysPlural:{\\"count\\":2}"}',
      );
    });

    it('threads t() to every item via mapApiContainers', () => {
      const mockT = vi.fn((key: string) => `t:${key}`);
      const oneHourAgo = new Date(Date.now() - 3_600_000).toISOString();
      const mapped = mapApiContainers(
        [
          makeApiContainer({
            id: 'c2',
            updateAvailable: true,
            updateKind: { kind: 'tag', semverDiff: 'minor' },
            result: { tag: '2.0' },
            updateDetectedAt: oneHourAgo,
          }),
        ],
        mockT,
      );
      expect(mockT).toHaveBeenCalledWith('containerComponents.updateAge.availableHoursSingular');
      expect(mapped[0]?.updateMaturityTooltip).toBe('t:containerComponents.maturityBadge.new');
    });
  });

  describe('deriveUpdateBouncer', () => {
    it('returns undefined when no updateScan exists', () => {
      const c = mapApiContainer(makeApiContainer({ security: { scan: null, updateScan: null } }));
      expect(c.updateBouncer).toBeUndefined();
    });

    it('returns blocked when updateScan status is blocked', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: {
            scan: null,
            updateScan: {
              status: 'blocked',
              summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
            },
          },
        }),
      );
      expect(c.updateBouncer).toBe('blocked');
    });

    it('returns unsafe when updateScan has high vulnerabilities', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: {
            scan: null,
            updateScan: {
              status: 'passed',
              summary: { critical: 0, high: 3, medium: 0, low: 0, unknown: 0 },
            },
          },
        }),
      );
      expect(c.updateBouncer).toBe('unsafe');
    });

    it('returns safe when updateScan is clean', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: {
            scan: null,
            updateScan: {
              status: 'passed',
              summary: { critical: 0, high: 0, medium: 2, low: 1, unknown: 0 },
            },
          },
        }),
      );
      expect(c.updateBouncer).toBe('safe');
    });

    it('marks update scan state as not-scanned when update scan status is not-scanned', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: {
            scan: null,
            updateScan: {
              status: 'not-scanned',
              summary: null,
            },
          },
        }),
      );
      expect(c.updateSecurityScanState).toBe('not-scanned');
    });
  });

  describe('failed security scans', () => {
    const zero = { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 };
    const failed = { status: 'error', summary: zero, error: 'database download failed' };

    it('reads a failed scan as not scanned, with no summary', () => {
      const c = mapApiContainer(makeApiContainer({ security: { scan: failed } }));

      expect(c.securityScanState).toBe('not-scanned');
      expect(c.securitySummary).toBeUndefined();
      expect(c.securityScanLastFailureAt).toBeUndefined();
    });

    it('keeps the scanning state, without the empty summary, during a rescan', () => {
      const c = mapApiContainer(
        makeApiContainer({ securityScanState: 'scanning', security: { scan: failed } }),
      );

      expect(c.securityScanState).toBe('scanning');
      expect(c.securitySummary).toBeUndefined();
    });

    it('reads a failed update scan as not scanned and computes no delta', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: { scan: { status: 'passed', summary: zero }, updateScan: failed },
        }),
      );

      expect(c.securityScanState).toBe('scanned');
      expect(c.updateSecurityScanState).toBe('not-scanned');
      expect(c.updateSecuritySummary).toBeUndefined();
      expect(c.securityDelta).toBeUndefined();
    });

    it('keeps the findings of a partly failed update scan but computes no delta', () => {
      const summary = { ...zero, critical: 1 };
      const c = mapApiContainer(
        makeApiContainer({
          security: {
            scan: { status: 'blocked', summary: { ...zero, critical: 3 } },
            updateScan: { status: 'blocked', summary, error: 'Grype: timeout' },
          },
        }),
      );

      expect(c.updateSecuritySummary).toEqual(summary);
      expect(c.securityDelta).toBeUndefined();
    });

    it('keeps a retained scan as scanned and carries when the later scan failed', () => {
      const summary = { ...zero, critical: 1 };
      const c = mapApiContainer(
        makeApiContainer({
          security: {
            scan: {
              status: 'blocked',
              summary,
              lastFailure: { failedAt: '2026-04-01T12:00:00.000Z', error: 'timeout' },
            },
          },
        }),
      );

      expect(c.securityScanState).toBe('scanned');
      expect(c.securitySummary).toEqual(summary);
      expect(c.securityScanLastFailureAt).toBe('2026-04-01T12:00:00.000Z');
    });
  });

  describe('computeSecurityDelta', () => {
    it('returns undefined when current summary is missing', () => {
      expect(
        computeSecurityDelta(undefined, { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 }),
      ).toBeUndefined();
    });

    it('returns undefined when update summary is missing', () => {
      expect(
        computeSecurityDelta({ unknown: 0, low: 0, medium: 0, high: 0, critical: 0 }, undefined),
      ).toBeUndefined();
    });

    it('computes correct delta when update fixes vulnerabilities', () => {
      const delta = computeSecurityDelta(
        { unknown: 0, low: 2, medium: 3, high: 1, critical: 1 },
        { unknown: 0, low: 1, medium: 1, high: 0, critical: 0 },
      );
      expect(delta).toEqual({
        fixed: 5,
        new: 0,
        unchanged: 0,
        fixedCritical: 1,
        fixedHigh: 1,
        newCritical: 0,
        newHigh: 0,
      });
    });

    it('computes correct delta when update introduces new vulnerabilities', () => {
      const delta = computeSecurityDelta(
        { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
        { unknown: 0, low: 0, medium: 1, high: 2, critical: 1 },
      );
      expect(delta).toEqual({
        fixed: 0,
        new: 4,
        unchanged: 0,
        fixedCritical: 0,
        fixedHigh: 0,
        newCritical: 1,
        newHigh: 2,
      });
    });

    it('computes mixed delta correctly', () => {
      const delta = computeSecurityDelta(
        { unknown: 0, low: 5, medium: 3, high: 2, critical: 1 },
        { unknown: 1, low: 3, medium: 4, high: 0, critical: 2 },
      );
      expect(delta).toEqual({
        fixed: 4,
        new: 3,
        unchanged: 0,
        fixedCritical: 0,
        fixedHigh: 2,
        newCritical: 1,
        newHigh: 0,
      });
    });
  });

  describe('mapApiContainer with update security fields', () => {
    it('populates update fields when updateScan is present', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: {
            scan: {
              status: 'passed',
              summary: { critical: 2, high: 1, medium: 0, low: 0, unknown: 0 },
            },
            updateScan: {
              status: 'passed',
              summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
            },
          },
        }),
      );
      expect(c.updateBouncer).toBe('safe');
      expect(c.updateSecurityScanState).toBe('scanned');
      expect(c.updateSecuritySummary).toEqual({
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
        unknown: 0,
      });
      expect(c.securityDelta).toEqual({
        fixed: 3,
        new: 0,
        unchanged: 0,
        fixedCritical: 2,
        fixedHigh: 1,
        newCritical: 0,
        newHigh: 0,
      });
    });

    it('does not populate delta when only current scan exists', () => {
      const c = mapApiContainer(
        makeApiContainer({
          security: {
            scan: {
              status: 'passed',
              summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
            },
          },
        }),
      );
      expect(c.updateBouncer).toBeUndefined();
      expect(c.updateSecurityScanState).toBeUndefined();
      expect(c.updateSecuritySummary).toBeUndefined();
      expect(c.securityDelta).toBeUndefined();
    });
  });

  describe('suggestedTag', () => {
    it('maps suggestedTag from result', () => {
      const c = mapApiContainer(
        makeApiContainer({
          result: { tag: '2.0', suggestedTag: 'v1.25.3' },
          updateAvailable: true,
        }),
      );
      expect(c.suggestedTag).toBe('v1.25.3');
    });

    it('returns undefined when suggestedTag is missing', () => {
      const c = mapApiContainer(
        makeApiContainer({ result: { tag: '2.0' }, updateAvailable: true }),
      );
      expect(c.suggestedTag).toBeUndefined();
    });

    it('returns undefined when suggestedTag is empty string', () => {
      const c = mapApiContainer(
        makeApiContainer({ result: { tag: '2.0', suggestedTag: '  ' }, updateAvailable: true }),
      );
      expect(c.suggestedTag).toBeUndefined();
    });
  });

  describe('updateCandidates', () => {
    it('maps the per-type candidates in patch, minor, major order', () => {
      const c = mapApiContainer(
        makeApiContainer({
          result: {
            tag: '3.0.0',
            updateCandidates: {
              major: { tag: '3.0.0', semverDiff: 'major' },
              patch: { tag: '1.2.9', semverDiff: 'patch' },
              minor: { tag: '1.5.0', semverDiff: 'minor' },
            },
          },
        }),
      );
      expect(c.updateCandidates).toEqual([
        { kind: 'patch', tag: '1.2.9' },
        { kind: 'minor', tag: '1.5.0' },
        { kind: 'major', tag: '3.0.0' },
      ]);
    });

    it('drops entries without a usable tag', () => {
      const c = mapApiContainer(
        makeApiContainer({
          result: {
            tag: '1.5.0',
            updateCandidates: { patch: { tag: '  ' }, minor: { tag: '1.5.0' }, major: null },
          },
        }),
      );
      expect(c.updateCandidates).toEqual([{ kind: 'minor', tag: '1.5.0' }]);
    });

    it('is undefined when missing, not an object, or empty', () => {
      expect(mapApiContainer(makeApiContainer({ result: { tag: '1' } })).updateCandidates).toBe(
        undefined,
      );
      expect(
        mapApiContainer(makeApiContainer({ result: { tag: '1', updateCandidates: 'nope' } }))
          .updateCandidates,
      ).toBeUndefined();
      expect(
        mapApiContainer(makeApiContainer({ result: { tag: '1', updateCandidates: {} } }))
          .updateCandidates,
      ).toBeUndefined();
    });
  });

  describe('updateInsight (#498)', () => {
    it('maps updateInsight from result when tag and kind are valid', () => {
      const c = mapApiContainer(
        makeApiContainer({
          result: { tag: '1.13.3', updateInsight: { tag: '1.46.1', kind: 'minor' } },
        }),
      );
      expect(c.updateInsight).toEqual({ tag: '1.46.1', kind: 'minor' });
    });

    it('returns undefined when result.updateInsight is missing', () => {
      const c = mapApiContainer(makeApiContainer({ result: { tag: '1.13.3' } }));
      expect(c.updateInsight).toBeUndefined();
    });

    it('returns undefined when result is null', () => {
      const c = mapApiContainer(makeApiContainer({ result: null }));
      expect(c.updateInsight).toBeUndefined();
    });

    it('returns undefined when updateInsight is not an object', () => {
      const c = mapApiContainer(
        makeApiContainer({ result: { tag: '1.13.3', updateInsight: 'nope' } }),
      );
      expect(c.updateInsight).toBeUndefined();
    });

    it('returns undefined when updateInsight.tag is missing or blank', () => {
      const c = mapApiContainer(
        makeApiContainer({
          result: { tag: '1.13.3', updateInsight: { tag: '   ', kind: 'minor' } },
        }),
      );
      expect(c.updateInsight).toBeUndefined();
    });

    it('returns undefined when updateInsight.kind is not one of major/minor/patch', () => {
      const c = mapApiContainer(
        makeApiContainer({
          result: { tag: '1.13.3', updateInsight: { tag: '1.46.1', kind: 'prerelease' } },
        }),
      );
      expect(c.updateInsight).toBeUndefined();
    });

    it('returns undefined when updateInsight.kind is missing (non-string)', () => {
      const c = mapApiContainer(
        makeApiContainer({
          result: { tag: '1.13.3', updateInsight: { tag: '1.46.1' } },
        }),
      );
      expect(c.updateInsight).toBeUndefined();
    });
  });

  describe('sourceRepo', () => {
    it('maps sourceRepo from API container', () => {
      const c = mapApiContainer(makeApiContainer({ sourceRepo: 'https://github.com/nginx/nginx' }));
      expect(c.sourceRepo).toBe('https://github.com/nginx/nginx');
    });

    it('returns undefined when sourceRepo is missing', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.sourceRepo).toBeUndefined();
    });
  });

  describe('releaseNotes', () => {
    it('maps complete releaseNotes from result', () => {
      const c = mapApiContainer(
        makeApiContainer({
          result: {
            tag: '2.0',
            releaseNotes: {
              title: 'Release 2.0',
              body: 'New features',
              url: 'https://github.com/org/repo/releases/tag/v2.0',
              publishedAt: '2026-01-15T00:00:00Z',
              provider: 'github',
            },
          },
          updateAvailable: true,
        }),
      );
      expect(c.releaseNotes).toEqual({
        title: 'Release 2.0',
        body: 'New features',
        url: 'https://github.com/org/repo/releases/tag/v2.0',
        publishedAt: '2026-01-15T00:00:00Z',
        provider: 'github',
      });
    });

    it.each([
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      'ftp://example.com/notes',
      '//example.com/notes',
    ])('returns null when the releaseNotes url is %s', (url) => {
      const c = mapApiContainer(
        makeApiContainer({
          result: {
            tag: '2.0',
            releaseNotes: {
              title: 'Release 2.0',
              body: 'New features',
              url,
              publishedAt: '2026-01-15T00:00:00Z',
              provider: 'github',
            },
          },
          updateAvailable: true,
        }),
      );
      expect(c.releaseNotes).toBeNull();
    });

    it('returns null when releaseNotes is missing', () => {
      const c = mapApiContainer(
        makeApiContainer({ result: { tag: '2.0' }, updateAvailable: true }),
      );
      expect(c.releaseNotes).toBeNull();
    });

    it('returns null when releaseNotes has missing required fields', () => {
      const c = mapApiContainer(
        makeApiContainer({
          result: {
            tag: '2.0',
            releaseNotes: { title: 'Release', body: '', url: '', publishedAt: '', provider: '' },
          },
          updateAvailable: true,
        }),
      );
      expect(c.releaseNotes).toBeNull();
    });

    it('returns null when result is null', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.releaseNotes).toBeNull();
    });
  });

  describe('currentReleaseNotes', () => {
    it('maps complete currentReleaseNotes from container', () => {
      const c = mapApiContainer(
        makeApiContainer({
          currentReleaseNotes: {
            title: 'Release 1.0',
            body: 'Initial release notes',
            url: 'https://github.com/org/repo/releases/tag/v1.0',
            publishedAt: '2025-12-01T00:00:00Z',
            provider: 'github',
          },
        }),
      );
      expect(c.currentReleaseNotes).toEqual({
        title: 'Release 1.0',
        body: 'Initial release notes',
        url: 'https://github.com/org/repo/releases/tag/v1.0',
        publishedAt: '2025-12-01T00:00:00Z',
        provider: 'github',
      });
    });

    it('returns null when currentReleaseNotes is missing', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.currentReleaseNotes).toBeNull();
    });

    it('returns null when currentReleaseNotes has missing required fields', () => {
      const c = mapApiContainer(
        makeApiContainer({
          currentReleaseNotes: {
            title: 'Release',
            body: '',
            url: '',
            publishedAt: '',
            provider: '',
          },
        }),
      );
      expect(c.currentReleaseNotes).toBeNull();
    });

    it('returns null when currentReleaseNotes is not an object', () => {
      const c = mapApiContainer(
        makeApiContainer({ currentReleaseNotes: 'oops' as unknown as null }),
      );
      expect(c.currentReleaseNotes).toBeNull();
    });

    it('populates both releaseNotes and currentReleaseNotes independently', () => {
      const c = mapApiContainer(
        makeApiContainer({
          currentReleaseNotes: {
            title: 'Release 1.0',
            body: 'Old notes',
            url: 'https://github.com/org/repo/releases/tag/v1.0',
            publishedAt: '2025-12-01T00:00:00Z',
            provider: 'github',
          },
          result: {
            tag: '2.0',
            releaseNotes: {
              title: 'Release 2.0',
              body: 'New notes',
              url: 'https://github.com/org/repo/releases/tag/v2.0',
              publishedAt: '2026-01-15T00:00:00Z',
              provider: 'github',
            },
          },
          updateAvailable: true,
        }),
      );
      expect(c.currentReleaseNotes?.title).toBe('Release 1.0');
      expect(c.releaseNotes?.title).toBe('Release 2.0');
    });
  });

  describe('mapApiContainer — updateEligibility', () => {
    const baseEligibility = {
      eligible: true,
      evaluatedAt: '2026-04-25T12:00:00.000Z',
      blockers: [],
    };

    it.each([
      [{ value: 'manual', source: 'group', group: 'payments' }],
      [{ value: 'notify', source: 'global' }],
    ] as const)('passes the server updateMode through unchanged: %j', (updateMode) => {
      const c = mapApiContainer(
        makeApiContainer({ updateEligibility: { ...baseEligibility, updateMode } }),
      );
      expect(c.updateEligibility?.updateMode).toEqual(updateMode);
    });

    it.each([
      ['not an object', 'manual'],
      ['unknown value', { value: 'weekly', source: 'global' }],
      ['unknown source', { value: 'manual', source: 'label' }],
      ['non-string group', { value: 'manual', source: 'group', group: 7 }],
    ])('drops a malformed updateMode (%s)', (_label, updateMode) => {
      const c = mapApiContainer(
        makeApiContainer({ updateEligibility: { ...baseEligibility, updateMode } }),
      );
      expect(c.updateEligibility).toBeDefined();
      expect(c.updateEligibility).not.toHaveProperty('updateMode');
    });

    it.each([
      [{ state: 'auto', triggerId: 'docker.local' }],
      [{ state: 'manual', triggerId: 'docker.local' }],
      [{ state: 'blocked', reason: 'excluded', triggerId: 'docker.local' }],
      [{ state: 'blocked', reason: 'not-included' }],
      [{ state: 'auto' }],
    ] as const)('passes the server actionPolicy through unchanged: %j', (actionPolicy) => {
      const c = mapApiContainer(
        makeApiContainer({ updateEligibility: { ...baseEligibility, actionPolicy } }),
      );
      expect(c.updateEligibility?.actionPolicy).toEqual(actionPolicy);
    });

    it.each([
      ['not an object', 'auto'],
      ['null', null],
      ['unknown state', { state: 'weekly' }],
      ['missing state', { triggerId: 'docker.local' }],
    ])('drops a malformed actionPolicy (%s)', (_label, actionPolicy) => {
      const c = mapApiContainer(
        makeApiContainer({ updateEligibility: { ...baseEligibility, actionPolicy } }),
      );
      expect(c.updateEligibility).toBeDefined();
      expect(c.updateEligibility).not.toHaveProperty('actionPolicy');
    });

    it('drops an invalid reason and a non-string triggerId but keeps the valid state', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            ...baseEligibility,
            actionPolicy: { state: 'blocked', reason: 'bogus', triggerId: 7 },
          },
        }),
      );
      expect(c.updateEligibility?.actionPolicy).toEqual({ state: 'blocked' });
    });

    it('omits actionPolicy when the server did not send one', () => {
      const c = mapApiContainer(makeApiContainer({ updateEligibility: baseEligibility }));
      expect(c.updateEligibility).not.toHaveProperty('actionPolicy');
    });

    it('omits updateMode when the server did not send one', () => {
      const c = mapApiContainer(makeApiContainer({ updateEligibility: baseEligibility }));
      expect(c.updateEligibility).not.toHaveProperty('updateMode');
    });

    it('maps a complete eligibility object with all fields populated', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: false,
            evaluatedAt: '2026-04-25T12:00:00.000Z',
            blockers: [
              {
                reason: 'snoozed',
                message: 'Snoozed until May 1.',
                actionable: true,
                actionHint: 'Clear snooze from the container menu.',
                liftableAt: '2026-05-01T00:00:00.000Z',
                details: { snoozeUntil: '2026-05-01T00:00:00.000Z' },
              },
            ],
          },
        }),
      );

      expect(c.updateEligibility).toEqual({
        eligible: false,
        evaluatedAt: '2026-04-25T12:00:00.000Z',
        blockers: [
          {
            reason: 'snoozed',
            message: 'Snoozed until May 1.',
            actionable: true,
            actionHint: 'Clear snooze from the container menu.',
            liftableAt: '2026-05-01T00:00:00.000Z',
            details: { snoozeUntil: '2026-05-01T00:00:00.000Z' },
          },
        ],
      });
    });

    it('maps eligibility with eligible:true and empty blockers', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: true,
            evaluatedAt: '2026-04-25T12:00:00.000Z',
            blockers: [],
          },
        }),
      );

      expect(c.updateEligibility).toEqual({
        eligible: true,
        evaluatedAt: '2026-04-25T12:00:00.000Z',
        blockers: [],
      });
    });

    it('returns undefined when updateEligibility is absent', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.updateEligibility).toBeUndefined();
    });

    it('returns undefined when updateEligibility is null', () => {
      const c = mapApiContainer(makeApiContainer({ updateEligibility: null }));
      expect(c.updateEligibility).toBeUndefined();
    });

    it('returns undefined when eligible is not a boolean', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: 'yes',
            evaluatedAt: '2026-04-25T12:00:00.000Z',
            blockers: [],
          },
        }),
      );
      expect(c.updateEligibility).toBeUndefined();
    });

    it('returns undefined when evaluatedAt is missing', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: false,
            blockers: [],
          },
        }),
      );
      expect(c.updateEligibility).toBeUndefined();
    });

    it('returns undefined when evaluatedAt is not a string', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: false,
            evaluatedAt: 1745582400000,
            blockers: [],
          },
        }),
      );
      expect(c.updateEligibility).toBeUndefined();
    });

    it('treats non-array blockers as empty list', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: true,
            evaluatedAt: '2026-04-25T12:00:00.000Z',
            blockers: 'not-an-array',
          },
        }),
      );
      expect(c.updateEligibility).toEqual({
        eligible: true,
        evaluatedAt: '2026-04-25T12:00:00.000Z',
        blockers: [],
      });
    });

    it('filters out blockers with an invalid reason string', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: false,
            evaluatedAt: '2026-04-25T12:00:00.000Z',
            blockers: [
              { reason: 'not-a-real-reason', message: 'Bad.', actionable: false },
              { reason: 'snoozed', message: 'Snoozed.', actionable: true },
            ],
          },
        }),
      );

      expect(c.updateEligibility?.blockers).toHaveLength(1);
      expect(c.updateEligibility?.blockers[0].reason).toBe('snoozed');
    });

    it('filters out blockers with a missing message', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: false,
            evaluatedAt: '2026-04-25T12:00:00.000Z',
            blockers: [
              { reason: 'skip-tag', actionable: true },
              { reason: 'threshold-not-reached', message: 'Threshold not met.', actionable: true },
            ],
          },
        }),
      );

      expect(c.updateEligibility?.blockers).toHaveLength(1);
      expect(c.updateEligibility?.blockers[0].reason).toBe('threshold-not-reached');
    });

    it('filters out non-object blocker entries without dropping valid ones', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: false,
            evaluatedAt: '2026-04-25T12:00:00.000Z',
            blockers: [
              null,
              'invalid-string-entry',
              42,
              { reason: 'agent-mismatch', message: 'Agent mismatch.', actionable: true },
            ],
          },
        }),
      );

      expect(c.updateEligibility?.blockers).toHaveLength(1);
      expect(c.updateEligibility?.blockers[0].reason).toBe('agent-mismatch');
    });

    it('defaults actionable to false when not a boolean', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: false,
            evaluatedAt: '2026-04-25T12:00:00.000Z',
            blockers: [{ reason: 'rollback-container', message: 'Rollback.', actionable: 'yes' }],
          },
        }),
      );

      expect(c.updateEligibility?.blockers[0].actionable).toBe(false);
    });

    it('preserves the backend blocker severity used by manual override controls', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: false,
            evaluatedAt: '2026-04-25T12:00:00.000Z',
            blockers: [
              {
                reason: 'maturity-not-reached',
                severity: 'soft',
                message: 'Still maturing.',
                actionable: true,
              },
            ],
          },
        }),
      );

      expect(c.updateEligibility?.blockers[0].severity).toBe('soft');
    });

    it('omits optional blocker fields when absent', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateEligibility: {
            eligible: false,
            evaluatedAt: '2026-04-25T12:00:00.000Z',
            blockers: [
              { reason: 'no-update-trigger-configured', message: 'No trigger.', actionable: true },
            ],
          },
        }),
      );

      const blocker = c.updateEligibility?.blockers[0];
      expect(blocker).toBeDefined();
      expect(blocker?.actionHint).toBeUndefined();
      expect(blocker?.liftableAt).toBeUndefined();
      expect(blocker?.details).toBeUndefined();
    });

    const ALL_VALID_REASONS = [
      'no-update-available',
      'rollback-container',
      'active-operation',
      'security-scan-blocked',
      'last-update-rolled-back',
      'snoozed',
      'skip-tag',
      'skip-digest',
      'maturity-not-reached',
      'threshold-not-reached',
      'trigger-excluded',
      'trigger-not-included',
      'agent-mismatch',
      'no-update-trigger-configured',
      'maintenance-window-closed',
      'update-available-rule-disabled',
      'group-notify-only',
    ] as const;

    for (const reason of ALL_VALID_REASONS) {
      it(`accepts valid UpdateBlockerReason "${reason}"`, () => {
        const c = mapApiContainer(
          makeApiContainer({
            updateEligibility: {
              eligible: false,
              evaluatedAt: '2026-04-25T12:00:00.000Z',
              blockers: [{ reason, message: 'Test message.', actionable: false }],
            },
          }),
        );
        expect(c.updateEligibility?.blockers).toHaveLength(1);
        expect(c.updateEligibility?.blockers[0].reason).toBe(reason);
      });
    }
  });

  describe('currentDigest / newDigest', () => {
    const digestLocal = 'sha256:bcf6335aabbb1234567890abcdef1234567890abcdef1234567890abcdef12';
    const digestRemote = 'sha256:deadbeefcafe1234567890abcdef1234567890abcdef1234567890abcdef12';

    it('populates currentDigest and newDigest for a digest update', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'digest', localValue: digestLocal, remoteValue: digestRemote },
        }),
      );
      expect(c.currentDigest).toBe(digestLocal);
      expect(c.newDigest).toBe(digestRemote);
    });

    it('leaves currentDigest undefined and newDigest null for a tag update', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'minor', remoteValue: null },
          result: { tag: '1.26' },
        }),
      );
      expect(c.currentDigest).toBeUndefined();
      expect(c.newDigest).toBeNull();
    });

    it('newDigest is null when updateAvailable is false even if updateKind.localValue is present', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: { kind: 'digest', localValue: digestLocal, remoteValue: digestRemote },
        }),
      );
      expect(c.currentDigest).toBe(digestLocal);
      expect(c.newDigest).toBeNull();
    });

    it('newDigest is null when remoteValue is absent', () => {
      const c = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'digest', localValue: digestLocal },
        }),
      );
      expect(c.newDigest).toBeNull();
    });

    it('currentDigest is undefined when updateKind is null', () => {
      const c = mapApiContainer(makeApiContainer({ updateKind: null }));
      expect(c.currentDigest).toBeUndefined();
    });
  });

  describe('isDigestPinned', () => {
    it('returns true when image.tag.value is a sha256:… literal (digest-pinned)', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'hub', url: 'https://registry-1.docker.io' },
            name: 'nginx',
            tag: { value: 'sha256:bcf6335aabbb1234567890abcdef1234567890abcdef1234567890abcdef12' },
          },
        }),
      );
      expect(c.isDigestPinned).toBe(true);
    });

    it('returns false for a floating tag (`latest`)', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'hub', url: 'https://registry-1.docker.io' },
            name: 'nginx',
            tag: { value: 'latest' },
          },
        }),
      );
      expect(c.isDigestPinned).toBe(false);
    });

    it('returns false for a semver tag with digest watch enabled (#356)', () => {
      // Floating-tag + digest-watch case introduced by `da1334a4` — tag is a
      // meaningful version string, even though `updateKind` may be 'digest'.
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'ghcr', url: 'https://ghcr.io' },
            name: 'linuxserver/calibre',
            tag: { value: 'v8.13.2' },
            digest: { watch: true, value: 'sha256:abc', repo: 'sha256:abc' },
          },
        }),
      );
      expect(c.isDigestPinned).toBe(false);
    });

    it('returns false when image.tag.value is missing', () => {
      const c = mapApiContainer(makeApiContainer({ image: { name: 'nginx' } }));
      expect(c.isDigestPinned).toBe(false);
    });
  });

  describe('deriveRegistryErrorKind', () => {
    it('returns undefined when no error is present', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.registryErrorKind).toBeUndefined();
    });

    it('returns rate-limited for 429 / too many requests messages', () => {
      const c = mapApiContainer(makeApiContainer({ error: { message: '429 Too Many Requests' } }));
      expect(c.registryErrorKind).toBe('rate-limited');
    });

    it('returns auth for 401/403/unauthorized/forbidden messages', () => {
      const c = mapApiContainer(makeApiContainer({ error: { message: '401 Unauthorized' } }));
      expect(c.registryErrorKind).toBe('auth');
    });

    it('returns not-found for 404 / not found messages', () => {
      const c = mapApiContainer(makeApiContainer({ error: { message: '404 Not Found' } }));
      expect(c.registryErrorKind).toBe('not-found');
    });

    it('returns transient for network/connection error messages', () => {
      const c = mapApiContainer(
        makeApiContainer({ error: { message: 'ECONNRESET connection reset' } }),
      );
      expect(c.registryErrorKind).toBe('transient');
    });

    it('returns unknown for unclassified error messages', () => {
      const c = mapApiContainer(makeApiContainer({ error: { message: 'Something went wrong' } }));
      expect(c.registryErrorKind).toBe('unknown');
    });
  });

  describe('softwareVersion', () => {
    it('maps softwareVersion from image when present', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'hub', url: 'https://registry-1.docker.io' },
            name: 'nginx',
            tag: { value: '1.25' },
            softwareVersion: '1.25.5',
          },
        }),
      );
      expect(c.softwareVersion).toBe('1.25.5');
    });

    it('returns undefined when softwareVersion is absent', () => {
      const c = mapApiContainer(makeApiContainer());
      expect(c.softwareVersion).toBeUndefined();
    });

    it('returns undefined when softwareVersion is empty string', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'hub', url: 'https://registry-1.docker.io' },
            name: 'nginx',
            tag: { value: '1.25' },
            softwareVersion: '',
          },
        }),
      );
      expect(c.softwareVersion).toBeUndefined();
    });

    it('returns undefined when softwareVersion is a non-string value', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'hub', url: 'https://registry-1.docker.io' },
            name: 'nginx',
            tag: { value: '1.25' },
            softwareVersion: 42,
          },
        }),
      );
      expect(c.softwareVersion).toBeUndefined();
    });

    it('trims whitespace-only softwareVersion to undefined', () => {
      const c = mapApiContainer(
        makeApiContainer({
          image: {
            registry: { name: 'hub', url: 'https://registry-1.docker.io' },
            name: 'nginx',
            tag: { value: '1.25' },
            softwareVersion: '   ',
          },
        }),
      );
      expect(c.softwareVersion).toBeUndefined();
    });
  });
});

it('maps GPU vendors from runtime details without deriving device counts', () => {
  const mapped = mapApiContainer(
    makeApiContainer({
      details: {
        gpuVendors: [' NVIDIA ', 'AMD', 'NVIDIA', '', null, 2],
      },
    }),
  );
  expect(mapped.details.gpuVendors).toEqual(['NVIDIA', 'AMD']);
});

it.each([undefined, null, 'NVIDIA', 2])('ignores malformed GPU vendor lists: %s', (gpuVendors) => {
  expect(mapApiContainer(makeApiContainer({ details: { gpuVendors } })).details.gpuVendors).toEqual(
    [],
  );
});

it('maps GPU vendors from the legacy flat detail payload', () => {
  expect(mapApiContainer(makeApiContainer({ gpuVendors: ['AMD'] })).details.gpuVendors).toEqual([
    'AMD',
  ]);
});

it('maps network names and preserves an explicit disconnect', () => {
  for (const networks of [['front', 'back'], []]) {
    expect(mapApiContainer(makeApiContainer({ details: { networks } })).details.networks).toEqual(
      networks,
    );
  }
});

it('maps the container whose network is used', () => {
  expect(
    mapApiContainer(makeApiContainer({ details: { networkParent: 'abc123' } })).details
      .networkParent,
  ).toBe('abc123');
  expect(mapApiContainer(makeApiContainer({ details: {} })).details.networkParent).toBeUndefined();
});

it('maps the healthcheck state and drops anything else', () => {
  for (const health of ['starting', 'healthy', 'unhealthy']) {
    expect(mapApiContainer(makeApiContainer({ health })).health).toBe(health);
  }
  expect(mapApiContainer(makeApiContainer({ health: 'sideways' })).health).toBeUndefined();
  expect(mapApiContainer(makeApiContainer()).health).toBeUndefined();
});
