import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type SseEventBus, useEventStreamStore } from '@/stores/eventStream';

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  onerror: (() => void) | undefined;
  addEventListener = vi.fn();
  close = vi.fn();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }
}

type Listener = (event?: unknown) => void;

function connectStore(bus?: SseEventBus) {
  const store = useEventStreamStore();
  store.connect(bus);
  const source = MockEventSource.instances.at(-1) as MockEventSource;
  const listener = (name: string): Listener => {
    const call = source.addEventListener.mock.calls.find(([registered]) => registered === name);
    if (!call) {
      throw new Error(`no listener registered for ${name}`);
    }
    return call[1] as Listener;
  };
  return { store, source, listener };
}

function lastBusCall(bus: { emit: { mock: { calls: unknown[][] } } }): unknown[] {
  return bus.emit.mock.calls.at(-1) as unknown[];
}

// Wire name, then the bus events one server event fans out to (in emit order).
const WIRE_EVENTS: Array<[string, string[]]> = [
  ['dd:connected', ['sse:connected']],
  ['dd:self-update', ['self-update']],
  ['dd:scan-started', ['scan-started']],
  ['dd:scan-completed', ['scan-completed']],
  ['dd:container-added', ['container-added', 'container-changed']],
  ['dd:container-updated', ['container-updated', 'container-changed']],
  ['dd:container-removed', ['container-removed', 'container-changed']],
  ['dd:container-unhealthy', ['container-unhealthy']],
  ['dd:container-state-alert', ['container-state-alert']],
  ['dd:resource-alert', ['resource-alert']],
  ['dd:gpu-alert', ['gpu-alert']],
  ['dd:update-operation-changed', ['update-operation-changed']],
  ['dd:agent-connected', ['agent-status-changed']],
  ['dd:agent-disconnected', ['agent-status-changed']],
  ['dd:agent-stats-changed', ['agent-status-changed']],
  ['dd:resync-required', ['resync-required']],
  ['dd:update-applied', ['update-applied']],
  ['dd:update-failed', ['update-failed']],
  ['dd:batch-update-completed', ['batch-update-completed']],
  ['dd:preferences-updated', ['preferences-updated']],
  ['dd:approval-created', ['approval-created']],
  ['dd:approval-decided', ['approval-decided']],
  ['dd:approval-resolved', ['approval-resolved']],
];

