import { createMockResponse } from '../test/helpers.js';
import * as requestUpdate from '../updates/request-update.js';

const { mockLog, childArgs } = vi.hoisted(() => ({
  mockLog: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  childArgs: [] as unknown[],
}));

vi.mock('./component', () => ({
  init: vi.fn(() => ({ post: vi.fn() })),
}));

vi.mock('../registry', () => ({
  getState: vi.fn(() => ({ trigger: {} })),
}));

const mockGetContainer = vi.hoisted(() => vi.fn());
vi.mock('../store/container.js', () => ({
  getContainer: mockGetContainer,
}));

const mockActionsEnabled = vi.hoisted(() => vi.fn(() => true));
vi.mock('./container-update-dispatch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-update-dispatch.js')>()),
  areContainerActionsEnabled: mockActionsEnabled,
}));

vi.mock('../agent', () => ({
  getAgent: vi.fn(),
}));

vi.mock('../log', () => ({
  default: {
    child: (bindings: unknown) => {
      childArgs.push(bindings);
      return mockLog;
    },
  },
}));

import * as agent from '../agent/index.js';
import * as registry from '../registry/index.js';
import { runRemoteTrigger, runTrigger } from './trigger.js';

const ADMIN_KEY = {
  kind: 'api-key',
  keyId: 'abcdef012345',
  name: 'ci',
  scopes: ['containers:update', 'triggers:test'],
};

function setTriggers(triggers: Record<string, unknown>) {
  registry.getState.mockReturnValue({ trigger: triggers });
}

function mockAgent(runRemoteTrigger = vi.fn().mockResolvedValue(undefined)) {
  const client = { runRemoteTrigger };
  agent.getAgent.mockReturnValue(client);
  return client;
}

function warnings(): string[] {
  return mockLog.warn.mock.calls.map((call) => String(call[0]));
}

function infos(): string[] {
  return mockLog.info.mock.calls.map((call) => String(call[0]));
}

beforeEach(() => {
  mockLog.info.mockClear();
  mockLog.warn.mockClear();
  mockLog.debug.mockClear();
  mockGetContainer.mockReset();
  mockGetContainer.mockReturnValue(undefined);
  mockActionsEnabled.mockReturnValue(true);
  agent.getAgent.mockReset();
  registry.getState.mockReturnValue({ trigger: {} });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('trigger route module', () => {
  test('logs under the trigger component', () => {
    expect(childArgs).toContainEqual({ component: 'trigger' });
  });
});

describe('request body validation, local route', () => {
  function slack() {
    const trigger = {
      type: 'slack',
      name: 'default',
      trigger: vi.fn().mockResolvedValue(undefined),
    };
    setTriggers({ 'slack.default': trigger });
    return trigger;
  }

  test.each([
    [
      'an id with surrounding whitespace',
      { id: ' c1 ' },
      '"id" must not have leading or trailing whitespace',
    ],
    [
      'an agent with surrounding whitespace',
      { id: 'c1', agent: ' edge1' },
      '"agent" must not have leading or trailing whitespace',
    ],
    [
      'an operationId with surrounding whitespace',
      { id: 'c1', operationId: 'op-1 ' },
      '"operationId" must not have leading or trailing whitespace',
    ],
  ])('refuses %s with a generic 400 and logs the reason', async (_label, body, reason) => {
    const trigger = slack();
    const res = createMockResponse();

    await runTrigger({ params: { type: 'slack', name: 'default' }, body } as never, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid trigger request body',
      code: 'bad-request',
    });
    expect(trigger.trigger).not.toHaveBeenCalled();
    expect(warnings()).toContain(
      `Invalid trigger request body (type=slack, name=default, error=${reason})`,
    );
  });

  test('reports every problem in the body, not just the first', async () => {
    slack();
    const res = createMockResponse();

    await runTrigger(
      { params: { type: 'slack', name: 'default' }, body: { id: '', agent: '' } } as never,
      res,
    );

    expect(warnings()).toContain(
      'Invalid trigger request body (type=slack, name=default, error="id" is not allowed to be empty. "agent" is not allowed to be empty)',
    );
  });

  test('a missing body is a 400, not a crash', async () => {
    const trigger = slack();
    const res = createMockResponse();

    await runTrigger({ params: { type: 'slack', name: 'default' }, body: undefined } as never, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid trigger request body',
      code: 'bad-request',
    });
    expect(trigger.trigger).not.toHaveBeenCalled();
  });

  test('a body naming an agent is refused with the local trigger and remote container named', async () => {
    const trigger = slack();
    const res = createMockResponse();

    await runTrigger(
      { params: { type: 'slack', name: 'default' }, body: { id: 'c1', agent: 'edge1' } } as never,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Cannot execute local trigger slack.default on remote container edge1.c1',
      code: 'bad-request',
    });
    expect(warnings()).toContain(
      'Cannot execute local trigger slack.default on remote container edge1.c1',
    );
    expect(trigger.trigger).not.toHaveBeenCalled();
  });

  test('an unknown trigger is a 404 that names the trigger', async () => {
    const res = createMockResponse();

    await runTrigger(
      { params: { type: 'slack', name: 'missing' }, body: { id: 'c1' } } as never,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Error when running trigger slack.missing (trigger not found)',
      code: 'not-found',
    });
    expect(warnings()).toContain('No trigger found(type=slack, name=missing)');
  });
});

