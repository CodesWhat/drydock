import * as event from '../../event/index.js';
import * as notificationStore from '../../store/notification.js';
import { enqueueOutboxEntry } from '../../store/notification-outbox.js';
import Trigger, { getNotificationEvent } from './Trigger.js';

vi.mock('../../log');
vi.mock('../../event');
vi.mock('../../store/notification-outbox.js', () => ({ enqueueOutboxEntry: vi.fn() }));
vi.mock('../../registry/index.js', () => ({
  getState: () => ({ watcher: {}, trigger: {}, registry: {}, authentication: {}, agent: {} }),
}));
vi.mock('../../agent/manager.js', () => ({ getAgents: () => [] }));
vi.mock('../../store/container.js', () => ({
  getContainers: vi.fn(() => []),
  getContainersRaw: vi.fn(() => []),
}));
vi.mock('../../store/notification.js', () => ({
  isTriggerEnabledForRule: vi.fn(() => true),
  getNotificationTemplate: vi.fn(() => undefined),
  getTriggerDispatchDecisionForRule: vi.fn(() => ({ enabled: true, reason: 'matched' })),
}));

const payload: event.GpuThresholdEventPayload = {
  state: 'firing',
  gpuId: 'nas:aaa',
  gpuName: 'GPU 0',
  model: 'NVIDIA L4',
  host: 'nas',
  source: 'nas',
  metric: 'temperature',
  value: 91,
  limit: 85,
  forSeconds: 300,
  containers: ['frigate', 'ollama'],
};

function createTrigger(mode = 'batch') {
  const trigger = new Trigger();
  trigger.kind = 'trigger';
  trigger.type = 'slack';
  trigger.name = 'ops';
  trigger.configuration = { threshold: 'all', once: true, mode, auto: true } as never;
  trigger.log = { child: () => trigger.log, info: vi.fn(), warn: vi.fn(), debug: vi.fn() } as never;
  return trigger;
}

async function dispatched(override: Partial<event.GpuThresholdEventPayload> = {}) {
  const trigger = createTrigger();
  const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
  await trigger.handleGpuThresholdEvent({ ...payload, ...override });
  await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1));
  return { trigger, container: provider.mock.calls[0][0] as any };
}

describe('GPU threshold notifications', () => {
  beforeEach(() => {
    vi.mocked(notificationStore.isTriggerEnabledForRule).mockReturnValue(true);
  });

  test('sends at once and names the GPU, host, value, limit and containers', async () => {
    const { trigger, container } = await dispatched();
    expect(container.name).toBe('GPU 0 (nas)');
    expect(trigger.renderSimpleTitle(container)).toBe('GPU 0 on nas: temperature over its limit');
    expect(trigger.renderSimpleBody(container)).toBe(
      'GPU 0 (NVIDIA L4) on nas: temperature 91 °C, at or above the 85 °C limit for 300 seconds. Containers given this GPU: frigate, ollama.',
    );
  });

  test('previews the rule with a sample alert', () => {
    expect(createTrigger().previewNotificationTemplates('gpu-threshold')).toMatchObject({
      simpleTitle: 'GPU 0 on local: temperature over its limit',
      simpleBody: expect.stringContaining('frigate'),
    });
  });

  test('words a recovery, and a GPU with no model or matched container', async () => {
    const { trigger, container } = await dispatched({
      state: 'recovered',
      metric: 'memory',
      value: 40,
      limit: 80,
      model: undefined,
      containers: [],
    });
    expect(trigger.renderSimpleTitle(container)).toBe('GPU 0 on nas: memory back to normal');
    expect(trigger.renderSimpleBody(container)).toBe(
      'GPU 0 on nas: memory 40%, back below the 80% limit. No container is matched to this GPU.',
    );
  });

  test('lists twenty containers and counts the rest', async () => {
    const { container } = await dispatched({
      containers: Array.from({ length: 23 }, (_unused, index) => `c${index}`),
    });
    expect(container.notificationEvent.containerList).toMatch(/^c0, .*c19 and 3 more$/);
  });

  test.each([
    [
      { metric: 'source', state: 'firing', reason: 'Connection refused.' },
      'GPU source nas on nas: not answering',
      'GPU source nas on nas has not answered for 10 minutes. Connection refused.',
    ],
    [
      { metric: 'source', state: 'firing' },
      'GPU source nas on nas: not answering',
      'GPU source nas on nas has not answered for 10 minutes.',
    ],
    [
      { metric: 'source', state: 'recovered' },
      'GPU source nas on nas: answering again',
      'GPU source nas on nas is answering again.',
    ],
    [
      { metric: 'missing', state: 'firing' },
      'GPU source nas on nas: missing',
      'GPU source nas (NVIDIA L4) on nas has been missing from the exporter for 10 minutes. Containers given this GPU: frigate, ollama.',
    ],
    [
      { metric: 'missing', state: 'recovered' },
      'GPU source nas on nas: back',
      'GPU source nas (NVIDIA L4) on nas is back. Containers given this GPU: frigate, ollama.',
    ],
  ] as const)('words the monitoring alert %j', async (override, title, body) => {
    const { trigger, container } = await dispatched({
      ...override,
      gpuName: 'GPU source nas',
      value: 10,
      limit: 10,
    });
    expect(trigger.renderSimpleTitle(container)).toBe(title);
    expect(trigger.renderSimpleBody(container)).toBe(body);
  });

  test('a disabled rule does not dispatch', async () => {
    vi.mocked(notificationStore.isTriggerEnabledForRule).mockReturnValue(false);
    const trigger = createTrigger('simple');
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleGpuThresholdEvent(payload);
    expect(provider).not.toHaveBeenCalled();
  });

  test('restores a saved event and fills gaps', async () => {
    const { container } = await dispatched();
    expect(getNotificationEvent(container)).toEqual(container.notificationEvent);
    expect(getNotificationEvent({ notificationEvent: { kind: 'gpu-threshold' } } as never)).toEqual(
      {
        kind: 'gpu-threshold',
        state: 'firing',
        metric: 'unknown',
        gpuName: 'GPU',
        model: undefined,
        host: 'unknown',
        title: 'GPU alert',
        summary: 'GPU alert',
        containerList: undefined,
      },
    );
    expect(
      getNotificationEvent({
        notificationEvent: { kind: 'gpu-threshold', state: 'recovered' },
      } as never),
    ).toMatchObject({ state: 'recovered' });
  });

  test('registers with the event bus and unregisters', async () => {
    const unregister = vi.fn();
    let callback: ((value: event.GpuThresholdEventPayload) => unknown) | undefined;
    vi.mocked(event.registerGpuThreshold).mockImplementation((handler) => {
      callback = handler;
      return unregister;
    });
    const trigger = createTrigger('simple');
    const handle = vi.spyOn(trigger, 'handleGpuThresholdEvent').mockResolvedValue(undefined);
    await trigger.init();
    await callback?.(payload);
    expect(handle).toHaveBeenCalledWith(payload);
    await trigger.deregisterComponent();
    expect(unregister).toHaveBeenCalledTimes(1);
  });
});

