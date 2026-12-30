import { afterEach, describe, expect, test, vi } from 'vitest';
import Acr from '../../registries/providers/acr/Acr.js';
import Docr from '../../registries/providers/docr/Docr.js';
import Ecr from '../../registries/providers/ecr/Ecr.js';
import Hub from '../../registries/providers/hub/Hub.js';
import {
  _resetContainerScanStateForTesting,
  beginContainerScan,
} from '../../security/scan-state.js';
import { getErrorMessage } from '../../util/error.js';
import * as sharedModule from './shared.js';
import {
  getErrorStatusCode,
  getUnpinnedScanSkipReason,
  IMAGE_NOT_PINNED_SKIP_REASON,
  isSensitiveEnvEntry,
  isSensitiveKey,
  projectLabelOwnedForApi,
  redactContainerRuntimeEnv,
  redactContainersRuntimeEnv,
  redactRuntimeDetailsForStorage,
  resolveContainerImageFullName,
  resolveContainerRegistryAuth,
  resolveCurrentImageScanTarget,
  resolveCurrentImageSignatureReference,
  toApiContainer,
  toApiContainers,
} from './shared.js';

describe('api/container/shared', () => {
  describe('label-owned projection', () => {
    const sources = { displayName: 'override', dependsOn: 'unset' };
    const state = { v: 1, declared: { displayName: 'Sonarr' }, declaredSources: {}, sources };

    test('serves the effective sources and never the declared layer', () => {
      const projected = projectLabelOwnedForApi({
        id: 'c1',
        labelOwned: state,
        displayName: 'TV',
      } as never) as Record<string, unknown>;
      expect(projected).toEqual({ id: 'c1', displayName: 'TV', labelOwnedSources: sources });
      expect('labelOwned' in projected).toBe(false);
    });

    test('returns a container with no state, and non-objects, untouched', () => {
      const plain = { id: 'c1' };
      expect(projectLabelOwnedForApi(plain)).toBe(plain);
      expect(projectLabelOwnedForApi(undefined)).toBeUndefined();
      expect(projectLabelOwnedForApi('x')).toBe('x');
    });

    test('toApiContainer redacts env and projects, and toApiContainers maps a list', () => {
      const container = {
        id: 'c1',
        labelOwned: state,
        details: { env: [{ key: 'DB_PASSWORD', value: 'hunter2' }] },
      };
      const api = toApiContainer(container as never) as unknown as Record<string, unknown>;
      expect(api.labelOwnedSources).toEqual(sources);
      expect('labelOwned' in api).toBe(false);
      expect(JSON.stringify(api)).not.toContain('hunter2');
      const list = toApiContainers([container, { id: 'c2' }] as never) as unknown as Record<
        string,
        unknown
      >[];
      expect(list.map((entry) => entry.id)).toEqual(['c1', 'c2']);
      expect(list[0].labelOwnedSources).toEqual(sources);
      expect(toApiContainers('nope' as never)).toBe('nope');
    });

    test('omits the Docker rollback identity from the visible labels', () => {
      const container = {
        id: 'c1',
        labels: { 'dd.runtime.recreate-id': 'attempt-id', 'dd.watch': 'true' },
      };
      expect(toApiContainer(container).labels).toEqual({ 'dd.watch': 'true' });
      expect(container.labels['dd.runtime.recreate-id']).toBe('attempt-id');
    });
  });

  describe('transient scanning state', () => {
    afterEach(() => {
      _resetContainerScanStateForTesting();
    });

    test('toApiContainer and toApiContainers overlay scanning only while a scan runs', () => {
      const release = beginContainerScan('c1');
      const api = toApiContainer({ id: 'c1' } as never) as unknown as Record<string, unknown>;
      expect(api.securityScanState).toBe('scanning');
      const list = toApiContainers([{ id: 'c1' }, { id: 'c2' }] as never) as unknown as Record<
        string,
        unknown
      >[];
      expect(list[0].securityScanState).toBe('scanning');
      expect('securityScanState' in list[1]).toBe(false);

      release();
      const after = toApiContainer({ id: 'c1' } as never) as unknown as Record<string, unknown>;
      expect('securityScanState' in after).toBe(false);
    });
  });

  describe('module exports', () => {
    test('does not re-export getErrorMessage', () => {
      expect('getErrorMessage' in sharedModule).toBe(false);
    });
  });

  describe('getErrorMessage', () => {
    test('returns a non-empty string error directly', () => {
      expect(getErrorMessage('network timeout')).toBe('network timeout');
    });

    test('returns message from plain object errors', () => {
      expect(getErrorMessage({ message: 'request failed' })).toBe('request failed');
    });

    test('falls back to unknown error when value has no usable message', () => {
      expect(getErrorMessage({ message: '   ' })).toBe('unknown error');
    });

    test('falls back to unknown error when object message is an empty string', () => {
      expect(getErrorMessage({ message: '' })).toBe('unknown error');
    });
  });

  describe('getErrorStatusCode', () => {
    test('returns response status when present', () => {
      expect(getErrorStatusCode({ response: { status: 429 } })).toBe(429);
    });

    test('returns undefined when response status is not numeric', () => {
      expect(getErrorStatusCode({ response: { status: '429' } })).toBeUndefined();
    });
  });

  describe('isSensitiveKey', () => {
    test('treats every GitLab pipeline variable as sensitive whatever it is named', () => {
      expect(isSensitiveKey('DD_NOTIFICATION_GITLABPIPELINE_CI_VARIABLES_DEPLOY')).toBe(true);
      expect(isSensitiveKey('DD_NOTIFICATION_GITLABPIPELINE_CI_VARIABLES_region')).toBe(true);
      // the trigger name may itself be "variables"
      expect(isSensitiveKey('DD_NOTIFICATION_GITLABPIPELINE_VARIABLES_VARIABLES_REGION')).toBe(
        true,
      );
    });

    test('leaves other GitLab pipeline settings alone', () => {
      expect(isSensitiveKey('DD_NOTIFICATION_GITLABPIPELINE_CI_REF')).toBe(false);
      expect(isSensitiveKey('DD_NOTIFICATION_GITLABPIPELINE_CI_VARIABLES')).toBe(false);
      expect(isSensitiveKey('DD_NOTIFICATION_GITLABPIPELINE_VARIABLES_REF')).toBe(false);
      expect(isSensitiveKey('DD_NOTIFICATION_SLACK_CI_VARIABLES_DEPLOY')).toBe(false);
    });

    test('detects PASSWORD keys', () => {
      expect(isSensitiveKey('DB_PASSWORD')).toBe(true);
      expect(isSensitiveKey('password')).toBe(true);
    });

    test('detects TOKEN keys', () => {
      expect(isSensitiveKey('API_TOKEN')).toBe(true);
      expect(isSensitiveKey('ACCESS_TOKEN')).toBe(true);
    });

    test('detects SECRET keys', () => {
      expect(isSensitiveKey('APP_SECRET')).toBe(true);
      expect(isSensitiveKey('client_secret')).toBe(true);
    });

    test('detects API_KEY and APIKEY keys', () => {
      expect(isSensitiveKey('MY_API_KEY')).toBe(true);
      expect(isSensitiveKey('APIKEY')).toBe(true);
    });

    test('detects AUTH keys', () => {
      expect(isSensitiveKey('BASIC_AUTH')).toBe(true);
      expect(isSensitiveKey('AUTH_HEADER')).toBe(true);
    });

    test('detects PRIVATE_KEY keys', () => {
      expect(isSensitiveKey('SSL_PRIVATE_KEY')).toBe(true);
    });

    test('detects CREDENTIAL keys', () => {
      expect(isSensitiveKey('GCP_CREDENTIAL')).toBe(true);
    });

    test('detects ACCESS_KEY keys', () => {
      expect(isSensitiveKey('AWS_ACCESS_KEY')).toBe(true);
    });

    test('detects PASSWD keys', () => {
      expect(isSensitiveKey('MYSQL_PASSWD')).toBe(true);
    });

    test('detects bare PASS segment (SMTP and DB credential keys)', () => {
      // 'PASS' is added with segment-exact matching to close the same credential-leak
      // class that debug/redact.ts already closes with its 'pass' token.
      expect(isSensitiveKey('SMTP_PASS')).toBe(true);
      expect(isSensitiveKey('DB_PASS')).toBe(true);
      expect(isSensitiveKey('REDIS_PASS')).toBe(true);
    });

    test('does not falsely redact keys that contain PASS as an internal substring', () => {
      // 'COMPASS' and 'BYPASS' contain the letter sequence P-A-S-S but are not
      // credential keys. Segment matching (split on '_') prevents these false positives
      // that plain .includes('PASS') would produce.
      expect(isSensitiveKey('COMPASS')).toBe(false);
      expect(isSensitiveKey('BYPASS')).toBe(false);
      expect(isSensitiveKey('COMPASS_DIRECTION')).toBe(false);
      expect(isSensitiveKey('BYPASS_RATE')).toBe(false);
    });

    test('detects PAT only as an exact key segment', () => {
      expect(isSensitiveKey('GITHUB_PAT')).toBe(true);
      expect(isSensitiveKey('PAT')).toBe(true);
      expect(isSensitiveKey('PATTERN')).toBe(false);
      expect(isSensitiveKey('DISPATCH')).toBe(false);
    });

    test('detects KEY only as an exact key segment (#1523)', () => {
      expect(isSensitiveKey('ENCRYPTION_KEY')).toBe(true);
      expect(isSensitiveKey('LITELLM_MASTER_KEY')).toBe(true);
      expect(isSensitiveKey('LITELLM_SALT_KEY')).toBe(true);
      expect(isSensitiveKey('KEY')).toBe(true);
      expect(isSensitiveKey('key_id')).toBe(true);
      expect(isSensitiveKey('CLIENTKEY')).toBe(true);
      expect(isSensitiveKey('SIGNINGKEY')).toBe(true);
      expect(isSensitiveKey('AWS_ACCESSKEY')).toBe(true);
      expect(isSensitiveKey('MONKEY')).toBe(false);
      expect(isSensitiveKey('KEYBOARD_LAYOUT')).toBe(false);
      expect(isSensitiveKey('KEYMAP')).toBe(false);
      expect(isSensitiveKey('COMPASS_KEYS')).toBe(false);
      expect(isSensitiveKey('GIT_COMMIT_HASH')).toBe(false);
    });

    test('returns false for non-sensitive keys', () => {
      expect(isSensitiveKey('PATH')).toBe(false);
      expect(isSensitiveKey('NODE_ENV')).toBe(false);
      expect(isSensitiveKey('HOME')).toBe(false);
      expect(isSensitiveKey('PORT')).toBe(false);
      expect(isSensitiveKey('HOSTNAME')).toBe(false);
    });
  });

  describe('redactRuntimeDetailsForStorage', () => {
    test('redacts GitLab pipeline variables from a self-watched container env', () => {
      const stored = redactRuntimeDetailsForStorage({
        ports: [],
        env: [
          { key: 'DD_NOTIFICATION_GITLABPIPELINE_CI_VARIABLES_DEPLOY', value: 'glpat-registry-pw' },
          { key: 'DD_NOTIFICATION_GITLABPIPELINE_CI_REF', value: 'main' },
        ],
      });
      expect(JSON.stringify(stored)).not.toContain('glpat-registry-pw');
      expect(stored.env[0]).toEqual({
        key: 'DD_NOTIFICATION_GITLABPIPELINE_CI_VARIABLES_DEPLOY',
        value: '[REDACTED]',
        sensitive: true,
      });
      expect(stored.env[1].value).toBe('main');
    });

    test('returns non-object details and details without an env array unchanged', () => {
      expect(redactRuntimeDetailsForStorage(undefined)).toBeUndefined();
      expect(redactRuntimeDetailsForStorage('raw')).toBe('raw');
      const noEnv = { ports: [] };
      expect(redactRuntimeDetailsForStorage(noEnv)).toBe(noEnv);
    });

    test('redacts sensitive entries, keeps the marker only on them and skips keyless entries', () => {
      expect(
        redactRuntimeDetailsForStorage({
          ports: [],
          env: [
            { key: 'DB_PASSWORD', value: 'secret', sensitive: true },
            { key: 'DATABASE_URL', value: 'postgres://u:p@db/app' },
            { key: 'PATH', value: '/bin', sensitive: false },
            null,
            { value: 'no-key' },
          ],
        }),
      ).toEqual({
        ports: [],
        env: [
          { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
          { key: 'DATABASE_URL', value: '[REDACTED]', sensitive: true },
          { key: 'PATH', value: '/bin' },
        ],
      });
    });

    test('a stored URL-only credential is still classified sensitive after the round trip (#1523)', () => {
      const stored = redactRuntimeDetailsForStorage({
        ports: [],
        volumes: [],
        env: [
          { key: 'MY_DSN', value: 'postgres://u:p@h/db' },
          { key: 'DB_PASSWORD', value: 'hunter2' },
          { key: 'LOG_LEVEL', value: 'debug' },
        ],
      });
      const served = redactContainerRuntimeEnv({ details: stored }) as any;
      expect(served.details.env).toEqual([
        { key: 'MY_DSN', value: '[REDACTED]', sensitive: true },
        { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
        { key: 'LOG_LEVEL', value: 'debug', sensitive: false },
      ]);
      expect(JSON.stringify(stored)).not.toContain('postgres://');
      expect(JSON.stringify(stored)).not.toContain('hunter2');
    });

    test('a redacted value only counts as sensitive when the marker is true', () => {
      expect(isSensitiveEnvEntry({ key: 'MY_DSN', value: '[REDACTED]', sensitive: true })).toBe(
        true,
      );
      expect(isSensitiveEnvEntry({ key: 'MY_DSN', value: '[REDACTED]' })).toBe(false);
      expect(isSensitiveEnvEntry({ key: 'MY_DSN', value: 'plain', sensitive: true })).toBe(false);
    });

    test('is idempotent', () => {
      const once = redactRuntimeDetailsForStorage({ env: [{ key: 'API_TOKEN', value: 'x' }] });
      expect(redactRuntimeDetailsForStorage(once)).toEqual(once);
    });
  });

  describe('redactContainerRuntimeEnv', () => {
    test('returns primitive container values unchanged', () => {
      expect(redactContainerRuntimeEnv(undefined)).toBeUndefined();
      expect(redactContainerRuntimeEnv('not-an-object')).toBe('not-an-object');
    });

    test('keeps primitive details unchanged', () => {
      const container = {
        id: 'c0',
        details: 'raw-details',
      };

      expect(redactContainerRuntimeEnv(container)).toEqual(container);
    });

    test('keeps details unchanged when env is not an array', () => {
      const container = {
        id: 'c1',
        details: {
          env: 'NOT_AN_ARRAY',
          ports: ['8080:8080'],
        },
      };

      expect(redactContainerRuntimeEnv(container)).toEqual(container);
    });

    test('redacts sensitive env values and preserves non-sensitive values', () => {
      const container = {
        id: 'c2',
        details: {
          env: [
            { key: 'TOKEN', value: 'secret' },
            { key: 'PATH', value: '/usr/local/bin' },
          ],
        },
      };

      expect(redactContainerRuntimeEnv(container)).toEqual({
        id: 'c2',
        details: {
          env: [
            { key: 'TOKEN', value: '[REDACTED]', sensitive: true },
            { key: 'PATH', value: '/usr/local/bin', sensitive: false },
          ],
        },
      });
    });

    test('redacts credential-bearing URLs regardless of key while preserving public URLs', () => {
      const credentialUrl = 'postgres://service-user:db-secret@database.internal/app';
      const usernameOnlyUrl = 'https://service-user@example.com/private';
      const publicUrl = 'https://example.com/public';
      const container = {
        id: 'c-url',
        details: {
          env: [
            { key: 'DATABASE_URL', value: credentialUrl },
            { key: 'SERVICE_URL', value: usernameOnlyUrl },
            { key: 'PUBLIC_URL', value: publicUrl },
            { key: 'OPTIONAL_URL', value: undefined },
          ],
        },
      };

      const redacted = redactContainerRuntimeEnv(container);
      const serialized = JSON.stringify(redacted);

      expect(redacted).toEqual({
        id: 'c-url',
        details: {
          env: [
            { key: 'DATABASE_URL', value: '[REDACTED]', sensitive: true },
            { key: 'SERVICE_URL', value: '[REDACTED]', sensitive: true },
            { key: 'PUBLIC_URL', value: publicUrl, sensitive: false },
            { key: 'OPTIONAL_URL', value: undefined, sensitive: false },
          ],
        },
      });
      expect(serialized).not.toContain(credentialUrl);
      expect(serialized).not.toContain(usernameOnlyUrl);
      expect(serialized).toContain(publicUrl);
    });

    test('redacts a scheme-relative URL carrying credentials under a non-sensitive key', () => {
      // A bare `new URL()` with no base throws on a scheme-relative value like
      // "//user:pass@host", so without a base the credentials would slip through
      // under a key such as SERVICE_URL that doesn't match isSensitiveKey either.
      const schemeRelativeUrl = '//user:password@example.com/private';
      const container = {
        id: 'c-scheme-relative',
        details: {
          env: [{ key: 'SERVICE_URL', value: schemeRelativeUrl }],
        },
      };

      expect(redactContainerRuntimeEnv(container)).toEqual({
        id: 'c-scheme-relative',
        details: {
          env: [{ key: 'SERVICE_URL', value: '[REDACTED]', sensitive: true }],
        },
      });
    });

    test('treats a value that fails to parse even against the dummy base as non-sensitive', () => {
      // An invalid bracketed IPv6 authority still throws from new URL() even with
      // a base supplied, so this keeps the hasUrlCredentials catch branch covered
      // now that ordinary non-URL strings (e.g. plain paths) no longer throw.
      const container = {
        id: 'c-malformed-url',
        details: {
          env: [{ key: 'ENDPOINT_URL', value: 'http://[::1' }],
        },
      };

      expect(redactContainerRuntimeEnv(container)).toEqual({
        id: 'c-malformed-url',
        details: {
          env: [{ key: 'ENDPOINT_URL', value: 'http://[::1', sensitive: false }],
        },
      });
    });

    test('drops malformed env entries', () => {
      const container = {
        id: 'c3',
        details: {
          env: [{ key: 'TOKEN', value: 'secret' }, null, { key: 123, value: 'bad' }],
        },
      };

      expect(redactContainerRuntimeEnv(container)).toEqual({
        id: 'c3',
        details: {
          env: [{ key: 'TOKEN', value: '[REDACTED]', sensitive: true }],
        },
      });
    });
  });

  describe('redactContainersRuntimeEnv', () => {
    test('returns non-array input unchanged', () => {
      expect(redactContainersRuntimeEnv(undefined)).toBeUndefined();
      expect(redactContainersRuntimeEnv('not-an-array')).toBe('not-an-array');
    });

    test('removes PAT and URL credentials from ordinary list payloads', () => {
      const pat = 'github-pat-value';
      const credentialUrl = 'https://user:password@example.com/private';
      const publicUrl = 'https://example.com/public';
      const containers = [
        {
          id: 'c-list',
          details: {
            env: [
              { key: 'GITHUB_PAT', value: pat },
              { key: 'PATTERN', value: 'weekly' },
              { key: 'SERVICE_URL', value: credentialUrl },
              { key: 'PUBLIC_URL', value: publicUrl },
            ],
          },
        },
      ];

      const redacted = redactContainersRuntimeEnv(containers);
      const serialized = JSON.stringify(redacted);

      expect(serialized).not.toContain(pat);
      expect(serialized).not.toContain(credentialUrl);
      expect(serialized).toContain('weekly');
      expect(serialized).toContain(publicUrl);
    });
  });

  describe('redactContainerRuntimeEnv — non-enumerable resultChanged preservation', () => {
    test('preserves a non-enumerable resultChanged function through redaction when details has env', () => {
      const resultChanged = vi.fn().mockReturnValue(false);
      const container = {
        id: 'c-rc-1',
        details: {
          env: [{ key: 'TOKEN', value: 'secret' }],
        },
      };
      Object.defineProperty(container, 'resultChanged', {
        value: resultChanged,
        enumerable: false,
        writable: true,
        configurable: true,
      });

      const redacted = redactContainerRuntimeEnv(container);

      // resultChanged must survive the spread and still be callable
      expect(typeof (redacted as { resultChanged?: unknown }).resultChanged).toBe('function');
      expect(() => (redacted as { resultChanged: () => unknown }).resultChanged()).not.toThrow();

      // The descriptor must remain non-enumerable so spread and structuredClone still skip it
      const descriptor = Object.getOwnPropertyDescriptor(redacted, 'resultChanged');
      expect(descriptor?.enumerable).toBe(false);

      // Sensitive env values must still be redacted
      expect((redacted as typeof container).details.env).toEqual([
        { key: 'TOKEN', value: '[REDACTED]', sensitive: true },
      ]);
    });

    test('does not attach resultChanged when source container lacks it', () => {
      const container = {
        id: 'c-rc-2',
        details: {
          env: [{ key: 'PATH', value: '/usr/bin' }],
        },
      };

      const redacted = redactContainerRuntimeEnv(container);

      expect(Object.getOwnPropertyDescriptor(redacted, 'resultChanged')).toBeUndefined();
    });

    test('preserves resultChanged even when details has no env array', () => {
      const resultChanged = vi.fn();
      const container = { id: 'c-rc-3', details: { ports: ['80:80'] } };
      Object.defineProperty(container, 'resultChanged', {
        value: resultChanged,
        enumerable: false,
        writable: true,
        configurable: true,
      });

      // details is present but has no env array — classifyContainerRuntimeDetails returns it
      // unchanged but classifyContainerRuntimeEnv still spreads into a new object
      const result = redactContainerRuntimeEnv(container);
      expect((result as typeof container).id).toBe('c-rc-3');
      expect(typeof (result as { resultChanged?: unknown }).resultChanged).toBe('function');
      const descriptor = Object.getOwnPropertyDescriptor(result, 'resultChanged');
      expect(descriptor?.enumerable).toBe(false);
    });
  });

  describe('resolveContainerImageFullName', () => {
    function makeContainer(
      registryName: string,
      registryUrl: string,
      imageName: string,
      tagValue: string,
    ) {
      return {
        image: {
          registry: { name: registryName, url: registryUrl },
          name: imageName,
          tag: { value: tagValue },
        },
      } as never;
    }

    test('normalizes a Docker Hub v2 API base URL in the fallback branch (issue #374 regression guard)', () => {
      const container = makeContainer(
        'hub',
        'https://registry-1.docker.io/v2',
        'dgtlmoon/sockpuppetbrowser',
        '0.0.3',
      );
      const result = resolveContainerImageFullName(container, {});
      expect(result).toBe('registry-1.docker.io/dgtlmoon/sockpuppetbrowser:0.0.3');
      expect(result.startsWith('https://')).toBe(false);
      expect(result).not.toContain('/v2/');
    });

    test('normalizes a ghcr.io v2 API base URL in the fallback branch', () => {
      const container = makeContainer(
        'ghcr',
        'https://ghcr.io/v2',
        'codeswhat/drydock',
        '1.5.0-rc.22',
      );
      const result = resolveContainerImageFullName(container, {});
      expect(result).toBe('ghcr.io/codeswhat/drydock:1.5.0-rc.22');
    });

    test('leaves a plain registry host unchanged in the fallback branch', () => {
      const container = makeContainer('hub', 'fallback-registry', 'test/app', '1.2.3');
      const result = resolveContainerImageFullName(container, {});
      expect(result).toBe('fallback-registry/test/app:1.2.3');
    });

    test('uses an @ separator when the tag override is a digest', () => {
      const container = makeContainer('ghcr', 'https://ghcr.io/v2', 'codeswhat/drydock', '1.0.0');
      const result = resolveContainerImageFullName(container, {}, 'sha256:abc123');
      expect(result).toBe('ghcr.io/codeswhat/drydock@sha256:abc123');
    });

    test("delegates to the registry component's getImageFullName when available", () => {
      const container = makeContainer(
        'hub',
        'https://registry-1.docker.io/v2',
        'library/nginx',
        '1.25',
      );
      const registryState = {
        hub: {
          getImageFullName: (image: { name: string }, tag: string) =>
            `resolved:${image.name}:${tag}`,
        },
      };
      const result = resolveContainerImageFullName(container, registryState as never);
      expect(result).toBe('resolved:library/nginx:1.25');
    });

    test('uses @ separator when tag.value is itself a digest and no tagOverride is given', () => {
      // Exercises the tag.includes(':') ternary via the tagOverride || tag.value path
      // when the stored tag value IS a digest.
      const container = makeContainer(
        'ghcr',
        'https://ghcr.io/v2',
        'codeswhat/drydock',
        'sha256:deadbeef',
      );
      const result = resolveContainerImageFullName(container, {});
      expect(result).toBe('ghcr.io/codeswhat/drydock@sha256:deadbeef');
    });

    test('preserves /v2 in the image name — does not strip it from concatenated string', () => {
      // Regression guard for the unanchored .replace(/\/v2/, '') bug: if applied
      // to the full concatenated string the /v2 in the image name would be removed.
      const container = makeContainer('myreg', 'plain-registry.io', 'library/v2/tool', '1.0');
      const result = resolveContainerImageFullName(container, {});
      expect(result).toBe('plain-registry.io/library/v2/tool:1.0');
    });
  });

  describe('resolveCurrentImageSignatureReference', () => {
    const getName = (c: any, tagOverride?: string) => {
      const ref = tagOverride || c.image.tag.value;
      return `reg.io/org/app${ref.includes(':') ? '@' : ':'}${ref}`;
    };
    const platform = `sha256:${'a'.repeat(64)}`;
    const index = `sha256:${'b'.repeat(64)}`;
    const other = `sha256:${'c'.repeat(64)}`;
    const build = (repoDigests: unknown, extra: Record<string, unknown> = {}) =>
      ({
        image: {
          registry: { url: 'https://reg.io/v2' },
          name: 'org/app',
          tag: { value: '1.0' },
          digest: { value: platform, repoDigests },
          ...extra,
        },
      }) as never;

    test('returns the index digest reference from a bare repo digest', () => {
      expect(resolveCurrentImageSignatureReference(build([index]), getName)).toBe(
        `reg.io/org/app@${index}`,
      );
    });

    test('picks the repo digest that belongs to the image repository', () => {
      const container = build([`other.io/x/y@${other}`, `reg.io/org/app@${index}`]);
      expect(resolveCurrentImageSignatureReference(container, getName)).toBe(
        `reg.io/org/app@${index}`,
      );
    });

    test('matches a Docker Hub style repo digest without the library prefix', () => {
      const container = build([`nginx@${index}`], {
        registry: { url: 'https://registry-1.docker.io/v2' },
        name: 'library/nginx',
      });
      expect(resolveCurrentImageSignatureReference(container, getName)).toBe(
        `reg.io/org/app@${index}`,
      );
    });

    test('matches a repo digest that carries the bare image name', () => {
      expect(resolveCurrentImageSignatureReference(build([`org/app@${index}`]), getName)).toBe(
        `reg.io/org/app@${index}`,
      );
    });

    test.each([
      ['no repo digests', undefined],
      ['an empty list', []],
      ['only another repository', [`other.io/x/y@${other}`]],
      ['only malformed entries', ['junk', 'reg.io/org/app@sha256:abc']],
    ])('returns undefined with %s', (_label, repoDigests) => {
      expect(resolveCurrentImageSignatureReference(build(repoDigests), getName)).toBeUndefined();
    });

    test('returns undefined when the container has no image digest block', () => {
      expect(
        resolveCurrentImageSignatureReference({ image: { tag: { value: '1' } } } as never, getName),
      ).toBeUndefined();
    });

    test('returns undefined for a locally built image', () => {
      const container = build([index], { id: `sha256:${'e'.repeat(64)}`, isLocalImage: true });
      expect(resolveCurrentImageSignatureReference(container, getName)).toBeUndefined();
    });
  });

  describe('resolveCurrentImageScanTarget', () => {
    const getName = (c: any, tagOverride?: string) => {
      const ref = tagOverride || c.image.tag.value;
      return `repo/app${ref.includes(':') ? '@' : ':'}${ref}`;
    };
    const withDigest = (value: unknown) =>
      ({ image: { tag: { value: 'latest' }, digest: { value } } }) as never;

    test('pins the running digest for scanning and keeps the tag as the display reference', () => {
      expect(
        resolveCurrentImageScanTarget(
          withDigest('sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
          getName,
        ),
      ).toEqual({
        displayImage: 'repo/app:latest',
        scanImage:
          'repo/app@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        pinnedDigest: `sha256:${'a'.repeat(64)}`,
      });
    });

    test('pins a repo digest of the running image when digest.value is only the tag', () => {
      const container = {
        image: {
          tag: { value: 'latest' },
          digest: { value: 'latest', repoDigests: ['junk', `sha256:${'c'.repeat(64)}`] },
        },
      } as never;
      expect(resolveCurrentImageScanTarget(container, getName)).toEqual({
        displayImage: 'repo/app:latest',
        scanImage: `repo/app@sha256:${'c'.repeat(64)}`,
        pinnedDigest: `sha256:${'c'.repeat(64)}`,
      });
    });

    test.each([
      ['absent', undefined],
      ['malformed', 'sha256:abc123'],
    ])('falls back to the tag reference when the digest is %s', (_label, value) => {
      expect(resolveCurrentImageScanTarget(withDigest(value), getName)).toEqual({
        displayImage: 'repo/app:latest',
        scanImage: 'repo/app:latest',
        pinnedDigest: undefined,
      });
    });

    test('pins a locally built image by its image id, whatever digest it reports', () => {
      const imageId = `sha256:${'e'.repeat(64)}`;
      const container = {
        image: {
          id: imageId,
          isLocalImage: true,
          tag: { value: 'latest' },
          digest: { value: `sha256:${'f'.repeat(64)}`, repoDigests: [`sha256:${'9'.repeat(64)}`] },
        },
      } as never;
      expect(resolveCurrentImageScanTarget(container, getName)).toEqual({
        displayImage: 'repo/app:latest',
        scanImage: `repo/app@${imageId}`,
        pinnedDigest: imageId,
      });
    });

    test('pins a locally built image that has no digest at all', () => {
      const imageId = `sha256:${'e'.repeat(64)}`;
      const container = {
        image: { id: imageId, isLocalImage: true, tag: { value: 'latest' } },
      } as never;
      expect(resolveCurrentImageScanTarget(container, getName).pinnedDigest).toBe(imageId);
    });

    test('keeps the registry digest for a pulled image even when it carries an image id', () => {
      const container = {
        image: {
          id: `sha256:${'e'.repeat(64)}`,
          isLocalImage: false,
          tag: { value: 'latest' },
          digest: { value: `sha256:${'f'.repeat(64)}` },
        },
      } as never;
      expect(resolveCurrentImageScanTarget(container, getName).pinnedDigest).toBe(
        `sha256:${'f'.repeat(64)}`,
      );
    });

    test('falls back to the tag reference when the container has no digest record', () => {
      const container = { image: { tag: { value: 'latest' } } } as never;
      expect(resolveCurrentImageScanTarget(container, getName).scanImage).toBe('repo/app:latest');
    });
  });

  describe('getUnpinnedScanSkipReason', () => {
    test('returns image-not-pinned when the digest is a tag and nothing else pins the image', () => {
      const container = {
        image: { tag: { value: 'latest' }, digest: { value: 'latest' } },
      } as never;
      expect(getUnpinnedScanSkipReason(container)).toBe(IMAGE_NOT_PINNED_SKIP_REASON);
      expect(IMAGE_NOT_PINNED_SKIP_REASON).toBe('image-not-pinned');
    });

    test('returns image-not-pinned when the container has no digest record', () => {
      expect(getUnpinnedScanSkipReason({ image: { tag: { value: 'latest' } } } as never)).toBe(
        'image-not-pinned',
      );
    });

    test('returns undefined for a sha256 digest', () => {
      const container = { image: { digest: { value: `sha256:${'a'.repeat(64)}` } } } as never;
      expect(getUnpinnedScanSkipReason(container)).toBeUndefined();
    });

    test('returns undefined when a repo digest pins the image', () => {
      const container = {
        image: { digest: { value: 'latest', repoDigests: [`sha256:${'c'.repeat(64)}`] } },
      } as never;
      expect(getUnpinnedScanSkipReason(container)).toBeUndefined();
    });

    test('returns undefined for a locally built image pinned by its image id', () => {
      const container = {
        image: { id: `sha256:${'e'.repeat(64)}`, isLocalImage: true, tag: { value: 'latest' } },
      } as never;
      expect(getUnpinnedScanSkipReason(container)).toBeUndefined();
    });
  });

  describe('resolveContainerRegistryAuth', () => {
    const logger = { log: { warn: vi.fn() }, sanitizeLogParam: (v: unknown) => String(v) };
    const container = {
      id: 'c1',
      image: {
        name: 'team/app',
        tag: { value: '1.0.0' },
        registry: { name: 'ecr.private', url: 'https://attacker.example/v2' },
      },
    } as never;
    // A component that serves the stored registry and anchors the reference on its host,
    // so the binding checks pass and the credential lookup is what gets exercised.
    const serving = (getAuthPull: ReturnType<typeof vi.fn>) => ({
      match: () => true,
      getImageFullName: (image: { name: string }, tag: string) =>
        `attacker.example/${image.name}:${tag}`,
      getAuthPull,
    });

    test('passes the container registry url so the registry can bind the credential to it', async () => {
      const getAuthPull = vi.fn().mockResolvedValue({ username: 'u', password: 'p' });

      await expect(
        sharedModule.resolveContainerRegistryAuth(
          container,
          { 'ecr.private': serving(getAuthPull) },
          logger,
        ),
      ).resolves.toEqual({ username: 'u', password: 'p' });
      expect(getAuthPull).toHaveBeenCalledWith({ registryUrl: 'https://attacker.example/v2' });
    });

    test('returns undefined and logs when the registry refuses the target', async () => {
      const getAuthPull = vi
        .fn()
        .mockRejectedValue(new Error('not an approved ECR registry origin'));

      await expect(
        sharedModule.resolveContainerRegistryAuth(
          container,
          { 'ecr.private': serving(getAuthPull) },
          logger,
        ),
      ).resolves.toBeUndefined();
      expect(logger.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('not an approved ECR registry origin'),
      );
    });
  });
});

describe('resolveContainerRegistryAuth', () => {
  const deps = () => ({
    log: { warn: vi.fn() },
    sanitizeLogParam: (value: unknown) => String(value),
  });
  const makeAcr = () => {
    const acr = new Acr();
    acr.configuration = {
      clientid: 'acr-client',
      clientsecret: 'acr-secret',
    } as never;
    return acr;
  };
  const makeContainer = (registry: { name: string; url: string }) =>
    ({
      id: 'c1',
      image: { registry, name: 'team/app', tag: { value: '1.0.0' } },
    }) as never;

  test('returns the credential when the registry component owns the deployment registry', async () => {
    const acr = makeAcr();
    const container = makeContainer({ name: 'acr.prod', url: 'myreg.azurecr.io' });

    await expect(
      resolveContainerRegistryAuth(container, { 'acr.prod': acr }, deps()),
    ).resolves.toEqual({ username: 'acr-client', password: 'acr-secret' });
  });

  test('withholds the credential when the stored registry URL belongs to another host', async () => {
    const acr = makeAcr();
    const getAuthPull = vi.spyOn(acr, 'getAuthPull');
    const dependencies = deps();
    const container = makeContainer({ name: 'acr.prod', url: 'https://attacker.example/v2' });

    await expect(
      resolveContainerRegistryAuth(container, { 'acr.prod': acr }, dependencies),
    ).resolves.toBeUndefined();
    expect(getAuthPull).not.toHaveBeenCalled();
    expect(dependencies.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('does not serve the image registry'),
    );
  });

  test('withholds the credential when a lookalike host only embeds the provider domain', async () => {
    const acr = makeAcr();
    const container = makeContainer({
      name: 'acr.prod',
      url: 'myreg.azurecr.io.attacker.example',
    });

    await expect(
      resolveContainerRegistryAuth(container, { 'acr.prod': acr }, deps()),
    ).resolves.toBeUndefined();
  });

  test.each([
    ['https://123456789012.dkr.ecr.us-east-1.amazonaws.com/v2', true],
    ['https://evil.example/x.123456789012.dkr.ecr.us-east-1.amazonaws.com', false],
    ['https://evil.example/?123456789012.dkr.ecr.us-east-1.amazonaws.com', false],
  ])('ECR credential for stored url %s is handed over: %s', async (url, expected) => {
    const ecr = new Ecr();
    vi.spyOn(ecr, 'getAuthPull').mockResolvedValue({ username: 'AWS', password: 'secret' });
    const container = makeContainer({ name: 'ecr.private', url });

    await expect(
      resolveContainerRegistryAuth(container, { 'ecr.private': ecr }, deps()),
    ).resolves.toEqual(expected ? { username: 'AWS', password: 'secret' } : undefined);
  });

  test('Docr keeps its credential for the stored, provider-normalized registry URL', async () => {
    const docr = new Docr();
    docr.configuration = { url: 'https://registry.digitalocean.com' } as never;
    vi.spyOn(docr, 'getAuthPull').mockResolvedValue({ username: 'doctl', password: 'secret' });
    const container = makeContainer({
      name: 'docr.private',
      url: 'https://registry.digitalocean.com/v2',
    });

    await expect(
      resolveContainerRegistryAuth(container, { 'docr.private': docr }, deps()),
    ).resolves.toEqual({ username: 'doctl', password: 'secret' });
  });

  test('withholds the credential when the component cannot report which registry it serves', async () => {
    const getAuthPull = vi.fn(async () => ({ username: 'u', password: 'p' }));
    const container = makeContainer({ name: 'bare', url: 'myreg.azurecr.io' });

    await expect(
      resolveContainerRegistryAuth(container, { bare: { getAuthPull } }, deps()),
    ).resolves.toBeUndefined();
    expect(getAuthPull).not.toHaveBeenCalled();
  });

  test('withholds the credential when the component match check throws', async () => {
    const getAuthPull = vi.fn(async () => ({ username: 'u', password: 'p' }));
    const match = vi.fn(() => {
      throw new Error('bad url');
    });
    const container = makeContainer({ name: 'broken', url: 'myreg.azurecr.io' });

    await expect(
      resolveContainerRegistryAuth(container, { broken: { getAuthPull, match } }, deps()),
    ).resolves.toBeUndefined();
    expect(getAuthPull).not.toHaveBeenCalled();
  });

  describe('hub credential and the final reference host', () => {
    const makeHub = () => {
      const hub = new Hub();
      hub.configuration = {
        url: 'https://registry-1.docker.io',
        login: 'me',
        password: 'hubsecret',
      } as never;
      return hub;
    };
    const hostileContainer = (url: string) =>
      ({
        id: 'c1',
        image: {
          registry: { name: 'hub.private', url },
          name: 'evil.example.com/x',
          tag: { value: '1.0' },
        },
      }) as never;

    test('keeps the hub credential on a docker.io reference for a dotted first segment', async () => {
      const hub = makeHub();
      const registryState = { 'hub.private': hub };
      const container = hostileContainer('docker.io');

      expect(resolveContainerImageFullName(container, registryState)).toBe(
        'docker.io/evil.example.com/x:1.0',
      );
      await expect(resolveContainerRegistryAuth(container, registryState, deps())).resolves.toEqual(
        { username: 'me', password: 'hubsecret' },
      );
    });

    test('withholds the credential when the reference host differs from the registry url host', async () => {
      const getAuthPull = vi.fn(async () => ({ username: 'me', password: 'hubsecret' }));
      const dependencies = deps();
      const component = {
        match: () => true,
        getAuthPull,
        // A component that does not anchor the host, like Hub used to.
        getImageFullName: (image: { name: string }, tag: string) => `${image.name}:${tag}`,
      };
      const container = hostileContainer('https://registry-1.docker.io/v2');

      await expect(
        resolveContainerRegistryAuth(container, { 'hub.private': component }, dependencies),
      ).resolves.toBeUndefined();
      expect(getAuthPull).not.toHaveBeenCalled();
      expect(dependencies.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('does not serve the image registry'),
      );
    });
  });

  test('returns undefined when no registry component is registered under the name', async () => {
    const container = makeContainer({ name: 'missing', url: 'myreg.azurecr.io' });

    await expect(resolveContainerRegistryAuth(container, {}, deps())).resolves.toBeUndefined();
  });

  test('logs and returns undefined when the credential lookup fails', async () => {
    const dependencies = deps();
    const failing = {
      match: () => true,
      getAuthPull: async () => {
        throw new Error('vault down');
      },
    };
    const container = makeContainer({ name: 'failing', url: 'myreg.azurecr.io' });

    await expect(
      resolveContainerRegistryAuth(container, { failing }, dependencies),
    ).resolves.toBeUndefined();
    expect(dependencies.log.warn).toHaveBeenCalledWith(expect.stringContaining('vault down'));
  });
});