describe('notification simulation, local route', () => {
  function slack() {
    const trigger = {
      type: 'slack',
      name: 'default',
      trigger: vi.fn().mockResolvedValue(undefined),
    };
    setTriggers({ 'slack.default': trigger });
    return trigger;
  }

  test('keeps every field a message template reads, nested registry, digest and error ones included', async () => {
    const trigger = slack();
    const res = createMockResponse();
    const body = {
      id: 'c1',
      name: 'web',
      displayName: 'Web',
      displayIcon: 'mdi:web',
      status: 'running',
      watcher: 'local',
      updateAvailable: true,
      image: {
        id: 'img',
        registry: { name: 'hub', url: 'https://hub', lookupImage: 'l', lookupUrl: 'lu' },
        name: 'acme/web',
        tag: { value: '1.0', semver: true, tagPrecision: 'specific' },
        digest: { watch: true, value: 'sha-a', repo: 'repo' },
        architecture: 'amd64',
        os: 'linux',
        variant: 'v8',
        created: '2026-01-01',
        softwareVersion: '1.0.0',
      },
      result: {
        tag: '2.0',
        suggestedTag: '2.0',
        digest: 'sha-b',
        created: 'c',
        softwareVersion: 's',
        publishedAt: 'p',
        link: 'https://example.com',
      },
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
      error: { message: 'registry down' },
    };

    await runTrigger({ params: { type: 'slack', name: 'default' }, body } as never, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(trigger.trigger).toHaveBeenCalledWith(body);
  });

  test.each(['specific', 'floating'])('accepts the %s tag precision', async (tagPrecision) => {
    const trigger = slack();
    const res = createMockResponse();

    await runTrigger(
      {
        params: { type: 'slack', name: 'default' },
        body: { id: 'c1', image: { tag: { tagPrecision } } },
      } as never,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(trigger.trigger.mock.calls[0][0].image.tag.tagPrecision).toBe(tagPrecision);
  });

  test('refuses an unknown tag precision', async () => {
    const trigger = slack();
    const res = createMockResponse();

    await runTrigger(
      {
        params: { type: 'slack', name: 'default' },
        body: { id: 'c1', image: { tag: { tagPrecision: 'other' } } },
      } as never,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(trigger.trigger).not.toHaveBeenCalled();
  });

  test('an id over 256 characters is refused, and one at the limit is accepted', async () => {
    const trigger = slack();
    const tooLong = createMockResponse();
    await runTrigger(
      { params: { type: 'slack', name: 'default' }, body: { id: 'c'.repeat(257) } } as never,
      tooLong,
    );
    expect(tooLong.status).toHaveBeenCalledWith(400);
    expect(trigger.trigger).not.toHaveBeenCalled();

    const atLimit = createMockResponse();
    await runTrigger(
      { params: { type: 'slack', name: 'default' }, body: { id: 'c'.repeat(256) } } as never,
      atLimit,
    );
    expect(atLimit.status).toHaveBeenCalledWith(200);
  });

  test('simulation fields are not coerced and every problem is logged', async () => {
    const trigger = slack();
    const res = createMockResponse();

    await runTrigger(
      {
        params: { type: 'slack', name: 'default' },
        body: { id: 'c1', name: 5, status: 7, updateAvailable: 'true' },
      } as never,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid trigger request body',
      code: 'bad-request',
    });
    expect(trigger.trigger).not.toHaveBeenCalled();
    expect(warnings()).toContain(
      'Invalid notification simulation body (type=slack, name=default, error="name" must be a string. "status" must be a string. "updateAvailable" must be a boolean)',
    );
  });

  test('logs the trigger and container at debug level before running it', async () => {
    slack();

    await runTrigger(
      { params: { type: 'slack', name: 'default' }, body: { id: 'c1' } } as never,
      createMockResponse(),
    );

    expect(mockLog.debug).toHaveBeenCalledWith(
      'Running trigger slack.default (container={"id":"c1","updateKind":{"kind":"unknown","semverDiff":"unknown"}})',
    );
  });

  test('logs the container a notification ran for', async () => {
    slack();
    const res = createMockResponse();

    await runTrigger(
      { params: { type: 'slack', name: 'default' }, body: { id: 'c1' } } as never,
      res,
    );

    expect(infos()).toContain(
      'Trigger executed with success (type=slack, name=default, container={"id":"c1","updateKind":{"kind":"unknown","semverDiff":"unknown"}})',
    );
  });
});

describe('update triggers, local route', () => {
  test.each(['docker', 'dockercompose', 'portainer'])(
    'a %s trigger is accepted as an update and never fired directly',
    async (type) => {
      const trigger = { type, name: 'update', trigger: vi.fn() };
      setTriggers({ [`${type}.update`]: trigger });
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'web', image: { name: 'web' } });
      const spy = vi
        .spyOn(requestUpdate, 'requestContainerUpdate')
        .mockResolvedValue({ operationId: 'op-1' } as never);
      const res = createMockResponse();

      await runTrigger(
        { params: { type, name: 'update' }, body: { id: 'c1' }, principal: ADMIN_KEY } as never,
        res,
      );

      expect(spy).toHaveBeenCalledTimes(1);
      expect(trigger.trigger).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith({ operationId: 'op-1' });
      expect(infos()).toContain(`Accepted update trigger ${type}.update (container=c1)`);
    },
  );

  test('the request carries the caller operation id only when the caller sent one', async () => {
    const trigger = { type: 'docker', name: 'update', trigger: vi.fn() };
    setTriggers({ 'docker.update': trigger });
    mockGetContainer.mockReturnValue({ id: 'c1', name: 'web', image: { name: 'web' } });
    const spy = vi
      .spyOn(requestUpdate, 'requestContainerUpdate')
      .mockResolvedValue({ operationId: 'op-1' } as never);

    await runTrigger(
      { params: { type: 'docker', name: 'update' }, body: { id: 'c1' } } as never,
      createMockResponse(),
    );
    await runTrigger(
      {
        params: { type: 'docker', name: 'update' },
        body: { id: 'c1', operationId: 'mine' },
      } as never,
      createMockResponse(),
    );

    expect(Object.keys(spy.mock.calls[0][1] as object)).toEqual(['trigger']);
    expect(spy.mock.calls[1][1]).toEqual({ trigger, operationId: 'mine' });
  });

  test('a response without locals still runs the update', async () => {
    setTriggers({ 'docker.update': { type: 'docker', name: 'update', trigger: vi.fn() } });
    mockGetContainer.mockReturnValue({ id: 'c1', name: 'web', image: { name: 'web' } });
    vi.spyOn(requestUpdate, 'requestContainerUpdate').mockResolvedValue({
      operationId: 'op-1',
    } as never);
    const res = createMockResponse();
    (res as { locals?: unknown }).locals = undefined;

    await runTrigger(
      { params: { type: 'docker', name: 'update' }, body: { id: 'c1' } } as never,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(202);
  });
});

describe('remote route', () => {
  async function run(params: Record<string, string>, body: unknown, principal?: unknown) {
    const res = createMockResponse();
    await runRemoteTrigger({ params, body, ...(principal ? { principal } : {}) } as never, res);
    return res;
  }

  const params = { agent: 'edge1', type: 'slack', name: 'default' };

  test('a notification trigger still runs on an agent while container actions are disabled', async () => {
    mockActionsEnabled.mockReturnValue(false);
    const client = mockAgent();

    const res = await run(params, { id: 'c1' });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(client.runRemoteTrigger).toHaveBeenCalledTimes(1);
  });

  test('an action trigger is refused while container actions are disabled', async () => {
    mockActionsEnabled.mockReturnValue(false);
    const client = mockAgent();

    const res = await run({ ...params, type: 'docker', name: 'update' }, { id: 'c1' }, ADMIN_KEY);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(client.runRemoteTrigger).not.toHaveBeenCalled();
  });

  test('an unknown agent is a 404 naming the agent', async () => {
    const res = await run(params, { id: 'c1' });

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Agent edge1 not found', code: 'not-found' });
  });

  test.each([
    [
      'an id with whitespace',
      { id: ' c1' },
      'error="id" must not have leading or trailing whitespace',
    ],
    [
      'two problems at once',
      { id: '', operationId: '' },
      'error="id" is not allowed to be empty. "operationId" is not allowed to be empty',
    ],
  ])('%s is a generic 400 and the reason is logged', async (_label, body, reason) => {
    const client = mockAgent();

    const res = await run(params, body);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid trigger request body',
      code: 'bad-request',
    });
    expect(client.runRemoteTrigger).not.toHaveBeenCalled();
    expect(warnings()).toContain(
      `Invalid remote trigger request body (agent=edge1, type=slack, name=default, ${reason})`,
    );
  });

  test('a missing body is a 400 for a notification trigger', async () => {
    const client = mockAgent();

    const res = await run(params, undefined);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(client.runRemoteTrigger).not.toHaveBeenCalled();
  });

  test('a missing body is a 400 for a store-bound trigger too', async () => {
    const client = mockAgent();

    const res = await run({ agent: 'edge1', type: 'command', name: 'x' }, undefined, ADMIN_KEY);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid trigger request body',
      code: 'bad-request',
    });
    expect(mockGetContainer).not.toHaveBeenCalled();
    expect(client.runRemoteTrigger).not.toHaveBeenCalled();
  });

  test('a notification simulation is bounded and every problem is logged', async () => {
    const client = mockAgent();

    const res = await run(params, { id: 'c1', name: 5, status: 7, updateAvailable: 'true' });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid trigger request body',
      code: 'bad-request',
    });
    expect(client.runRemoteTrigger).not.toHaveBeenCalled();
    expect(warnings()).toContain(
      'Invalid remote notification simulation body (agent=edge1, type=slack, name=default, error="name" must be a string. "status" must be a string. "updateAvailable" must be a boolean)',
    );
  });

  test('a notification simulation id over 256 characters is refused, 256 is forwarded', async () => {
    const client = mockAgent();

    const tooLong = await run(params, { id: 'c'.repeat(257) });
    expect(tooLong.status).toHaveBeenCalledWith(400);
    expect(client.runRemoteTrigger).not.toHaveBeenCalled();

    const atLimit = await run(params, { id: 'c'.repeat(256) });
    expect(atLimit.status).toHaveBeenCalledWith(200);
  });

  test('a body naming an agent and an operation id of any length is forwarded', async () => {
    const client = mockAgent();

    const res = await run(params, { id: 'c1', agent: 'edge-agent-one', operationId: 'op-12345' });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(client.runRemoteTrigger).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c1' }),
      'slack',
      'default',
      { operationId: 'op-12345' },
    );
    expect(infos()).toContain(
      'Remote trigger executed with success (agent=edge1, type=slack, name=default, container=c1)',
    );
  });

  describe('update triggers', () => {
    function agentTrigger(type: string) {
      const trigger = {
        type,
        name: 'update',
        agent: 'edge1',
        getId: () => `edge1.${type}.update`,
        trigger: vi.fn(),
      };
      setTriggers({ [`edge1.${type}.update`]: trigger });
      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'web',
        agent: 'edge1',
        image: { name: 'web' },
      });
      return trigger;
    }

    test.each(['docker', 'dockercompose', 'portainer'])(
      'a %s trigger is accepted as an update through the agent-qualified trigger',
      async (type) => {
        const trigger = agentTrigger(type);
        const client = mockAgent();
        const spy = vi
          .spyOn(requestUpdate, 'requestContainerUpdate')
          .mockResolvedValue({ operationId: 'op-9' } as never);

        const res = await run({ agent: 'edge1', type, name: 'update' }, { id: 'c1' }, ADMIN_KEY);

        expect(spy).toHaveBeenCalledTimes(1);
        expect(client.runRemoteTrigger).not.toHaveBeenCalled();
        expect(trigger.trigger).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(202);
        expect(res.json).toHaveBeenCalledWith({ operationId: 'op-9' });
        expect(infos()).toContain(
          `Accepted remote update trigger edge1.${type}.update (container=c1, operationId=op-9)`,
        );
      },
    );

    test('the request carries the caller operation id only when the caller sent one', async () => {
      const trigger = agentTrigger('docker');
      mockAgent();
      const spy = vi
        .spyOn(requestUpdate, 'requestContainerUpdate')
        .mockResolvedValue({ operationId: 'op-9' } as never);
      const update = { agent: 'edge1', type: 'docker', name: 'update' };

      await run(update, { id: 'c1' }, ADMIN_KEY);
      await run(update, { id: 'c1', operationId: 'mine' }, ADMIN_KEY);

      expect(Object.keys(spy.mock.calls[0][1] as object)).toEqual(['trigger']);
      expect(spy.mock.calls[1][1]).toEqual({ trigger, operationId: 'mine' });
    });

    test('an unregistered agent-qualified trigger is a 404 that names it', async () => {
      agentTrigger('docker');
      mockAgent();

      const res = await run(
        { agent: 'edge1', type: 'docker', name: 'other' },
        { id: 'c1' },
        ADMIN_KEY,
      );

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Remote update trigger edge1.docker.other not found',
        code: 'not-found',
      });
    });
  });

  describe('agent failures', () => {
    function failWith(error: unknown) {
      return mockAgent(vi.fn().mockRejectedValue(error));
    }

    const genericBody = {
      error: 'Error when running remote trigger slack.default on agent edge1',
    };

    test.each([
      ['null', null],
      ['undefined', undefined],
      ['a string', 'boom'],
      ['an error with a null response', { message: 'x', response: null }],
      ['an error with a string response', { message: 'x', response: 'html' }],
      ['an error with a null payload', { message: 'x', response: { status: 502, data: null } }],
      ['an error with a string payload', { message: 'x', response: { status: 502, data: 'html' } }],
      [
        'an error with a payload and no message',
        { response: { status: 502, data: { details: {} } } },
      ],
    ])('%s gives the generic 500 and no internal detail', async (_label, error) => {
      failWith(error);

      const res = await run(params, { id: 'c1' });

      expect(res.status).toHaveBeenCalledWith(500);
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.error).toBe(genericBody.error);
    });

    test('a payload whose details are not an object drops the details', async () => {
      failWith({
        message: 'x',
        response: { status: 502, data: { error: 'upstream said no', details: 'internal trace' } },
      });

      const res = await run(params, { id: 'c1' });

      expect(res.status).toHaveBeenCalledWith(502);
      expect(res.json).toHaveBeenCalledWith({ error: 'upstream said no', code: 'bad-gateway' });
    });

    test('a payload with object details keeps them', async () => {
      failWith({
        message: 'x',
        response: { status: 409, data: { error: 'busy', details: { reason: 'locked' } } },
      });

      const res = await run(params, { id: 'c1' });

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: 'busy',
        details: { reason: 'locked' },
        code: 'conflict',
      });
    });
  });
});
