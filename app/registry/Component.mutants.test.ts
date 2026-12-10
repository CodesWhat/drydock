import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import log from '../log/index.js';
import Component from './Component.js';

describe('Component mutants', () => {
  let info: ReturnType<typeof vi.fn>;
  let child: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    info = vi.fn();
    child = vi.spyOn(log, 'child').mockReturnValue({ info } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('a fresh component has empty identity fields and an empty configuration', () => {
    const component = new Component();
    expect(component.kind).toBe('');
    expect(component.type).toBe('');
    expect(component.name).toBe('');
    expect(component.agent).toBeUndefined();
    expect(component.configuration).toStrictEqual({});
    expect(component.getId()).toBe('.');
  });

  test('register scopes a child logger to kind.type.name', async () => {
    const component = new Component<Record<string, unknown>>();
    await component.register('registry', 'custom', 'main', { a: 1 });
    expect(child).toHaveBeenCalledTimes(1);
    expect(child).toHaveBeenCalledWith({ component: 'registry.custom.main' });
    expect(component.log).toStrictEqual({ info });
  });

  test('register records identity, agent and the validated configuration', async () => {
    const component = new Component<Record<string, unknown>>();
    const result = await component.register('registry', 'custom', 'main', { a: 1 }, 'edge');
    expect(result).toBe(component);
    expect(component.kind).toBe('registry');
    expect(component.type).toBe('custom');
    expect(component.name).toBe('main');
    expect(component.agent).toBe('edge');
    expect(component.configuration).toStrictEqual({ a: 1 });
    expect(component.getId()).toBe('edge.custom.main');
  });

  test('register logs the masked configuration once', async () => {
    const component = new Component<Record<string, unknown>>();
    await component.register('registry', 'custom', 'main', { a: 1 });
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith('Register with configuration {"a":1}');
  });

  test('register awaits an asynchronous init before resolving', async () => {
    const order: string[] = [];
    class SlowInit extends Component {
      async init() {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push('init');
      }
    }
    await new SlowInit().register('registry', 'custom', 'main', {});
    order.push('registered');
    expect(order).toStrictEqual(['init', 'registered']);
  });

  test('deregister logs, runs the hook and returns the component', async () => {
    const component = new Component();
    await component.register('registry', 'custom', 'main', {});
    info.mockClear();
    const hook = vi.spyOn(component, 'deregisterComponent');
    await expect(component.deregister()).resolves.toBe(component);
    expect(info).toHaveBeenCalledWith('Deregister component');
    expect(hook).toHaveBeenCalledTimes(1);
  });

  test('the default init returns a promise that resolves to nothing', async () => {
    const component = new Component();
    const pending = component.init();
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).resolves.toBeUndefined();
  });

  test('the default deregisterComponent resolves to nothing', async () => {
    await expect(new Component().deregisterComponent()).resolves.toBeUndefined();
  });

  test('maskConfiguration prefers the argument and falls back to the configuration', () => {
    const component = new Component<Record<string, unknown>>();
    component.configuration = { own: true };
    expect(component.maskConfiguration()).toBe(component.configuration);
    const other = { other: true };
    expect(component.maskConfiguration(other)).toBe(other);
  });

  test('validateConfiguration returns an empty configuration when the schema yields no value', () => {
    class NoValue extends Component<Record<string, unknown>> {
      getConfigurationSchema() {
        return { validate: () => ({ value: undefined }) };
      }
    }
    expect(new NoValue().validateConfiguration({ a: 1 })).toStrictEqual({});
  });

  test('validateConfiguration accepts a missing schema', () => {
    class NoSchema extends Component<Record<string, unknown>> {
      getConfigurationSchema() {
        return undefined as never;
      }
    }
    expect(new NoSchema().validateConfiguration({ a: 1 })).toStrictEqual({ a: 1 });
  });

  test('validateConfiguration accepts a schema without a validate function', () => {
    class NoValidate extends Component<Record<string, unknown>> {
      getConfigurationSchema() {
        return {};
      }
    }
    expect(new NoValidate().validateConfiguration({ a: 1 })).toStrictEqual({ a: 1 });
  });

  test('maskFields masks present fields and leaves absent and empty ones alone', () => {
    const component = new Component<Record<string, unknown>>();
    component.configuration = { secret: 'x', empty: '', keep: 'y' };
    expect(component.maskFields(['secret', 'empty', 'missing'])).toStrictEqual({
      secret: '[REDACTED]',
      empty: '',
      keep: 'y',
    });
    expect(component.configuration.secret).toBe('x');
  });
});