describe('event stream store mutation pins', () => {
  let originalEventSource: typeof EventSource;

  beforeEach(() => {
    setActivePinia(createPinia());
    MockEventSource.instances = [];
    originalEventSource = globalThis.EventSource;
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
  });

  afterEach(() => {
    globalThis.EventSource = originalEventSource;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('event ids', () => {
    it.each(WIRE_EVENTS)(
      'records the server event id for %s on every emitted bus event',
      (wire, busEvents) => {
        const bus = { emit: vi.fn() };
        const { store, listener } = connectStore(bus);

        listener(wire)({ data: '{}', lastEventId: 'boot:11' });

        expect(store.recentEvents.map((entry) => [entry.event, entry.id])).toEqual(
          busEvents.map((name) => [name, 'boot:11']),
        );
        expect(store.lastEventId).toBe('boot:11');
        expect(bus.emit.mock.calls.map(([name]) => name)).toEqual(busEvents);
      },
    );

    it.each(WIRE_EVENTS)('tolerates a missing event object for %s', (wire, busEvents) => {
      const bus = { emit: vi.fn() };
      const { store, listener } = connectStore(bus);

      expect(() => listener(wire)(undefined)).not.toThrow();

      expect(store.recentEvents.map((entry) => [entry.event, entry.id])).toEqual(
        busEvents.map((name) => [name, undefined]),
      );
      expect(store.lastEventId).toBeUndefined();
    });

    it.each(WIRE_EVENTS)('treats an empty event id as no id for %s', (wire, busEvents) => {
      const { store, listener } = connectStore();

      listener(wire)({ data: '{}', lastEventId: '' });

      expect(store.recentEvents.map((entry) => entry.id)).toEqual(busEvents.map(() => undefined));
      expect(store.lastEventId).toBeUndefined();
    });

    it('keeps the last recorded id when a later event carries none', () => {
      const store = useEventStreamStore();

      store.publish('container-updated', {}, 'boot:1');
      store.publish('container-updated', {});

      expect(store.lastEventId).toBe('boot:1');
      expect(store.recentEvents.at(-1)?.id).toBeUndefined();
    });
  });

  describe('bus payload arity', () => {
    it('forwards an explicit undefined payload from publish as a second bus argument', () => {
      const bus = { emit: vi.fn() };
      const { store } = connectStore(bus);

      store.publish('resync-required', undefined);

      expect(lastBusCall(bus)).toEqual(['resync-required', undefined]);
      expect(lastBusCall(bus)).toHaveLength(2);
    });

    it.each([
      ['dd:container-added', 'container-added'],
      ['dd:container-updated', 'container-updated'],
      ['dd:container-removed', 'container-removed'],
    ])(
      'passes an unparsable %s payload to both bus events as an explicit undefined',
      (wire, busEvent) => {
        const bus = { emit: vi.fn() };
        const { listener } = connectStore(bus);

        listener(wire)({ data: 'not json', lastEventId: '' });

        expect(bus.emit.mock.calls).toEqual([
          [busEvent, undefined],
          ['container-changed', undefined],
        ]);
        for (const call of bus.emit.mock.calls) {
          expect(call).toHaveLength(2);
        }
      },
    );

    it.each([
      ['dd:container-unhealthy', 'container-unhealthy'],
      ['dd:container-state-alert', 'container-state-alert'],
      ['dd:update-operation-changed', 'update-operation-changed'],
      ['dd:update-applied', 'update-applied'],
      ['dd:update-failed', 'update-failed'],
      ['dd:batch-update-completed', 'batch-update-completed'],
      ['dd:preferences-updated', 'preferences-updated'],
    ])('passes an unparsable %s payload through as an explicit undefined', (wire, busEvent) => {
      const bus = { emit: vi.fn() };
      const { listener } = connectStore(bus);

      listener(wire)({ data: 'not json', lastEventId: '' });

      expect(lastBusCall(bus)).toEqual([busEvent, undefined]);
      expect(lastBusCall(bus)).toHaveLength(2);
    });

    it.each([
      ['dd:connected', 'sse:connected'],
      ['dd:agent-connected', 'agent-status-changed'],
      ['dd:agent-disconnected', 'agent-status-changed'],
      ['dd:agent-stats-changed', 'agent-status-changed'],
    ])('emits %s on the bus without a payload argument', (wire, busEvent) => {
      const bus = { emit: vi.fn() };
      const { listener } = connectStore(bus);

      listener(wire)({ data: '{"clientId":"c-1"}', lastEventId: 'boot:2' });

      expect(lastBusCall(bus)).toEqual([busEvent]);
    });
  });

  describe('payload parsing', () => {
    it.each([
      ['dd:container-added', 'container-changed'],
      ['dd:container-updated', 'container-changed'],
      ['dd:container-removed', 'container-changed'],
    ])('only parses string data for %s', (wire, busEvent) => {
      const bus = { emit: vi.fn() };
      const { listener } = connectStore(bus);

      // An array stringifies to valid JSON, so only an explicit string check rejects it.
      listener(wire)({ data: ['{"id":"c1"}'], lastEventId: '' });
      expect(lastBusCall(bus)).toEqual([busEvent, undefined]);

      listener(wire)({ data: '{"id":"c1"}', lastEventId: '' });
      expect(lastBusCall(bus)).toEqual([busEvent, { id: 'c1' }]);
    });

    it('only parses string data for update-operation-changed', () => {
      const bus = { emit: vi.fn() };
      const { listener } = connectStore(bus);

      listener('dd:update-operation-changed')({
        data: ['{"status":"in-progress"}'],
        lastEventId: '',
      });

      expect(lastBusCall(bus)).toEqual(['update-operation-changed', undefined]);
    });

    it.each(['null', '5', '"text"', 'true', '[1,2]'])(
      'drops a %s JSON body from generic payload events',
      (data) => {
        const bus = { emit: vi.fn() };
        const { listener } = connectStore(bus);

        listener('dd:update-applied')({ data, lastEventId: '' });

        expect(lastBusCall(bus)).toEqual(['update-applied', undefined]);
      },
    );

    it.each(['5', '"text"', 'true', 'null', 'not json', ''])(
      'gives scan events an empty payload for a %s body',
      (data) => {
        const { store, listener } = connectStore();
        const subscriber = vi.fn();
        store.subscribe('scan-started', subscriber);

        listener('dd:scan-started')({ data, lastEventId: '' });

        expect(subscriber.mock.calls[0][0]).toStrictEqual({});
      },
    );

    it.each([
      ['{"reason":"buffer-evicted"}', 'buffer-evicted'],
      ['{"reason":"boot-mismatch"}', 'boot-mismatch'],
      ['{"reason":"something-else"}', 'boot-mismatch'],
      ['{"reason":7}', 'boot-mismatch'],
      ['{}', 'boot-mismatch'],
      ['null', 'boot-mismatch'],
      ['5', 'boot-mismatch'],
      ['not json', 'boot-mismatch'],
      ['', 'boot-mismatch'],
    ])('reads a %s resync body as reason %s', (data, reason) => {
      const bus = { emit: vi.fn() };
      const { listener } = connectStore(bus);

      listener('dd:resync-required')({ data, lastEventId: '' });

      expect(lastBusCall(bus)).toEqual(['resync-required', { reason }]);
    });

    it('keeps only positive safe integers for operation queue positions and totals', () => {
      const bus = { emit: vi.fn() };
      const { listener } = connectStore(bus);
      const fire = (queuePosition: unknown, queueTotal: unknown) => {
        listener('dd:update-operation-changed')({
          data: JSON.stringify({ status: 'queued', queuePosition, queueTotal }),
          lastEventId: '',
        });
        const payload = lastBusCall(bus)[1] as { queuePosition?: number; queueTotal?: number };
        return [payload.queuePosition, payload.queueTotal];
      };

      expect(fire(0, 0)).toEqual([undefined, undefined]);
      expect(fire(-3, -1)).toEqual([undefined, undefined]);
      expect(fire(2.5, 1.5)).toEqual([undefined, undefined]);
      expect(fire('4', '9')).toEqual([undefined, undefined]);
      expect(fire(Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 1)).toEqual([
        undefined,
        undefined,
      ]);
      expect(fire(1, 7)).toEqual([1, 7]);
    });
  });

  describe('connection errors', () => {
    it('reconnects quietly on the first error and reports connection-lost from the second', () => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const bus = { emit: vi.fn() };
      const { store, source } = connectStore(bus);

      source.onerror?.();

      expect(store.status).toBe('error');
      expect(bus.emit).not.toHaveBeenCalled();
      // consecutiveErrors = 1 -> 2000ms capped, jitter 0.5 -> 1000ms
      vi.advanceTimersByTime(999);
      expect(MockEventSource.instances).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(MockEventSource.instances).toHaveLength(2);
      expect(store.status).toBe('connecting');

      source.onerror?.();

      expect(bus.emit.mock.calls).toEqual([['connection-lost']]);
      // consecutiveErrors = 2 -> 4000ms capped, jitter 0.5 -> 2000ms
      vi.advanceTimersByTime(1999);
      expect(MockEventSource.instances).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(MockEventSource.instances).toHaveLength(3);
    });

    it('reconnects against the last recorded event id', () => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const { store, source } = connectStore();
      store.publish('container-updated', {}, 'boot:7');

      source.onerror?.();
      vi.advanceTimersByTime(1000);

      expect(MockEventSource.instances[1].url).toBe('/api/v1/events/ui?last-event-id=boot%3A7');
    });

    it('cancels a pending reconnect once the server confirms the connection', () => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const { store, source, listener } = connectStore();

      source.onerror?.();
      listener('dd:connected')({ data: '{}', lastEventId: '' });
      vi.advanceTimersByTime(60000);

      expect(store.status).toBe('open');
      expect(MockEventSource.instances).toHaveLength(1);
    });

    it('does not reconnect after an error while a self-update is in progress', () => {
      vi.useFakeTimers();
      const bus = { emit: vi.fn() };
      const { store, source, listener } = connectStore(bus);

      listener('dd:self-update')({ data: '{}', lastEventId: '' });
      bus.emit.mockClear();
      source.onerror?.();
      vi.advanceTimersByTime(120000);

      expect(bus.emit.mock.calls).toEqual([['connection-lost']]);
      expect(MockEventSource.instances).toHaveLength(1);
      expect(store.status).toBe('error');
    });

    it('stops pending reconnects when disconnected', () => {
      vi.useFakeTimers();
      const { store, source } = connectStore();

      source.onerror?.();
      store.disconnect();
      vi.advanceTimersByTime(120000);

      expect(store.status).toBe('closed');
      expect(source.close).toHaveBeenCalled();
      expect(MockEventSource.instances).toHaveLength(1);
    });
  });

  describe('self-update acknowledgement', () => {
    function deferredFetch() {
      let resolve!: (value: unknown) => void;
      const pending = new Promise((done) => {
        resolve = done;
      });
      const fetchMock = vi.fn(() => pending);
      vi.stubGlobal('fetch', fetchMock);
      return { fetchMock, resolve };
    }

    const connectedEvent = (data: unknown) => ({ data: JSON.stringify(data), lastEventId: '' });

    it('posts the ack with the client identity before closing the stream', async () => {
      const { fetchMock, resolve } = deferredFetch();
      const { store, source, listener } = connectStore();
      listener('dd:connected')(connectedEvent({ clientId: 'client-1', clientToken: 'ct-1' }));

      listener('dd:self-update')({ data: '{"opId":"op 1"}', lastEventId: 'boot:5' });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('/api/v1/events/ui/self-update/op%201/ack');
      expect(options).toEqual({
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: expect.any(String),
      });
      expect(JSON.parse(options.body as string)).toEqual({
        clientId: 'client-1',
        clientToken: 'ct-1',
        lastEventId: 'boot:5',
      });
      expect(source.close).not.toHaveBeenCalled();
      expect(store.status).toBe('open');

      resolve({});
      await vi.waitFor(() => expect(source.close).toHaveBeenCalledTimes(1));
      expect(store.status).toBe('closed');
    });

    it('omits the last event id from the ack when the event has none', async () => {
      const fetchMock = vi.fn().mockResolvedValue({});
      vi.stubGlobal('fetch', fetchMock);
      const { listener } = connectStore();
      listener('dd:connected')(connectedEvent({ clientId: 'client-1', clientToken: 'ct-1' }));

      listener('dd:self-update')({ data: '{"opId":"op-2"}', lastEventId: '' });

      const [, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(JSON.parse(options.body as string)).toStrictEqual({
        clientId: 'client-1',
        clientToken: 'ct-1',
      });
    });

    it.each([
      ['no identity at all', {}],
      ['a client id without a client credential', { clientId: 'client-1' }],
      ['a client credential without a client id', { clientToken: 'ct-1' }],
      ['non-string identity values', { clientId: 42, clientToken: 99 }],
      ['a non-string client id', { clientId: 42, clientToken: 'ct-1' }],
      ['a non-string client credential', { clientId: 'client-1', clientToken: 99 }],
    ])('skips the ack POST but still closes the stream with %s', async (_label, connected) => {
      const fetchMock = vi.fn().mockResolvedValue({});
      vi.stubGlobal('fetch', fetchMock);
      const { store, source, listener } = connectStore();
      listener('dd:connected')(connectedEvent(connected));

      listener('dd:self-update')({ data: '{"opId":"op-3"}', lastEventId: '' });

      await vi.waitFor(() => expect(source.close).toHaveBeenCalledTimes(1));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.status).toBe('closed');
    });

    it('closes the stream even when the ack POST fails', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
      const { store, source, listener } = connectStore();
      listener('dd:connected')(connectedEvent({ clientId: 'client-1', clientToken: 'ct-1' }));

      listener('dd:self-update')({ data: '{"opId":"op-4"}', lastEventId: '' });

      await vi.waitFor(() => expect(source.close).toHaveBeenCalledTimes(1));
      expect(store.status).toBe('closed');
    });

    it('closes immediately without an ack when the self-update carries no operation id', () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const { store, source, listener } = connectStore();
      listener('dd:connected')(connectedEvent({ clientId: 'client-1', clientToken: 'ct-1' }));

      listener('dd:self-update')({ data: '{}', lastEventId: '' });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(source.close).toHaveBeenCalledTimes(1);
      expect(store.status).toBe('closed');
    });

    it('forgets the client identity on disconnect', () => {
      const fetchMock = vi.fn().mockResolvedValue({});
      vi.stubGlobal('fetch', fetchMock);
      const { store, listener } = connectStore();
      listener('dd:connected')(connectedEvent({ clientId: 'client-1', clientToken: 'ct-1' }));
      store.disconnect();

      listener('dd:self-update')({ data: '{"opId":"op-5"}', lastEventId: '' });

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
