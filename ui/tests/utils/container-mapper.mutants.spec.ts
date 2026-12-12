import { getEffectiveDisplayIcon } from '@/services/image-icon';
import { mapApiContainer, normalizeReleaseNotes } from '@/utils/container-mapper';
import { daysToMs } from '@/utils/maturity-policy';

vi.mock('@/services/image-icon', () => ({
  getEffectiveDisplayIcon: vi.fn((_display: string, image: string) => `icon-${image}`),
}));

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

function withRegistry(registry: Record<string, unknown> | undefined) {
  return makeApiContainer({
    image: { registry, name: 'img', tag: { value: 'latest' } },
  });
}

const eligibilityWith = (extra: Record<string, unknown>) => ({
  eligible: true,
  evaluatedAt: '2026-08-20T00:00:00.000Z',
  blockers: [],
  ...extra,
});

const blocker = (extra: Record<string, unknown>) => ({
  reason: 'snoozed',
  message: 'Snoozed for now',
  ...extra,
});

describe('container-mapper mutation pins', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('server', () => {
    it('falls back to Local when the watcher is missing', () => {
      expect(mapApiContainer(makeApiContainer({ watcher: undefined })).server).toBe('Local');
      expect(mapApiContainer(makeApiContainer({ watcher: null })).server).toBe('Local');
    });
  });

  describe('dependency counts', () => {
    it.each([
      [0, 0],
      [7, 7],
      ['0', 0],
      ['7', 7],
      ['12', 12],
      ['007', 7],
      [-1, undefined],
      [1.5, undefined],
      [Number.MAX_SAFE_INTEGER + 1, undefined],
      ['-1', undefined],
      ['12abc', undefined],
      ['abc12', undefined],
      ['1 2', undefined],
      ['', undefined],
      ['1.5', undefined],
      ['9007199254740993', undefined],
      [null, undefined],
      [true, undefined],
    ])('maps %j to %j', (raw, expected) => {
      const mapped = mapApiContainer(
        makeApiContainer({ dependencyCount: raw, dependentCount: raw }),
      );
      expect(mapped.dependencyCount).toBe(expected);
      expect(mapped.dependentCount).toBe(expected);
    });
  });

  describe('registry', () => {
    it('treats the hub registry name as Docker Hub even when the url is unrelated', () => {
      const mapped = mapApiContainer(
        withRegistry({ name: 'hub', url: 'https://registry.example.test' }),
      );
      expect(mapped.registry).toBe('dockerhub');
    });

    it('treats the ghcr registry name as GHCR even when the url is unrelated', () => {
      const mapped = mapApiContainer(
        withRegistry({ name: 'ghcr', url: 'https://registry.example.test' }),
      );
      expect(mapped.registry).toBe('ghcr');
    });

    it('treats a missing registry name as custom unless the url is a known host', () => {
      expect(mapApiContainer(withRegistry({ url: 'https://registry.example.test' })).registry).toBe(
        'custom',
      );
      expect(mapApiContainer(withRegistry({})).registry).toBe('custom');
      expect(mapApiContainer(withRegistry(undefined)).registry).toBe('custom');
    });

    it('recognises a known host in a url that has no scheme', () => {
      expect(mapApiContainer(withRegistry({ name: 'x', url: 'ghcr.io/v2' })).registry).toBe('ghcr');
    });

    it('only treats the start of the url as a scheme', () => {
      const mapped = mapApiContainer(
        withRegistry({ name: 'x', url: 'docker.io/v2?next=https://other.example' }),
      );
      expect(mapped.registry).toBe('dockerhub');
    });

    it('keeps an explicit scheme on non-http registry urls', () => {
      const mapped = mapApiContainer(withRegistry({ name: 'x', url: 'ftp://ghcr.io/v2' }));
      expect(mapped.registry).toBe('ghcr');
    });
  });

  describe('security', () => {
    it('blocks a container whose update scan is blocked even when the current scan is clean', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          security: {
            scan: { status: 'passed', summary: { critical: 0, high: 0 } },
            updateScan: { status: 'blocked' },
          },
        }),
      );
      expect(mapped.bouncer).toBe('blocked');
      expect(mapped.updateBouncer).toBe('blocked');
    });

    it('blocks a container with a blocked update scan and no current scan', () => {
      const mapped = mapApiContainer(
        makeApiContainer({ security: { updateScan: { status: 'blocked' } } }),
      );
      expect(mapped.bouncer).toBe('blocked');
    });

    it('ignores a security summary that is not an object', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          security: {
            scan: { status: 'passed', summary: 'oops' },
            updateScan: { status: 'passed', summary: 7 },
          },
        }),
      );
      expect(mapped.securitySummary).toBeUndefined();
      expect(mapped.updateSecuritySummary).toBeUndefined();
      expect(mapped.securityDelta).toBeUndefined();
    });
  });

  describe('update kind and digests', () => {
    it('hides the update kind when no update is available', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          updateAvailable: false,
          updateKind: { kind: 'tag', semverDiff: 'major', remoteValue: '2.0.0' },
          result: { tag: '2.0.0' },
        }),
      );
      expect(mapped.updateKind).toBeNull();
      expect(mapped.newTag).toBeNull();
      expect(mapped.newDigest).toBeNull();
    });

    it.each([
      ['major', 'major'],
      ['minor', 'minor'],
      ['patch', 'patch'],
      ['prerelease', 'patch'],
    ])('maps a %s semver diff to %s', (semverDiff, expected) => {
      const mapped = mapApiContainer(
        makeApiContainer({ updateAvailable: true, updateKind: { kind: 'tag', semverDiff } }),
      );
      expect(mapped.updateKind).toBe(expected);
    });

    it.each(['patch', 'prerelease'])(
      'maps a %s diff to patch even when the kind is not tag',
      (semverDiff) => {
        const mapped = mapApiContainer(
          makeApiContainer({
            updateAvailable: true,
            updateKind: { kind: 'unknown', semverDiff },
          }),
        );
        expect(mapped.updateKind).toBe('patch');
      },
    );

    it('does not guess an update kind for unknown kinds without a semver diff', () => {
      const mapped = mapApiContainer(
        makeApiContainer({ updateAvailable: true, updateKind: { kind: 'unknown' } }),
      );
      expect(mapped.updateKind).toBeNull();
    });

    it('exposes remote and local digests only for digest updates', () => {
      const tagUpdate = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: {
            kind: 'tag',
            semverDiff: 'minor',
            remoteValue: '1.26',
            localValue: '1.25',
          },
        }),
      );
      expect(tagUpdate.newDigest).toBeNull();
      expect(tagUpdate.currentDigest).toBeUndefined();

      const digestUpdate = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: { kind: 'digest', remoteValue: 'sha256:new', localValue: 'sha256:old' },
        }),
      );
      expect(digestUpdate.newDigest).toBe('sha256:new');
      expect(digestUpdate.currentDigest).toBe('sha256:old');
      expect(digestUpdate.updateKind).toBe('digest');
    });
  });

  describe('release link', () => {
    it.each([
      ['https://example.test/releases/2', 'https://example.test/releases/2'],
      ['http://example.test/releases/2', 'http://example.test/releases/2'],
      ['HTTPS://example.test/releases/2', 'HTTPS://example.test/releases/2'],
      ['ftp://example.test/?next=https://other.example', undefined],
      ['javascript:alert(1)//https://other.example', undefined],
      ['example.test/releases/2', undefined],
    ])('maps %s to %s', (link, expected) => {
      const mapped = mapApiContainer(makeApiContainer({ result: { link } }));
      expect(mapped.releaseLink).toBe(expected);
    });
  });

  describe('update policy state', () => {
    const NOW = Date.parse('2026-08-20T12:00:00.000Z');
    const tagUpdateKind = { kind: 'tag', semverDiff: 'minor', remoteValue: '1.26' };
    const digestUpdateKind = {
      kind: 'digest',
      remoteValue: 'sha256:aaa',
      localValue: 'sha256:bbb',
    };

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
    });

    it('does not treat a snooze that ends exactly now as active', () => {
      const snoozeAt = (ms: number) =>
        mapApiContainer(
          makeApiContainer({
            updateKind: tagUpdateKind,
            updatePolicy: { snoozeUntil: new Date(ms).toISOString() },
          }),
        ).updatePolicyState;

      expect(snoozeAt(NOW + 1)).toBe('snoozed');
      expect(snoozeAt(NOW)).toBeUndefined();
    });

    it('ignores update kinds that are neither tag nor digest', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          updateKind: { kind: 'unknown', remoteValue: '1.26' },
          updatePolicy: { snoozeUntil: new Date(NOW + 60_000).toISOString(), skipTags: ['1.26'] },
        }),
      );
      expect(mapped.updatePolicyState).toBeUndefined();
    });

    it('does not evaluate the policy while an update is available', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          updateAvailable: true,
          updateKind: tagUpdateKind,
          updatePolicy: { snoozeUntil: new Date(NOW + 60_000).toISOString() },
        }),
      );
      expect(mapped.updatePolicyState).toBeUndefined();
      expect(mapped.suppressedUpdateTag).toBeUndefined();
    });

    it.each([
      ['null', null],
      ['a string', 'snoozed'],
      ['undefined', undefined],
    ])('ignores an update policy that is %s', (_label, updatePolicy) => {
      const mapped = mapApiContainer(makeApiContainer({ updateKind: tagUpdateKind, updatePolicy }));
      expect(mapped.updatePolicyState).toBeUndefined();
    });

    it('only skips tag updates through the tag skip list', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          updateKind: digestUpdateKind,
          updatePolicy: { skipTags: ['sha256:aaa'] },
        }),
      );
      expect(mapped.updatePolicyState).toBeUndefined();
    });

    it('only skips digest updates through the digest skip list', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          updateKind: tagUpdateKind,
          updatePolicy: { skipDigests: ['1.26'] },
        }),
      );
      expect(mapped.updatePolicyState).toBeUndefined();
    });

    it('skips a listed tag and a listed digest', () => {
      expect(
        mapApiContainer(
          makeApiContainer({ updateKind: tagUpdateKind, updatePolicy: { skipTags: ['1.26'] } }),
        ).updatePolicyState,
      ).toBe('skipped');
      expect(
        mapApiContainer(
          makeApiContainer({
            updateKind: digestUpdateKind,
            updatePolicy: { skipDigests: ['sha256:aaa'] },
          }),
        ).updatePolicyState,
      ).toBe('skipped');
    });

    it('never skips an update that has no remote value', () => {
      const noRemote = (kind: string, policy: Record<string, unknown>) =>
        mapApiContainer(
          makeApiContainer({ updateKind: { kind, semverDiff: 'minor' }, updatePolicy: policy }),
        ).updatePolicyState;

      expect(noRemote('tag', { skipTags: [undefined] })).toBeUndefined();
      expect(noRemote('digest', { skipDigests: [undefined] })).toBeUndefined();
    });

    it('holds an update until the maturity age is reached, to the millisecond', () => {
      const minAgeDays = 5;
      const detectedAt = (ageMs: number) =>
        mapApiContainer(
          makeApiContainer({
            updateKind: tagUpdateKind,
            updateDetectedAt: new Date(NOW - ageMs).toISOString(),
            updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: minAgeDays },
          }),
        ).updatePolicyState;

      expect(detectedAt(daysToMs(minAgeDays) - 1)).toBe('maturity-blocked');
      expect(detectedAt(daysToMs(minAgeDays))).toBeUndefined();
    });

    it('prefers the suppressed remote digest, then the result digest', () => {
      const suppressed = (
        updateKind: Record<string, unknown>,
        result: Record<string, unknown> | null,
      ) =>
        mapApiContainer(
          makeApiContainer({
            updateKind,
            result,
            updatePolicy: { snoozeUntil: new Date(NOW + 60_000).toISOString() },
          }),
        ).suppressedUpdateTag;

      expect(
        suppressed({ kind: 'digest', remoteValue: 'sha256:aaa' }, { digest: 'sha256:zzz' }),
      ).toBe('sha256:aaa');
      expect(suppressed({ kind: 'digest' }, { digest: 'sha256:zzz' })).toBe('sha256:zzz');
      expect(suppressed({ kind: 'digest' }, null)).toBeUndefined();
      expect(suppressed({ kind: 'digest' }, {})).toBeUndefined();
    });

    it('prefers the suppressed remote tag, then the result tag', () => {
      const suppressed = (
        updateKind: Record<string, unknown>,
        result: Record<string, unknown> | null,
      ) =>
        mapApiContainer(
          makeApiContainer({
            updateKind,
            result,
            updatePolicy: { snoozeUntil: new Date(NOW + 60_000).toISOString() },
          }),
        ).suppressedUpdateTag;

      expect(suppressed({ kind: 'tag', remoteValue: '1.26' }, { tag: '1.27' })).toBe('1.26');
      expect(suppressed({ kind: 'tag' }, { tag: '1.27' })).toBe('1.27');
      expect(suppressed({ kind: 'tag' }, null)).toBeUndefined();
      expect(suppressed({ kind: 'tag' }, {})).toBeUndefined();
    });
  });

  describe('update maturity tooltip', () => {
    it('has no tooltip when the update has no known start time', () => {
      const mapped = mapApiContainer(makeApiContainer({ updateAvailable: true }));
      expect(mapped.updateMaturityTooltip).toBeUndefined();
    });
  });

  describe('no-update reason', () => {
    it('is only reported when no update is available', () => {
      const result = { noUpdateReason: 'Excluded by tag filter' };
      expect(
        mapApiContainer(makeApiContainer({ updateAvailable: false, result })).noUpdateReason,
      ).toBe('Excluded by tag filter');
      expect(
        mapApiContainer(makeApiContainer({ updateAvailable: true, result })).noUpdateReason,
      ).toBeUndefined();
    });
  });

  describe('update insight and candidates', () => {
    it('ignores null insight and candidate payloads', () => {
      const mapped = mapApiContainer(
        makeApiContainer({ result: { updateInsight: null, updateCandidates: null } }),
      );
      expect(mapped.updateInsight).toBeUndefined();
      expect(mapped.updateCandidates).toBeUndefined();
    });

    it('keeps a valid insight and the usable candidates in patch, minor, major order', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          result: {
            updateInsight: { tag: '1.26', kind: 'minor' },
            updateCandidates: {
              major: { tag: '2.0' },
              patch: { tag: '1.25.1' },
              minor: { tag: ' ' },
            },
          },
        }),
      );
      expect(mapped.updateInsight).toEqual({ tag: '1.26', kind: 'minor' });
      expect(mapped.updateCandidates).toEqual([
        { kind: 'patch', tag: '1.25.1' },
        { kind: 'major', tag: '2.0' },
      ]);
    });
  });

  describe('registry error kind', () => {
    it.each([
      ['HTTP 429', 'rate-limited'],
      ['Too many requests', 'rate-limited'],
      ['Too  many   requests', 'rate-limited'],
      ['too\tmany\trequests', 'rate-limited'],
      ['rate limit exceeded', 'rate-limited'],
      ['rate-limit exceeded', 'rate-limited'],
      ['ratelimit exceeded', 'rate-limited'],
      ['unauthorized', 'auth'],
      ['HTTP 403', 'auth'],
      ['HTTP 404', 'not-found'],
      ['manifest not found', 'not-found'],
      ['manifest not-found', 'not-found'],
      ['manifest notfound', 'not-found'],
      ['connect ECONNREFUSED', 'transient'],
      ['something odd', 'unknown'],
    ])('classifies %j as %s', (message, kind) => {
      const mapped = mapApiContainer(makeApiContainer({ error: { message } }));
      expect(mapped.registryErrorKind).toBe(kind);
      expect(mapped.registryError).toBe(message);
    });
  });

  describe('labels', () => {
    it('renders display labels as bare keys for empty, false, zero and null values', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          labels: {
            empty: '',
            off: false,
            zero: 0,
            absent: null,
            on: true,
            count: 5,
            expression: 'a=b',
          },
        }),
      );
      expect(mapped.details.labels).toEqual([
        'empty',
        'off',
        'zero',
        'absent',
        'on=true',
        'count=5',
        'expression=a=b',
      ]);
    });

    it.each(['oops', 12, true])('has no display labels when labels is %j', (labels) => {
      expect(mapApiContainer(makeApiContainer({ labels })).details.labels).toEqual([]);
    });
  });

  describe('runtime details', () => {
    it('trims and filters port and volume lists', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          details: {
            ports: [' 80/tcp ', '', '   ', 8080, null, '443/tcp'],
            volumes: ['  /data:/data  ', 7, '\t'],
          },
        }),
      );
      expect(mapped.details.ports).toEqual(['80/tcp', '443/tcp']);
      expect(mapped.details.volumes).toEqual(['/data:/data']);
    });

    it('has no ports or volumes when they are not lists', () => {
      const mapped = mapApiContainer(
        makeApiContainer({ details: { ports: '80/tcp', volumes: { data: '/data' } } }),
      );
      expect(mapped.details.ports).toEqual([]);
      expect(mapped.details.volumes).toEqual([]);
    });

    it('normalizes environment entries', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          details: {
            env: [
              null,
              'STRAY=1',
              { key: ' MODE ', value: 'prod', sensitive: false },
              { key: 'COUNT', value: 3 },
              { key: 'EMPTY', value: null },
              { key: 'HIDDEN', value: 'x', sensitive: 'yes' },
              { key: '   ', value: 'dropped' },
              { value: 'also dropped' },
            ],
          },
        }),
      );
      expect(mapped.details.env).toStrictEqual([
        { key: 'MODE', value: 'prod', sensitive: false },
        { key: 'COUNT', value: '3' },
        { key: 'EMPTY', value: '' },
        { key: 'HIDDEN', value: 'x' },
      ]);
    });

    it('reads runtime details from the top level when details is not an object', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          details: 'oops',
          ports: ['9000/tcp'],
          startedAt: '2026-08-01T00:00:00.000Z',
        }),
      );
      expect(mapped.details.ports).toEqual(['9000/tcp']);
      expect(mapped.details.startedAt).toBe('2026-08-01T00:00:00.000Z');
    });
  });

  describe('release notes', () => {
    const complete = {
      title: 'v2',
      body: 'Notes',
      url: 'https://example.test/v2',
      publishedAt: '2026-08-01T00:00:00.000Z',
      provider: 'github',
    };

    it('keeps complete notes and trims their fields', () => {
      expect(normalizeReleaseNotes({ ...complete, title: ' v2 ' })).toStrictEqual(complete);
    });

    it.each([
      ['title', { title: '' }],
      ['body', { body: ' ' }],
      ['url', { url: undefined }],
      ['http url', { url: 'ftp://example.test/v2' }],
      ['published date', { publishedAt: undefined }],
      ['provider', { provider: undefined }],
      ['both published date and provider', { publishedAt: undefined, provider: undefined }],
      ['title and body together', { title: undefined, body: undefined }],
    ])('rejects notes missing the %s', (_label, patch) => {
      expect(normalizeReleaseNotes({ ...complete, ...patch })).toBeNull();
    });

    it('rejects a body-only payload even when the url is valid', () => {
      expect(
        normalizeReleaseNotes({
          body: 'Notes',
          url: 'https://example.test/v2',
          publishedAt: complete.publishedAt,
          provider: 'github',
        }),
      ).toBeNull();
    });

    it('rejects a title-only payload even when the url is valid', () => {
      expect(
        normalizeReleaseNotes({
          title: 'v2',
          url: 'https://example.test/v2',
          publishedAt: complete.publishedAt,
          provider: 'github',
        }),
      ).toBeNull();
    });

    it('rejects metadata-only payloads', () => {
      expect(
        normalizeReleaseNotes({ publishedAt: complete.publishedAt, provider: 'github' }),
      ).toBeNull();
    });

    it('maps null notes to null for both the update and the running tag', () => {
      const mapped = mapApiContainer(
        makeApiContainer({ result: { releaseNotes: null }, currentReleaseNotes: null }),
      );
      expect(mapped.releaseNotes).toBeNull();
      expect(mapped.currentReleaseNotes).toBeNull();
    });
  });

  describe('update eligibility', () => {
    const eligibilityFor = (extra: Record<string, unknown>) =>
      mapApiContainer(makeApiContainer({ updateEligibility: eligibilityWith(extra) }))
        .updateEligibility;

    it('drops blockers with an unknown or non-string reason', () => {
      const result = eligibilityFor({
        blockers: [
          blocker({ reason: 'not-a-real-reason' }),
          blocker({ reason: 7 }),
          blocker({ reason: undefined }),
          blocker({ reason: 'skip-tag' }),
        ],
      });
      expect(result?.blockers.map((b) => b.reason)).toEqual(['skip-tag']);
    });

    it('keeps only well-formed optional blocker fields', () => {
      const result = eligibilityFor({
        blockers: [
          blocker({
            severity: 'hard',
            actionable: true,
            actionHint: ' retry later ',
            liftableAt: ' 2026-09-01T00:00:00.000Z ',
            details: { until: '2026-09-01' },
          }),
          blocker({ severity: 'soft' }),
          blocker({
            severity: 'urgent',
            actionable: 'yes',
            actionHint: ' ',
            liftableAt: 5,
            details: 'text',
          }),
          blocker({ details: null }),
        ],
      });
      expect(result?.blockers).toStrictEqual([
        {
          reason: 'snoozed',
          message: 'Snoozed for now',
          actionable: true,
          severity: 'hard',
          actionHint: 'retry later',
          liftableAt: '2026-09-01T00:00:00.000Z',
          details: { until: '2026-09-01' },
        },
        { reason: 'snoozed', message: 'Snoozed for now', actionable: false, severity: 'soft' },
        { reason: 'snoozed', message: 'Snoozed for now', actionable: false },
        { reason: 'snoozed', message: 'Snoozed for now', actionable: false },
      ]);
    });

    it('drops blockers without a message and non-object blockers', () => {
      const result = eligibilityFor({
        blockers: [blocker({ message: ' ' }), null, 'snoozed', blocker({})],
      });
      expect(result?.blockers).toHaveLength(1);
    });

    it('treats non-list blockers as none', () => {
      expect(eligibilityFor({ blockers: 'snoozed' })?.blockers).toStrictEqual([]);
      expect(eligibilityFor({ blockers: undefined })?.blockers).toStrictEqual([]);
    });

    it('ignores a null update mode without failing', () => {
      const result = eligibilityFor({ updateMode: null });
      expect(result).toStrictEqual({
        eligible: true,
        blockers: [],
        evaluatedAt: '2026-08-20T00:00:00.000Z',
      });
    });

    it.each([
      ['a non-object', 'auto'],
      ['an unknown mode', { value: 'sometimes', source: 'global' }],
      ['an unknown source', { value: 'auto', source: 'label' }],
      ['a non-string group', { value: 'auto', source: 'group', group: 7 }],
    ])('ignores an update mode that is %s', (_label, updateMode) => {
      expect(eligibilityFor({ updateMode })).not.toHaveProperty('updateMode');
    });

    it('keeps a valid update mode and its group', () => {
      expect(
        eligibilityFor({ updateMode: { value: 'manual', source: 'group', group: 'infra' } })
          ?.updateMode,
      ).toStrictEqual({ value: 'manual', source: 'group', group: 'infra' });
      expect(
        eligibilityFor({ updateMode: { value: 'notify', source: 'global' } })?.updateMode,
      ).toStrictEqual({ value: 'notify', source: 'global' });
    });

    it.each([
      ['null', null],
      ['a string', 'auto'],
      ['an unknown state', { state: 'maybe' }],
    ])('ignores an action policy that is %s', (_label, actionPolicy) => {
      expect(eligibilityFor({ actionPolicy })).not.toHaveProperty('actionPolicy');
    });

    it('keeps a valid action policy with its trigger and reason', () => {
      expect(
        eligibilityFor({
          actionPolicy: { state: 'blocked', triggerId: 'docker.local', reason: 'excluded' },
        })?.actionPolicy,
      ).toStrictEqual({ state: 'blocked', triggerId: 'docker.local', reason: 'excluded' });
      expect(
        eligibilityFor({ actionPolicy: { state: 'auto', triggerId: 7, reason: 'other' } })
          ?.actionPolicy,
      ).toStrictEqual({ state: 'auto' });
      expect(
        eligibilityFor({ actionPolicy: { state: 'manual', reason: 'not-included' } })?.actionPolicy,
      ).toStrictEqual({ state: 'manual', reason: 'not-included' });
    });

    it('rejects eligibility that is not an object or lacks its required fields', () => {
      const mapEligibility = (updateEligibility: unknown) =>
        mapApiContainer(makeApiContainer({ updateEligibility })).updateEligibility;

      expect(mapEligibility('eligible')).toBeUndefined();
      expect(mapEligibility(null)).toBeUndefined();
      expect(
        mapEligibility({ eligible: 'yes', evaluatedAt: '2026-08-20T00:00:00.000Z' }),
      ).toBeUndefined();
      expect(mapEligibility({ eligible: true, evaluatedAt: ' ' })).toBeUndefined();
    });
  });

  describe('display fields', () => {
    it('passes the display icon and image name to the icon resolver', () => {
      const resolver = vi.mocked(getEffectiveDisplayIcon);

      mapApiContainer(makeApiContainer({ displayIcon: ' mdi:web ' }));
      expect(resolver).toHaveBeenLastCalledWith('mdi:web', 'nginx');

      mapApiContainer(makeApiContainer({ displayIcon: '' }));
      expect(resolver).toHaveBeenLastCalledWith('', 'nginx');

      mapApiContainer(makeApiContainer({ displayIcon: undefined }));
      expect(resolver).toHaveBeenLastCalledWith('', 'nginx');
    });

    it('builds the identity key from agent, watcher and name when the watcher is known', () => {
      const mapped = mapApiContainer(makeApiContainer({ agent: 'edge-1', watcher: 'local' }));
      expect(mapped.identityKey).toBe('edge-1::local::my-container');
      expect(mapApiContainer(makeApiContainer({ agent: null, watcher: 'local' })).identityKey).toBe(
        '::local::my-container',
      );
    });

    it('falls back to the id, then the name, for the identity key', () => {
      expect(mapApiContainer(makeApiContainer({ watcher: undefined })).identityKey).toBe('c1');
      expect(
        mapApiContainer(makeApiContainer({ watcher: undefined, id: undefined })).identityKey,
      ).toBe('my-container');
    });
  });

  describe('object guards reject callable look-alikes', () => {
    const callableWith = (props: Record<string, unknown>) => Object.assign(() => undefined, props);

    it('ignores a callable update policy', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          updateKind: { kind: 'tag', remoteValue: '1.26' },
          updatePolicy: callableWith({ snoozeUntil: '2999-01-01T00:00:00.000Z' }),
        }),
      );
      expect(mapped.updatePolicyState).toBeUndefined();
    });

    it('ignores null and callable update insight and candidates', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          result: {
            updateInsight: callableWith({ tag: '1.26', kind: 'minor' }),
            updateCandidates: callableWith({ patch: { tag: '1.25.1' } }),
          },
        }),
      );
      expect(mapped.updateInsight).toBeUndefined();
      expect(mapped.updateCandidates).toBeUndefined();
    });

    it('drops callable runtime env entries', () => {
      const mapped = mapApiContainer(
        makeApiContainer({
          details: {
            env: [callableWith({ key: 'A', value: '1' }), { key: 'B', value: '2' }],
          },
        }),
      );
      expect(mapped.details.env).toEqual([{ key: 'B', value: '2' }]);
    });

    it('rejects callable release notes', () => {
      expect(
        normalizeReleaseNotes(
          callableWith({
            title: 'T',
            body: 'B',
            url: 'https://example.com/r',
            publishedAt: '2026-01-01T00:00:00.000Z',
            provider: 'github',
          }) as any,
        ),
      ).toBeNull();
    });

    it('ignores callable eligibility, blockers, update mode and action policy', () => {
      expect(
        mapApiContainer(
          makeApiContainer({
            updateEligibility: callableWith({
              eligible: true,
              evaluatedAt: '2026-08-20T00:00:00.000Z',
            }),
          }),
        ).updateEligibility,
      ).toBeUndefined();

      const mapped = mapApiContainer(
        makeApiContainer({
          updateEligibility: eligibilityWith({
            blockers: [callableWith({ reason: 'snoozed', message: 'Snoozed' }), null],
            updateMode: callableWith({ value: 'auto', source: 'global' }),
            actionPolicy: callableWith({ state: 'auto' }),
          }),
        }),
      );
      expect(mapped.updateEligibility?.blockers).toEqual([]);
      expect(mapped.updateEligibility?.updateMode).toBeUndefined();
      expect(mapped.updateEligibility?.actionPolicy).toBeUndefined();
    });
  });
});
