import Component from '../../registry/Component.js';
import { ddEnvVars } from '../index.js';
import { validateConfiguration } from './validate.js';

// Pins candidate isolation, bare provider values and odd thrown values that Stryker flagged as unverified.

describe('validateConfiguration survivors', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([
    ['registry', 'DD_REGISTRY_HUB', 'sometoken'],
    ['authentication', 'DD_AUTH_BASIC', 'sometoken'],
  ])(
    'a bare %s provider value is skipped rather than read as one instance per character',
    async (_kind, key, value) => {
      const result = await validateConfiguration({ [key]: value });

      expect(result.errors).toEqual([]);
    },
  );

  test('validates an agent with its fixed provider and the configured instance name', async () => {
    const validate = vi.spyOn(Component.prototype, 'validateConfiguration');
    const result = await validateConfiguration({
      DD_AGENT_NODE1_HOST: 'http://10.0.0.1:3000',
      DD_AGENT_NODE1_SECRET: 'shared-secret',
    });

    expect(result.errors).toEqual([]);
    expect(validate.mock.contexts).toContainEqual(
      expect.objectContaining({ kind: 'agent', type: 'dd', name: 'node1' }),
    );
  });

  test('live ddEnvVars entries never leak into the candidate being validated', async () => {
    const snapshot = { ...ddEnvVars };
    ddEnvVars.DD_SERVER_PORT = 'not-a-port';
    try {
      const result = await validateConfiguration({});

      expect(result.errors).toEqual([]);
      expect(ddEnvVars.DD_SERVER_PORT).toBe('not-a-port');
    } finally {
      for (const key of Object.keys(ddEnvVars)) delete ddEnvVars[key];
      Object.assign(ddEnvVars, snapshot);
    }
  });

  test('a component that throws an error with an empty details list is reported at the instance root', async () => {
    vi.spyOn(Component.prototype, 'validateConfiguration').mockImplementation(() => {
      throw Object.assign(new Error('odd failure'), { details: [] });
    });

    const result = await validateConfiguration({ DD_AGENT_NODE1_HOST: 'http://10.0.0.1:3000' });

    expect(result.errors).toEqual([
      { path: 'agent.node1', envKey: 'DD_AGENT_NODE1', message: 'odd failure' },
    ]);
  });

  test('a maturity sweep setting it does not know is reported under its own path and variable', async () => {
    const result = await validateConfiguration({ DD_MATURITY_SWEEP_BOGUS: 'x' });

    expect(result.errors).toEqual([
      {
        path: 'maturity.sweep.bogus',
        envKey: 'DD_MATURITY_SWEEP_BOGUS',
        message: expect.stringContaining('bogus'),
      },
    ]);
  });

  test('a component that throws a non-object value is still reported at the instance root', async () => {
    vi.spyOn(Component.prototype, 'validateConfiguration').mockImplementation(() => {
      throw null;
    });

    const result = await validateConfiguration({ DD_AGENT_NODE1_HOST: 'http://10.0.0.1:3000' });

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].path).toBe('agent.node1');
    expect(result.errors[0].envKey).toBe('DD_AGENT_NODE1');
  });
});
