import { describe, expect, test, vi } from 'vitest';
import {
  hasUrlCredentials,
  isGitlabPipelineVariableKey,
  projectLabelOwnedForApi,
  redactContainerRuntimeEnv,
  redactRuntimeDetailsForStorage,
  resolveContainerRegistryAuth,
  resolveCurrentImageSignatureReference,
} from './shared.js';

describe('api/container/shared mutation guards', () => {
  describe('isGitlabPipelineVariableKey', () => {
    test.each([
      ['DD_NOTIFICATION_GITLABPIPELINE_DEPLOY_VARIABLES_REGISTRY_PASSWORD', true],
      ['dd_notification_gitlabpipeline_deploy_variables_x', true],
      // "variables" right after the provider is the trigger name, not the collection
      ['DD_NOTIFICATION_GITLABPIPELINE_VARIABLES_FOO', false],
      // a trigger named "variables" with its own collection after it
      ['DD_NOTIFICATION_GITLABPIPELINE_VARIABLES_VARIABLES_FOO', true],
      // nothing after the collection marker is not a variable
      ['DD_NOTIFICATION_GITLABPIPELINE_DEPLOY_VARIABLES', false],
      // the marker must be a whole segment of the key
      ['DD_NOTIFICATION_GITLABPIPELINE_DEPLOY_FOO_BAR', false],
      ['DD_NOTIFICATION_SLACK_DEPLOY_VARIABLES_FOO', false],
    ])('%s -> %s', (key, expected) => {
      expect(isGitlabPipelineVariableKey(key)).toBe(expected);
    });

    test('a trailing underscore does not make an empty variable name', () => {
      expect(isGitlabPipelineVariableKey('dd_notification_gitlabpipeline_deploy_variables_')).toBe(
        false,
      );
    });

    test('empty segments do not count towards the position of the collection marker', () => {
      expect(isGitlabPipelineVariableKey('dd_notification_gitlabpipeline__variables_foo')).toBe(
        false,
      );
    });
  });

  describe('hasUrlCredentials', () => {
    test('a password without a username is a credential', () => {
      expect(hasUrlCredentials('https://:s3cret@registry.example.com/path')).toBe(true);
    });

    test('a username without a password is a credential', () => {
      expect(hasUrlCredentials('https://user@registry.example.com/path')).toBe(true);
    });

    test('a plain url has none', () => {
      expect(hasUrlCredentials('https://registry.example.com/path')).toBe(false);
    });

    test('a value that cannot be parsed as a url has none', () => {
      expect(hasUrlCredentials('http://[invalid')).toBe(false);
      expect(hasUrlCredentials(42)).toBe(false);
    });
  });

  describe('redactRuntimeDetailsForStorage', () => {
    test.each([null, undefined, '', 0, 'text'])('returns %j unchanged', (value) => {
      expect(redactRuntimeDetailsForStorage(value)).toBe(value);
    });

    test('returns details without an env array as the same object', () => {
      const details = { ports: [] };
      expect(redactRuntimeDetailsForStorage(details)).toBe(details);
    });

    test('drops env entries that are not objects with a string key, including null', () => {
      const result = redactRuntimeDetailsForStorage({
        env: [null, undefined, 'KEY=v', 42, { value: 'no-key' }, { key: 'OK', value: 'v' }],
      });
      expect(result).toStrictEqual({ env: [{ key: 'OK', value: 'v' }] });
    });
  });

  describe('redactContainerRuntimeEnv', () => {
    test.each([null, undefined, 'text', 7])('returns %j unchanged', (value) => {
      expect(redactContainerRuntimeEnv(value)).toBe(value);
    });

    test('returns a container without details as the same object', () => {
      const container = { id: 'c1' };
      expect(redactContainerRuntimeEnv(container)).toBe(container);
    });

    test('classifies env entries and keeps non-sensitive values', () => {
      const result = redactContainerRuntimeEnv({
        id: 'c1',
        details: {
          env: [
            { key: 'DB_PASSWORD', value: 'hunter2' },
            { key: 'MODE', value: 'prod' },
          ],
        },
      });
      expect(result.details.env).toStrictEqual([
        { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
        { key: 'MODE', value: 'prod', sensitive: false },
      ]);
    });

    test('keeps resultChanged as a writable, configurable, non-enumerable function', () => {
      const resultChanged = vi.fn();
      const container = { id: 'c1', details: { env: [] } };
      Object.defineProperty(container, 'resultChanged', {
        value: resultChanged,
        enumerable: false,
        writable: true,
        configurable: true,
      });

      const result = redactContainerRuntimeEnv(container);
      const descriptor = Object.getOwnPropertyDescriptor(result, 'resultChanged');
      expect(descriptor).toStrictEqual({
        value: resultChanged,
        enumerable: false,
        writable: true,
        configurable: true,
      });
      expect(Object.keys(result)).not.toContain('resultChanged');
    });

    test('does not add resultChanged when the source has none', () => {
      const result = redactContainerRuntimeEnv({ id: 'c1', details: { env: [] } });
      expect(Object.hasOwn(result, 'resultChanged')).toBe(false);
    });
  });

  describe('projectLabelOwnedForApi', () => {
    test.each([null, undefined, 'text', 3])('returns %j unchanged', (value) => {
      expect(projectLabelOwnedForApi(value)).toBe(value);
    });

    test('returns a container with no label-owned state as the same object', () => {
      const container = { id: 'c1' };
      expect(projectLabelOwnedForApi(container)).toBe(container);
    });

    test('exposes only the sources of the label-owned state', () => {
      const result = projectLabelOwnedForApi({
        id: 'c1',
        labelOwned: { sources: { skipTags: 'label' }, declared: { skipTags: ['x'] } },
      });
      expect(result).toStrictEqual({ id: 'c1', labelOwnedSources: { skipTags: 'label' } });
    });
  });

  describe('resolveContainerRegistryAuth', () => {
    const container: any = {
      id: 'c1',
      image: {
        registry: { name: 'hub', url: 'https://registry-1.docker.io/v2' },
        name: 'library/nginx',
        tag: { value: '1' },
      },
    };
    const deps = () => ({
      log: { warn: vi.fn() },
      sanitizeLogParam: (value: unknown) => `${value}`,
    });

    test('returns undefined without a warning when no registry component is registered', async () => {
      const d = deps();
      await expect(resolveContainerRegistryAuth(container, {}, d)).resolves.toBeUndefined();
      expect(d.log.warn).not.toHaveBeenCalled();
    });

    test('returns undefined without a warning when the component has no getAuthPull', async () => {
      const d = deps();
      await expect(
        resolveContainerRegistryAuth(container, { hub: { match: () => true } }, d),
      ).resolves.toBeUndefined();
      expect(d.log.warn).not.toHaveBeenCalled();
    });

    test('hands over the credential when the component serves the image registry', async () => {
      const d = deps();
      const getAuthPull = vi.fn(async () => ({ username: 'u', password: 'p' }));
      await expect(
        resolveContainerRegistryAuth(container, { hub: { getAuthPull, match: () => true } }, d),
      ).resolves.toStrictEqual({ username: 'u', password: 'p' });
      expect(getAuthPull).toHaveBeenCalledWith({ registryUrl: container.image.registry.url });
      expect(d.log.warn).not.toHaveBeenCalled();
    });

    test('scans anonymously when the component does not serve the image registry', async () => {
      const d = deps();
      const getAuthPull = vi.fn(async () => ({ username: 'u', password: 'p' }));
      await expect(
        resolveContainerRegistryAuth(container, { hub: { getAuthPull, match: () => false } }, d),
      ).resolves.toBeUndefined();
      expect(getAuthPull).not.toHaveBeenCalled();
      expect(d.log.warn).toHaveBeenCalledWith(
        'Registry "hub" does not serve the image registry for container c1; scanning without registry credentials',
      );
    });
  });

  describe('resolveCurrentImageSignatureReference', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const getName = (_container: unknown, tagOverride?: string) => `ref:${tagOverride}`;
    const build = (name: string, repoDigest: string): any => ({
      image: {
        name,
        registry: { url: 'https://reg.io/v2' },
        digest: { repoDigests: [repoDigest] },
      },
    });

    test.each([
      ['matches a one-letter repository name', 'a', 'a', `ref:${digest}`],
      ['removes only a leading library/ from the name', 'company/nginx', 'nginx', undefined],
    ])('%s', (_case, name, repository, expected) => {
      const container = build(name, `${repository}@${digest}`);
      expect(resolveCurrentImageSignatureReference(container, getName)).toBe(expected);
    });

    test('has no reference for a container without an image', () => {
      expect(resolveCurrentImageSignatureReference({ id: 'c1' } as any, getName)).toBeUndefined();
    });
  });
});
