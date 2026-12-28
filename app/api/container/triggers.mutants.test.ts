import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createMockResponse } from '../../test/helpers.js';
import * as requestUpdate from '../../updates/request-update.js';
import { createTriggerHandlers } from './triggers.js';

const mockActionsEnabled = vi.hoisted(() => vi.fn(() => true));
vi.mock('../container-update-dispatch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../container-update-dispatch.js')>()),
  areContainerActionsEnabled: mockActionsEnabled,
}));

function createTrigger(overrides: Record<string, unknown> = {}) {
  const trigger = {
    id: 'slack.notify',
    type: 'slack',
    name: 'notify',
    configuration: {},
    trigger: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return { getId: () => trigger.id as string, ...trigger };
}

function createHarness(
  options: {
    container?: Record<string, unknown>;
    triggerMap?: Record<string, Record<string, unknown>>;
    mapComponentsToList?: (components: Record<string, unknown>) => unknown[];
  } = {},
) {
  const container = options.container ?? { id: 'c1' };
  const triggerMap = options.triggerMap ?? {};

  const storeContainer = { getContainer: vi.fn(() => container) };
  const deps = {
    storeContainer,
    mapComponentsToList: vi.fn(
      options.mapComponentsToList ?? ((components) => Object.values(components)),
    ),
    getTriggers: vi.fn(() => triggerMap),
    Trigger: {
      parseIncludeOrIncludeTriggerString: vi.fn((value: string) => {
        const [idPart, thresholdPart] = value.split(':');
        return { id: idPart.trim(), threshold: thresholdPart?.trim() || 'all' };
      }),
      doesReferenceMatchId: vi.fn(
        (reference: string, triggerId: string) =>
          `${reference}`.toLowerCase() === `${triggerId}`.toLowerCase(),
      ),
    },
    sanitizeLogParam: vi.fn((value: unknown) => `${value}`),
    getErrorMessage: vi.fn((error: unknown) =>
      error instanceof Error ? error.message : `${error}`,
    ),
    log: { info: vi.fn(), warn: vi.fn() },
  };
  return { container, storeContainer, deps, handlers: createTriggerHandlers(deps as never) };
}

async function callGetContainerTriggers(handlers: ReturnType<typeof createTriggerHandlers>) {
  const res = createMockResponse();
  await handlers.getContainerTriggers({ params: { id: 'c1' } } as any, res as any);
  return res;
}

async function callRunTrigger(
  handlers: ReturnType<typeof createTriggerHandlers>,
  params: Record<string, string>,
) {
  const res = createMockResponse();
  await handlers.runTrigger({ params } as any, res as any);
  return res;
}

describe('api/container/triggers mutation guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockActionsEnabled.mockReturnValue(true);
  });

  describe('label scope', () => {
    test('an exclude list drops a trigger when any entry, not every entry, matches', async () => {
      const harness = createHarness({
        container: { id: 'c1', notificationTriggerExclude: 'discord.other,slack.notify' },
        triggerMap: { 'slack.notify': createTrigger() },
      });

      const res = await callGetContainerTriggers(harness.handlers);
      const payload = res.json.mock.calls[0][0];

      expect(payload.data).toEqual([]);
      expect(payload.unassociatedTriggers).toEqual([
        {
          id: 'slack.notify',
          type: 'slack',
          name: 'notify',
          agent: undefined,
          reason: 'labelScope',
        },
      ]);
    });

    test('action triggers honour the action include and exclude lists', async () => {
      const excluded = createHarness({
        container: { id: 'c1', actionTriggerExclude: 'docker.update' },
        triggerMap: {
          'docker.update': createTrigger({ id: 'docker.update', type: 'docker', name: 'update' }),
        },
      });
      const excludedPayload = (await callGetContainerTriggers(excluded.handlers)).json.mock
        .calls[0][0];
      expect(excludedPayload.data).toEqual([]);
      expect(excludedPayload.unassociatedTriggers).toEqual([
        {
          id: 'docker.update',
          type: 'docker',
          name: 'update',
          agent: undefined,
          reason: 'labelScope',
        },
      ]);

      const notIncluded = createHarness({
        container: { id: 'c1', actionTriggerInclude: 'dockercompose.recreate' },
        triggerMap: {
          'docker.update': createTrigger({ id: 'docker.update', type: 'docker', name: 'update' }),
        },
      });
      const notIncludedPayload = (await callGetContainerTriggers(notIncluded.handlers)).json.mock
        .calls[0][0];
      expect(notIncludedPayload.data).toEqual([]);
      expect(notIncludedPayload.unassociatedTriggers).toHaveLength(1);
    });

    test('notification triggers ignore the action include and exclude lists', async () => {
      const harness = createHarness({
        container: { id: 'c1', actionTriggerExclude: 'slack.notify' },
        triggerMap: { 'slack.notify': createTrigger() },
      });

      const payload = (await callGetContainerTriggers(harness.handlers)).json.mock.calls[0][0];

      expect(payload.data).toEqual([expect.objectContaining({ id: 'slack.notify' })]);
      expect(payload.unassociatedTriggers).toEqual([]);
    });
  });

  describe('trigger identity when the listed component has no id', () => {
    const withoutId = (components: Record<string, any>) =>
      Object.values(components).map(
        ({ id: _id, trigger: _trigger, agent: _agent, ...rest }) => rest,
      );

    test('the runtime component found under type.name decides agent ownership', async () => {
      const harness = createHarness({
        container: { id: 'c1' },
        triggerMap: {
          'slack.notify': createTrigger({ agent: 'agent-2' }),
        },
        mapComponentsToList: withoutId,
      });

      const payload = (await callGetContainerTriggers(harness.handlers)).json.mock.calls[0][0];

      expect(payload.data).toEqual([]);
      expect(payload.unassociatedTriggers).toEqual([
        {
          id: 'slack.notify',
          type: 'slack',
          name: 'notify',
          agent: undefined,
          reason: 'agentOwnership',
        },
      ]);
    });

    test('the runtime component found under type.name supplies the configured auto mode', async () => {
      const harness = createHarness({
        container: { id: 'c1' },
        triggerMap: {
          'docker.update': createTrigger({
            id: 'docker.update',
            type: 'docker',
            name: 'update',
            configuration: { auto: 'none' },
          }),
        },
        mapComponentsToList: (components) =>
          withoutId(components as Record<string, any>).map((component) => ({
            ...component,
            configuration: {},
          })),
      });

      const payload = (await callGetContainerTriggers(harness.handlers)).json.mock.calls[0][0];

      expect(payload.data).toEqual([expect.objectContaining({ resolvedState: 'manual' })]);
    });

    test('an agent-prefixed id is looked up as given, not rebuilt from type and name', async () => {
      const harness = createHarness({
        container: { id: 'c1', agent: 'edge' },
        triggerMap: {
          'edge.docker.update': createTrigger({
            id: 'edge.docker.update',
            agent: 'edge',
            type: 'docker',
            name: 'update',
            configuration: { auto: 'none' },
          }),
        },
        mapComponentsToList: (components) =>
          Object.values(components as Record<string, any>).map((component) => ({
            id: component.id,
            agent: component.agent,
            type: component.type,
            name: component.name,
            configuration: {},
          })),
      });

      const payload = (await callGetContainerTriggers(harness.handlers)).json.mock.calls[0][0];

      expect(payload.data).toEqual([
        expect.objectContaining({ id: 'edge.docker.update', resolvedState: 'manual' }),
      ]);
    });
  });

  describe('running a trigger against a remote container', () => {
    test.each(['docker', 'dockercompose', 'portainer'])(
      'refuses a local %s trigger',
      async (triggerType) => {
        const harness = createHarness({ container: { id: 'c1', agent: 'agent-1' } });

        const res = await callRunTrigger(harness.handlers, {
          id: 'c1',
          triggerType,
          triggerName: 'update',
        });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: `Cannot execute local ${triggerType} trigger on remote container agent-1.c1`,
          code: 'bad-request',
        });
        expect(harness.deps.getTriggers).not.toHaveBeenCalled();
      },
    );

    test('lets an agent-qualified docker trigger through to the lookup', async () => {
      const harness = createHarness({ container: { id: 'c1', agent: 'agent-1' } });

      const res = await callRunTrigger(harness.handlers, {
        id: 'c1',
        triggerAgent: 'agent-1',
        triggerType: 'docker',
        triggerName: 'update',
      });

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Trigger not found', code: 'not-found' });
    });
  });

  describe('run logging', () => {
    test('logs an accepted update trigger with its type, name and container', async () => {
      vi.spyOn(requestUpdate, 'requestContainerUpdate').mockResolvedValue({
        operationId: 'op-1',
      } as never);
      const harness = createHarness({
        container: { id: 'c1' },
        triggerMap: {
          'docker.update': createTrigger({ id: 'docker.update', type: 'docker', name: 'update' }),
        },
      });

      const res = await callRunTrigger(harness.handlers, {
        id: 'c1',
        triggerType: 'docker',
        triggerName: 'update',
      });

      expect(res.status).toHaveBeenCalledWith(202);
      expect(harness.deps.log.info).toHaveBeenCalledWith(
        'Accepted update trigger (type=docker, name=update, container={"id":"c1"})',
      );
    });

    test('logs a successful notification trigger with its type, name and container', async () => {
      const harness = createHarness({
        container: { id: 'c1' },
        triggerMap: { 'slack.notify': createTrigger() },
      });

      const res = await callRunTrigger(harness.handlers, {
        id: 'c1',
        triggerType: 'slack',
        triggerName: 'notify',
      });

      expect(res.status).toHaveBeenCalledWith(200);
      expect(harness.deps.log.info).toHaveBeenCalledWith(
        'Trigger executed with success (type=slack, name=notify, container={"id":"c1"})',
      );
    });
  });
});
