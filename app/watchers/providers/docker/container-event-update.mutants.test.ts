import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  isRecreatedContainerAlias,
  processDockerEvent,
  updateContainerFromInspect,
} from './container-event-update.js';

const ALIAS_CONTAINER_ID = 'abcdef123456aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ALIAS_NAME = '/abcdef123456_web';
const NOW_MS = Date.parse('2026-03-01T12:00:00.000Z');

function createDependencies(overrides: Record<string, unknown> = {}) {
  return {
    watchCronDebounced: vi.fn().mockResolvedValue(undefined),
    ensureRemoteAuthHeaders: vi.fn().mockResolvedValue(undefined),
    inspectContainer: vi.fn().mockResolvedValue({ Name: '/web', State: { Status: 'running' } }),
    getContainerFromStore: vi.fn().mockReturnValue({ id: 'stored' }),
    updateContainerFromInspect: vi.fn(),
    debug: vi.fn(),
    ...overrides,
  };
}

function debugMessages(dependencies: ReturnType<typeof createDependencies>) {
  return dependencies.debug.mock.calls.map(([message]) => message as string);
}

function createStoredContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'container123',
    name: 'web',
    displayName: 'Custom Web',
    status: 'running',
    health: undefined,
    image: { name: 'library/nginx' },
    labels: {},
    details: { ports: [], volumes: [], env: [] },
    ...overrides,
  } as any;
}

function createUpdateDependencies(overrides: Record<string, unknown> = {}) {
  return {
    getCustomDisplayNameFromLabels: vi.fn().mockReturnValue(undefined),
    updateContainer: vi.fn(),
    logInfo: vi.fn(),
    ...overrides,
  };
}