describe('container resource notifications', () => {
  const sample: event.ContainerResourceThresholdEventPayload = {
    state: 'firing',
    metric: 'cpu',
    value: 95,
    limit: 90,
    forSeconds: 60,
    timestamp: '2026-12-31T12:00:00Z',
    containerName: 'web',
    container: {
      id: 'web-1',
      name: 'web',
      watcher: 'local',
      image: { tag: { value: '1.0' } },
    } as never,
  };
  beforeEach(() => {
    vi.mocked(enqueueOutboxEntry).mockClear();
    vi.mocked(notificationStore.isTriggerEnabledForRule).mockReturnValue(true);
  });
  test('queues both rendered transitions for individual delivery in batch mode', async () => {
    const trigger = createTrigger();
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerResourceThreshold(sample);
    await trigger.handleContainerResourceThreshold({
      ...sample,
      state: 'recovered',
      metric: 'memory',
      value: 45,
      forSeconds: 0,
    });
    expect(send).not.toHaveBeenCalled();
    expect(enqueueOutboxEntry).toHaveBeenCalledTimes(2);
    const [high, low] = vi.mocked(enqueueOutboxEntry).mock.calls.map(([entry]) => {
      expect(entry).toMatchObject({
        eventName: 'container-resource-threshold',
        containerId: 'web-1',
      });
      return entry.payload.container as typeof sample.container;
    });
    expect(trigger.renderSimpleTitle(high)).toContain('web - High CPU usage');
    expect(trigger.renderSimpleBody(high)).toContain('95%, at or above 90% for 60 seconds.');
    expect(trigger.renderSimpleTitle(low)).toContain('Memory usage back to normal');
    expect(trigger.renderSimpleBody(low)).toContain('back below 90% at 45%.');
    expect(getNotificationEvent(high)).toMatchObject({
      metric: 'cpu',
      state: 'firing',
      value: 95,
      limit: 90,
      forSeconds: 60,
    });
    expect(sample.container).not.toHaveProperty('notificationEvent');
  });
  test('respects disabled rules and never dispatches an action', async () => {
    const trigger = createTrigger('simple');
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    vi.mocked(notificationStore.isTriggerEnabledForRule).mockReturnValue(false);
    await trigger.handleContainerResourceThreshold(sample);
    vi.mocked(notificationStore.isTriggerEnabledForRule).mockReturnValue(true);
    trigger.type = 'command';
    await trigger.handleContainerResourceThreshold(sample);
    expect(send).not.toHaveBeenCalled();
    expect(enqueueOutboxEntry).not.toHaveBeenCalled();
  });
  test('previews an alert and tolerates incomplete events', () => {
    expect(
      createTrigger().previewNotificationTemplates('container-resource-threshold'),
    ).toMatchObject({
      simpleTitle: expect.stringContaining('High CPU usage'),
      simpleBody: expect.stringContaining('95%'),
    });
    expect(
      getNotificationEvent({
        notificationEvent: { kind: 'container-resource-threshold' },
      } as never),
    ).toMatchObject({ state: 'firing', metric: 'cpu', value: 0, limit: 0, forSeconds: 0 });
  });
  test('subscribes once and unsubscribes on deregistration', async () => {
    const stop = vi.fn();
    let notify: ((p: event.ContainerResourceThresholdEventPayload) => unknown) | undefined;
    vi.mocked(event.registerContainerResourceThreshold).mockImplementation((handler) => {
      notify = handler;
      return stop;
    });
    const trigger = createTrigger('simple');
    const handle = vi
      .spyOn(trigger, 'handleContainerResourceThreshold')
      .mockResolvedValue(undefined);
    await trigger.init();
    await notify?.(sample);
    expect(handle).toHaveBeenCalledWith(sample);
    await trigger.deregisterComponent();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
