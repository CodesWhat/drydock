import axios from 'axios';
import Ntfy from './Ntfy.js';

vi.mock('axios');

const EVENT_KEYS = [
  'updateavailable',
  'updateapplied',
  'updatefailed',
  'securityalert',
  'containerunhealthy',
  'maturitycleared',
  'agentdisconnect',
  'agentreconnect',
] as const;

const container = {
  name: 'container1',
  updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
};

function make(configuration: Record<string, unknown> = {}) {
  const trigger = new Ntfy();
  trigger.configuration = { url: 'http://ntfy.test', ...configuration } as any;
  return trigger;
}

beforeEach(() => {
  vi.resetAllMocks();
  axios.mockResolvedValue({ data: { id: 'msg1' } });
});

describe('configuration schema', () => {
  const validator = new Ntfy();

  test('url defaults to https://ntfy.sh', () => {
    expect(validator.validateConfiguration({}).url).toBe('https://ntfy.sh');
  });

  test.each(['http://host.test', 'https://host.test'])('accepts url %s', (url) => {
    expect(validator.validateConfiguration({ url }).url).toBe(url);
  });

  test.each(['ftp://host.test', 'git://host.test'])('rejects url %s', (url) => {
    expect(() => validator.validateConfiguration({ url })).toThrow();
  });

  test.each([0, 1, 5])('accepts priority %d', (priority) => {
    expect(validator.validateConfiguration({ priority }).priority).toBe(priority);
  });

  test.each([-1, 6, 2.5])('rejects priority %d', (priority) => {
    expect(() => validator.validateConfiguration({ priority })).toThrow();
  });

  test.each(EVENT_KEYS)('priorities.%s accepts 0 through 5 only', (key) => {
    for (const value of [0, 3, 5]) {
      expect(validator.validateConfiguration({ priorities: { [key]: value } }).priorities).toEqual({
        [key]: value,
      });
    }
    for (const value of [-1, 6, 1.5]) {
      expect(() => validator.validateConfiguration({ priorities: { [key]: value } })).toThrow();
    }
  });

  test.each(EVENT_KEYS)('topics.%s accepts a string and rejects a number', (key) => {
    expect(validator.validateConfiguration({ topics: { [key]: 'alerts' } }).topics).toEqual({
      [key]: 'alerts',
    });
    expect(() => validator.validateConfiguration({ topics: { [key]: 5 } })).toThrow();
  });

  test('rejects an unknown topics or priorities key', () => {
    expect(() => validator.validateConfiguration({ topics: { nope: 'x' } })).toThrow();
    expect(() => validator.validateConfiguration({ priorities: { nope: 1 } })).toThrow();
  });

  test.each(['view', 'http'])('accepts action type %s', (type) => {
    const actions = [{ action: type, label: 'Open', url: 'http://host.test' }];
    expect(validator.validateConfiguration({ actions }).actions).toEqual(actions);
  });

  test('rejects an unknown action type and an empty one', () => {
    for (const type of ['broadcast', '']) {
      expect(() =>
        validator.validateConfiguration({
          actions: [{ action: type, label: 'Open', url: 'http://host.test' }],
        }),
      ).toThrow();
    }
  });

  test('allows three actions and refuses four', () => {
    const one = { action: 'view', label: 'Open', url: 'http://host.test' };
    expect(validator.validateConfiguration({ actions: [one, one, one] }).actions).toHaveLength(3);
    expect(() => validator.validateConfiguration({ actions: [one, one, one, one] })).toThrow();
  });

  test('auth accepts user, password and token and refuses anything else', () => {
    const auth = { user: 'u', password: 'p', token: 't' };
    expect(validator.validateConfiguration({ auth }).auth).toEqual(auth);
    expect(() => validator.validateConfiguration({ auth: { other: 'x' } })).toThrow();
  });
});