describe('container event update mutation pins', () => {
  describe('isRecreatedContainerAlias', () => {
    test('only matches the id prefix at the very start of the name', () => {
      expect(isRecreatedContainerAlias(ALIAS_CONTAINER_ID, 'prefix-abcdef123456_web')).toBe(false);
      expect(isRecreatedContainerAlias(ALIAS_CONTAINER_ID, 'abcdef123456_web')).toBe(true);
    });

    test('requires the alias remainder to run to the end of the name', () => {
      expect(isRecreatedContainerAlias(ALIAS_CONTAINER_ID, 'abcdef123456_web\nsecond')).toBe(false);
    });
  });

  describe('processDockerEvent id resolution', () => {
    test('uses Actor.ID when the top-level id is not a string', async () => {
      const dependencies = createDependencies();

      await processDockerEvent(
        { Action: 'start', id: 42, Actor: { ID: 'actor-id' } },
        dependencies,
      );

      expect(dependencies.inspectContainer).toHaveBeenCalledWith('actor-id');
    });

    test('uses Actor.ID when the top-level id is an empty string', async () => {
      const dependencies = createDependencies();

      await processDockerEvent(
        { Action: 'start', id: '', Actor: { ID: 'actor-id' } },
        dependencies,
      );

      expect(dependencies.inspectContainer).toHaveBeenCalledWith('actor-id');
    });

    test('treats a non-string Actor.ID as missing and schedules a refresh', async () => {
      const dependencies = createDependencies();

      await processDockerEvent({ Action: 'start', Actor: { ID: 42 } }, dependencies);

      expect(dependencies.inspectContainer).not.toHaveBeenCalled();
      expect(dependencies.watchCronDebounced).toHaveBeenCalledTimes(1);
      expect(debugMessages(dependencies)[0]).toContain('container id is missing');
    });

    test('treats an empty Actor.ID as missing and schedules a refresh', async () => {
      const dependencies = createDependencies();

      await processDockerEvent({ Action: 'start', Actor: { ID: '' } }, dependencies);

      expect(dependencies.inspectContainer).not.toHaveBeenCalled();
      expect(dependencies.watchCronDebounced).toHaveBeenCalledTimes(1);
    });

    test('treats non-object events as missing an id', async () => {
      for (const event of ['start', 7, null, undefined]) {
        const dependencies = createDependencies();

        await processDockerEvent(event, dependencies);

        expect(dependencies.inspectContainer).not.toHaveBeenCalled();
        expect(dependencies.watchCronDebounced).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('processDockerEvent action routing', () => {
    test.each(['create', 'destroy'])(
      'a %s event only schedules a refresh and never inspects',
      async (action) => {
        const dependencies = createDependencies();

        await processDockerEvent({ Action: action, id: 'container123' }, dependencies);

        expect(dependencies.watchCronDebounced).toHaveBeenCalledTimes(1);
        expect(dependencies.ensureRemoteAuthHeaders).not.toHaveBeenCalled();
        expect(dependencies.inspectContainer).not.toHaveBeenCalled();
        expect(dependencies.getContainerFromStore).not.toHaveBeenCalled();
      },
    );

    test.each(['start', 'die', '', undefined])(
      'a %j event inspects the container and updates it from the store',
      async (action) => {
        const dependencies = createDependencies();

        await processDockerEvent({ Action: action, id: 'container123' }, dependencies);

        expect(dependencies.ensureRemoteAuthHeaders).toHaveBeenCalledTimes(1);
        expect(dependencies.inspectContainer).toHaveBeenCalledWith('container123');
        expect(dependencies.updateContainerFromInspect).toHaveBeenCalledTimes(1);
        expect(dependencies.watchCronDebounced).not.toHaveBeenCalled();
      },
    );

    test('reports a failed inspect through debug without scheduling anything', async () => {
      const dependencies = createDependencies({
        inspectContainer: vi.fn().mockRejectedValue(new Error('gone')),
      });

      await processDockerEvent({ Action: 'start', id: 'container123' }, dependencies);

      expect(debugMessages(dependencies)).toEqual([
        'Unable to get container details for container id=[container123] (gone)',
      ]);
      expect(dependencies.watchCronDebounced).not.toHaveBeenCalled();
    });
  });

  describe('processDockerEvent inspect payload shapes', () => {
    test('carries on to the store lookup when inspect resolves to nothing', async () => {
      for (const inspected of [null, undefined]) {
        const dependencies = createDependencies({
          inspectContainer: vi.fn().mockResolvedValue(inspected),
        });

        await processDockerEvent({ Action: 'start', id: 'container123' }, dependencies);

        expect(dependencies.getContainerFromStore).toHaveBeenCalledWith('container123');
        expect(dependencies.updateContainerFromInspect).toHaveBeenCalledTimes(1);
        expect(debugMessages(dependencies)).toEqual([]);
      }
    });

    test('carries on to the store lookup when inspect has neither Created nor State', async () => {
      const dependencies = createDependencies({
        inspectContainer: vi.fn().mockResolvedValue({ Name: '/web' }),
      });

      await processDockerEvent({ Action: 'start', id: 'container123' }, dependencies);

      expect(dependencies.updateContainerFromInspect).toHaveBeenCalledTimes(1);
      expect(debugMessages(dependencies)).toEqual([]);
    });

    test('does not treat a name that merely contains an id-like segment after a slash as an alias', async () => {
      const dependencies = createDependencies({
        inspectContainer: vi.fn().mockResolvedValue({
          Name: 'ab/cdef123456_web',
          Created: NOW_MS,
        }),
      });

      await processDockerEvent({ Action: 'start', id: ALIAS_CONTAINER_ID }, dependencies);

      expect(dependencies.getContainerFromStore).toHaveBeenCalledWith(ALIAS_CONTAINER_ID);
      expect(dependencies.updateContainerFromInspect).toHaveBeenCalledTimes(1);
    });

    test('schedules a refresh when the container is not in the store', async () => {
      const dependencies = createDependencies({
        getContainerFromStore: vi.fn().mockReturnValue(undefined),
      });

      await processDockerEvent({ Action: 'start', id: 'container123' }, dependencies);

      expect(dependencies.watchCronDebounced).toHaveBeenCalledTimes(1);
      expect(dependencies.updateContainerFromInspect).not.toHaveBeenCalled();
    });
  });

  describe('recreated alias transient window', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW_MS);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function runAlias(inspect: Record<string, unknown>) {
      const dependencies = createDependencies({
        inspectContainer: vi.fn().mockResolvedValue({ Name: ALIAS_NAME, ...inspect }),
      });
      await processDockerEvent({ Action: 'start', id: ALIAS_CONTAINER_ID }, dependencies);
      return dependencies;
    }

    function expectTransient(dependencies: ReturnType<typeof createDependencies>) {
      expect(debugMessages(dependencies).join('\n')).toContain('Skipping transient');
      expect(dependencies.watchCronDebounced).toHaveBeenCalledTimes(1);
      expect(dependencies.getContainerFromStore).not.toHaveBeenCalled();
    }

    function expectPersisted(dependencies: ReturnType<typeof createDependencies>) {
      expect(debugMessages(dependencies).join('\n')).toContain('persisted beyond transient window');
      expect(dependencies.watchCronDebounced).toHaveBeenCalledTimes(1);
      expect(dependencies.getContainerFromStore).not.toHaveBeenCalled();
    }

    test('treats an alias created exactly now as transient', async () => {
      expectTransient(await runAlias({ Created: NOW_MS }));
    });

    test('treats an alias created exactly 30 seconds ago as still transient', async () => {
      expectTransient(await runAlias({ Created: NOW_MS - 30_000 }));
    });

    test('treats an alias created 30.001 seconds ago as persisted', async () => {
      expectPersisted(await runAlias({ Created: NOW_MS - 30_001 }));
    });

    test('treats an alias with no usable timestamp as persisted', async () => {
      expectPersisted(await runAlias({}));
    });

    test('reads a millisecond epoch of exactly 1e12 as milliseconds', async () => {
      vi.setSystemTime(1_000_000_001_000);

      expectTransient(await runAlias({ Created: 1_000_000_000_000 }));
    });

    test('reads a small numeric epoch as seconds', async () => {
      vi.setSystemTime(1_700_000_010_000);

      expectTransient(await runAlias({ Created: 1_700_000_000 }));
    });

    test('reads an ISO Created string', async () => {
      expectTransient(await runAlias({ Created: new Date(NOW_MS - 5_000).toISOString() }));
    });

    test('falls back to State.StartedAt when Created is zero', async () => {
      expectTransient(
        await runAlias({
          Created: 0,
          State: { StartedAt: new Date(NOW_MS - 1_000).toISOString() },
        }),
      );
    });

    test('falls back to State.StartedAt when Created is negative', async () => {
      expectTransient(
        await runAlias({
          Created: -5,
          State: { StartedAt: new Date(NOW_MS - 1_000).toISOString() },
        }),
      );
    });

    test('falls back to State.StartedAt when Created is an unparseable string or empty', async () => {
      const startedAt = new Date(NOW_MS - 1_000).toISOString();

      expectTransient(await runAlias({ Created: 'not a date', State: { StartedAt: startedAt } }));
      expectTransient(await runAlias({ Created: '', State: { StartedAt: startedAt } }));
    });

    test('ignores a non-numeric, non-string Created', async () => {
      expectPersisted(await runAlias({ Created: { nested: true } }));
    });
  });

  describe('updateContainerFromInspect', () => {
    test('persists a status change on its own', () => {
      const container = createStoredContainer({ status: 'running' });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        { Name: '/web', State: { Status: 'exited' } },
        dependencies,
      );

      expect(dependencies.updateContainer).toHaveBeenCalledTimes(1);
      expect(dependencies.updateContainer).toHaveBeenCalledWith('container123', {
        status: 'exited',
      });
      expect(dependencies.logInfo).toHaveBeenCalledWith('Status changed from running to exited');
    });

    test('persists a health change on its own', () => {
      const container = createStoredContainer({ health: 'healthy' });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        { Name: '/web', State: { Status: 'running', Health: { Status: 'unhealthy' } } },
        dependencies,
      );

      expect(dependencies.updateContainer).toHaveBeenCalledTimes(1);
      expect(dependencies.updateContainer).toHaveBeenCalledWith('container123', {
        health: 'unhealthy',
      });
    });

    test('clears the health of a container that no longer has a health check', () => {
      const container = createStoredContainer({ health: 'healthy' });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        { Name: '/web', State: { Status: 'running' } },
        dependencies,
      );

      const [, patch] = dependencies.updateContainer.mock.calls[0];
      expect(patch).toStrictEqual({ health: undefined });
    });

    test('persists changed runtime details on their own', () => {
      const container = createStoredContainer();
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        {
          Name: '/web',
          State: { Status: 'running' },
          Config: { Env: ['MODE=prod'] },
          NetworkSettings: { Ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }] } },
          Mounts: [{ Source: '/data', Destination: '/app', RW: true }],
        },
        dependencies,
      );

      const expectedDetails = {
        ports: ['0.0.0.0:8080->80/tcp'],
        volumes: ['/data:/app'],
        env: [{ key: 'MODE', value: 'prod' }],
      };
      expect(dependencies.updateContainer).toHaveBeenCalledTimes(1);
      expect(dependencies.updateContainer).toHaveBeenCalledWith('container123', {
        details: expectedDetails,
      });
      expect(container.details).toStrictEqual(expectedDetails);
    });

    test('does not rewrite details when only a sensitive env value changed', () => {
      const container = createStoredContainer({
        details: {
          ports: [],
          volumes: [],
          env: [{ key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true }],
        },
      });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        {
          Name: '/web',
          State: { Status: 'running' },
          Config: { Env: ['DB_PASSWORD=placeholder-value'] },
        },
        dependencies,
      );

      expect(dependencies.updateContainer).not.toHaveBeenCalled();
    });

    test('persists a rename on its own', () => {
      const container = createStoredContainer({ name: 'old', displayName: 'Custom Web' });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        { Name: '/new', State: { Status: 'running' } },
        dependencies,
      );

      expect(dependencies.updateContainer).toHaveBeenCalledTimes(1);
      expect(dependencies.updateContainer).toHaveBeenCalledWith('container123', { name: 'new' });
    });

    test('keeps a slash that is not the leading one in the container name', () => {
      const container = createStoredContainer({ name: 'old', displayName: 'Custom Web' });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        { Name: 'team/web', State: { Status: 'running' } },
        dependencies,
      );

      expect(dependencies.updateContainer).toHaveBeenCalledWith('container123', {
        name: 'team/web',
      });
    });

    test('strips only the leading slash', () => {
      const container = createStoredContainer({ name: 'old', displayName: 'Custom Web' });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        { Name: '/team/web', State: { Status: 'running' } },
        dependencies,
      );

      expect(dependencies.updateContainer).toHaveBeenCalledWith('container123', {
        name: 'team/web',
      });
    });

    test('does not rename to a placeholder when inspect carries no name', () => {
      const container = createStoredContainer();
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(container, { State: { Status: 'running' } }, dependencies);

      expect(container.name).toBe('web');
      expect(dependencies.updateContainer).not.toHaveBeenCalled();
    });

    test('ignores a custom display name that is only whitespace', () => {
      const container = createStoredContainer();
      const dependencies = createUpdateDependencies({
        getCustomDisplayNameFromLabels: vi.fn().mockReturnValue('   '),
      });

      updateContainerFromInspect(
        container,
        { Name: '/web', State: { Status: 'running' } },
        dependencies,
      );

      expect(container.displayName).toBe('Custom Web');
      expect(dependencies.updateContainer).not.toHaveBeenCalled();
    });

    test('applies a real custom display name from labels', () => {
      const container = createStoredContainer();
      const dependencies = createUpdateDependencies({
        getCustomDisplayNameFromLabels: vi.fn().mockReturnValue('Shiny'),
      });

      updateContainerFromInspect(
        container,
        { Name: '/web', State: { Status: 'running' } },
        dependencies,
      );

      expect(dependencies.updateContainer).toHaveBeenCalledWith('container123', {
        displayName: 'Shiny',
      });
    });

    test('follows a rename in the display name when it still tracked the old name', () => {
      const container = createStoredContainer({ name: 'old', displayName: 'old' });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        { Name: '/new', State: { Status: 'running' } },
        dependencies,
      );

      expect(dependencies.updateContainer).toHaveBeenCalledWith('container123', {
        name: 'new',
        displayName: 'new',
      });
    });

    test('derives a display name from the container name when the image is missing', () => {
      const container = createStoredContainer({
        name: 'old',
        displayName: undefined,
        image: undefined,
      });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        { Name: '/new', State: { Status: 'running' } },
        dependencies,
      );

      expect(dependencies.updateContainer).toHaveBeenCalledWith('container123', {
        name: 'new',
        displayName: 'new',
      });
    });

    test('patches only the label-derived fields that actually changed', () => {
      const container = createStoredContainer({ labels: { 'dd.watch': 'true' } });
      const applyDerivedLabelFieldsToContainer = vi.fn((target: any) => {
        target.tagFamily = 'loose';
      });
      const dependencies = createUpdateDependencies({ applyDerivedLabelFieldsToContainer });

      updateContainerFromInspect(
        container,
        {
          Name: '/web',
          State: { Status: 'running' },
          Config: { Labels: { 'dd.watch': 'true', 'dd.tag.family': 'loose' } },
        },
        dependencies,
      );

      const patch = dependencies.updateContainer.mock.calls[0][1];
      expect(Object.keys(patch).sort()).toEqual(['labels', 'tagFamily']);
      expect(patch.tagFamily).toBe('loose');
    });

    test('does not write a patch for label-derived fields the hook left alone', () => {
      const container = createStoredContainer({
        labels: { 'dd.watch': 'true' },
        includeTags: '^v',
      });
      const dependencies = createUpdateDependencies({
        applyDerivedLabelFieldsToContainer: vi.fn(),
      });

      updateContainerFromInspect(
        container,
        {
          Name: '/web',
          State: { Status: 'running' },
          Config: { Labels: { 'dd.watch': 'false' } },
        },
        dependencies,
      );

      const patch = dependencies.updateContainer.mock.calls[0][1];
      expect(Object.keys(patch)).toEqual(['labels']);
    });

    test('detects a label change when the key count matches but a value differs', () => {
      const container = createStoredContainer({ labels: { a: '1' } });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        { Name: '/web', State: { Status: 'running' }, Config: { Labels: { a: '2' } } },
        dependencies,
      );

      expect(dependencies.updateContainer).toHaveBeenCalledWith('container123', {
        labels: { a: '2' },
      });
    });

    test('detects a label change when the key count differs', () => {
      const container = createStoredContainer({ labels: { a: '1' } });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        {
          Name: '/web',
          State: { Status: 'running' },
          Config: { Labels: { a: '1', b: '2' } },
        },
        dependencies,
      );

      expect(dependencies.updateContainer).toHaveBeenCalledWith('container123', {
        labels: { a: '1', b: '2' },
      });
    });

    test('writes nothing when status, health, name, labels and details are unchanged', () => {
      const container = createStoredContainer({ labels: { a: '1' } });
      const dependencies = createUpdateDependencies();

      updateContainerFromInspect(
        container,
        { Name: '/web', State: { Status: 'running' }, Config: { Labels: { a: '1' } } },
        dependencies,
      );

      expect(dependencies.updateContainer).not.toHaveBeenCalled();
    });
  });
});