describe('event resolution', () => {
  test('a trigger without a notification event resolves as update-available', async () => {
    const ntfy = make({ topics: { updateavailable: 'avail' }, topic: 'fallback' });
    const topic = vi.spyOn(ntfy, 'resolveTopic');
    const priority = vi.spyOn(ntfy, 'resolvePriority');
    await ntfy.trigger(container as any);
    expect(topic).toHaveBeenCalledWith('update-available');
    expect(priority).toHaveBeenCalledWith('update-available');
    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ topic: 'avail' }) }),
    );
  });

  test('a batch of containers without events resolves from the first one as update-available', async () => {
    const ntfy = make({ topics: { updateavailable: 'avail' }, priorities: { updateavailable: 4 } });
    await ntfy.triggerBatch([container, container] as any);
    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ topic: 'avail', priority: 4 }) }),
    );
  });

  test('an empty batch resolves as update-available and renders no actions', async () => {
    const ntfy = make({
      topics: { updateavailable: 'avail' },
      actions: [{ action: 'view', label: 'Open', url: 'http://host.test' }],
    });
    const topic = vi.spyOn(ntfy, 'resolveTopic');
    await ntfy.triggerBatch([]);
    expect(topic).toHaveBeenCalledWith('update-available');
    const sent = axios.mock.calls[0][0] as { data: { topic: string; actions?: unknown } };
    expect(sent.data.topic).toBe('avail');
    expect(sent.data.actions).toBeUndefined();
  });

  test('a batch event kind loses only a trailing -digest suffix', async () => {
    const ntfy = make({
      topics: { securityalert: 'sec', updateavailable: 'avail' },
      topic: 'fallback',
    });
    const topic = vi.spyOn(ntfy, 'resolveTopic');
    await ntfy.triggerBatch([container] as any, { eventKind: 'security-alert-digest' } as any);
    expect(topic).toHaveBeenLastCalledWith('security-alert');
    expect(axios).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ topic: 'sec' }) }),
    );

    // "-digest" in the middle is not a suffix, so the kind is left alone
    await ntfy.triggerBatch([container] as any, { eventKind: 'update-digest-available' } as any);
    expect(topic).toHaveBeenLastCalledWith('update-digest-available');
    expect(axios).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ topic: 'fallback' }) }),
    );
  });
});

describe('renderActions', () => {
  test('omits clear when it is not configured and keeps an explicit false', () => {
    const ntfy = make({
      actions: [
        { action: 'view', label: 'a', url: 'http://host.test/a' },
        { action: 'view', label: 'b', url: 'http://host.test/b', clear: false },
      ],
    });
    const rendered = ntfy.renderActions(container as any) as Record<string, unknown>[];
    expect('clear' in rendered[0]).toBe(false);
    expect('method' in rendered[0]).toBe(false);
    expect('body' in rendered[0]).toBe(false);
    expect(rendered[1].clear).toBe(false);
  });

  test('keeps method and renders the body only when set', () => {
    const ntfy = make({
      actions: [
        {
          action: 'http',
          label: 'Hook',
          url: 'http://host.test/hook',
          method: 'PUT',
          body: '${container.name}',
        },
      ],
    });
    expect(ntfy.renderActions(container as any)).toEqual([
      {
        action: 'http',
        label: 'Hook',
        url: 'http://host.test/hook',
        method: 'PUT',
        body: 'container1',
      },
    ]);
  });
});

describe('sendHttpRequest auth', () => {
  test.each([
    ['user only', { user: 'u' }],
    ['password only', { password: 'p' }],
  ])('does not send basic auth with %s', async (_name, auth) => {
    const ntfy = make({ auth });
    await ntfy.sendHttpRequest({ message: 'hi' });
    const options = axios.mock.calls[0][0] as Record<string, unknown>;
    expect('auth' in options).toBe(false);
  });

  test('sends basic auth only when both user and password are set', async () => {
    const ntfy = make({ auth: { user: 'u', password: 'p' } });
    await ntfy.sendHttpRequest({ message: 'hi' });
    expect((axios.mock.calls[0][0] as Record<string, unknown>).auth).toEqual({
      username: 'u',
      password: 'p',
    });
  });

  test('sends neither without auth configured', async () => {
    const ntfy = make();
    await ntfy.sendHttpRequest({ message: 'hi' });
    const options = axios.mock.calls[0][0] as { headers: Record<string, string> };
    expect('auth' in options).toBe(false);
    expect(options.headers.Authorization).toBeUndefined();
  });
});
