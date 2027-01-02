import axios from 'axios';
import joi from 'joi';
import { redactConfigurationTree } from '../../../debug/redact.js';
import { rejectOnceWithHttpStatus } from '../../../test/notification-provider-mocks.js';
import { rejectBodyDroppingRedirect } from '../post-redirect-guard.js';
import Ntfy from './Ntfy.js';

vi.mock('axios');

const ntfy = new Ntfy();

const configurationValid = {
  url: 'http://xxx.com',
  topic: 'xxx',
  priority: 2,
  mode: 'simple',
  threshold: 'all',
  once: true,
  auto: 'all',
  order: 100,
  simpletitle:
    '${isDigestUpdate ? "New image available for container " + container.name + " (tag " + currentTag + ")" : "New " + container.updateKind.kind + " found for container " + container.name}',

  simplebody:
    '${isDigestUpdate ? "Container " + container.name + " running tag " + currentTag + " has a newer image available" : "Container " + container.name + " running with " + container.updateKind.kind + " " + container.updateKind.localValue + " can be updated to " + container.updateKind.kind + " " + container.updateKind.remoteValue}${container.result && container.result.link ? "\\n" + container.result.link : ""}',

  batchtitle: '${containers.length} updates available',
  resolvenotifications: false,
  securitymode: 'simple',
  digestcron: '0 8 * * *',
};

beforeEach(async () => {
  vi.resetAllMocks();
});

test('validateConfiguration should return validated configuration when valid', async () => {
  const validatedConfiguration = ntfy.validateConfiguration(configurationValid);
  expect(validatedConfiguration).toStrictEqual(configurationValid);
});

test('validateConfiguration should throw error when invalid', async () => {
  const configuration = {
    url: 'git://xxx.com',
  };
  expect(() => {
    ntfy.validateConfiguration(configuration);
  }).toThrowError(joi.ValidationError);
});

test('maskConfiguration should mask sensitive data', async () => {
  ntfy.configuration = {
    auth: {
      user: 'user',
      password: 'password',
      token: 'token',
    },
  };
  expect(ntfy.maskConfiguration()).toEqual({
    auth: {
      user: '[REDACTED]',
      password: '[REDACTED]',
      token: '[REDACTED]',
    },
  });
});

test('maskConfiguration should leave auth undefined when it is not configured', async () => {
  ntfy.configuration = { ...configurationValid };
  expect(ntfy.maskConfiguration()).toEqual({ ...configurationValid, auth: undefined });
});

test('sends custom ntfy headers alongside JSON and bearer authentication, but redacts their values', async () => {
  const headers = '{"X-Access-Client":"fixture-credential","X-Destination":"test"}';
  ntfy.configuration = ntfy.validateConfiguration({
    ...configurationValid,
    auth: { headers, token: 'fixture-bearer' },
  });
  axios.mockResolvedValue({ data: { id: 'msg1' } });

  await ntfy.sendHttpRequest({ topic: 'xxx', message: 'hello' });

  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer fixture-bearer',
        'X-Access-Client': 'fixture-credential',
        'X-Destination': 'test',
      },
    }),
  );
  expect(ntfy.maskConfiguration()).toMatchObject({
    auth: { headers: '[REDACTED]', token: '[REDACTED]' },
  });
  expect(redactConfigurationTree({ DD_NOTIFICATION_NTFY_TEST_AUTH_HEADERS: headers })).toEqual({
    DD_NOTIFICATION_NTFY_TEST_AUTH_HEADERS: '[REDACTED]',
  });
});

test.each([
  '{bad-json}',
  '["header","fixture-value"]',
  '{"X-Service":42}',
  '{"X Service":"fixture-value"}',
  '{"X-Service":"fixture-value\\r\\nsecond-header"}',
  '{"X-Service":"fixture-value","x-service":"another-fixture"}',
  '{"aUtHoRiZaTiOn":"fixture-value"}',
  '{"Content-Type":"fixture-value"}',
  '{"Transfer-Encoding":"fixture-value"}',
  '{"Host":"fixture-value"}',
  '{"__proto__":"fixture-value"}',
])('rejects invalid header map %s with a redacted validation message', (headers) => {
  expect(() => ntfy.validateConfiguration({ ...configurationValid, auth: { headers } })).toThrow(
    '"auth.headers" contains an invalid value',
  );
});

test('supports per-event topic and priority for container resource thresholds', () => {
  ntfy.configuration = ntfy.validateConfiguration({
    ...configurationValid,
    topics: { containerresourcethreshold: 'resource-alerts' },
    priorities: { containerresourcethreshold: 4 },
  });
  expect(ntfy.resolveTopic('container-resource-threshold')).toBe('resource-alerts');
  expect(ntfy.resolvePriority('container-resource-threshold')).toBe(4);
});

test('trigger should call http client', async () => {
  ntfy.configuration = configurationValid;
  const container = {
    name: 'container1',
    updateKind: {
      kind: 'tag',
      localValue: '1.0.0',
      remoteValue: '2.0.0',
    },
  };
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.trigger(container);
  expect(axios).toHaveBeenCalledWith({
    data: {
      message: 'Container container1 running with tag 1.0.0 can be updated to tag 2.0.0',
      priority: 2,
      title: 'New tag found for container container1',
      topic: 'xxx',
    },
    headers: {
      'Content-Type': 'application/json',
    },
    method: 'POST',

    timeout: 30000,
    beforeRedirect: rejectBodyDroppingRedirect,
    url: 'http://xxx.com',
  });
});

test('trigger should use basic auth when configured like that', async () => {
  ntfy.configuration = {
    ...configurationValid,
    auth: { user: 'user', password: 'pass' },
  };
  const container = {
    name: 'container1',
    updateKind: {
      kind: 'tag',
      localValue: '1.0.0',
      remoteValue: '2.0.0',
    },
  };
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.trigger(container);
  expect(axios).toHaveBeenCalledWith({
    data: {
      message: 'Container container1 running with tag 1.0.0 can be updated to tag 2.0.0',
      priority: 2,
      title: 'New tag found for container container1',
      topic: 'xxx',
    },
    headers: {
      'Content-Type': 'application/json',
    },
    method: 'POST',

    timeout: 30000,
    beforeRedirect: rejectBodyDroppingRedirect,
    url: 'http://xxx.com',
    auth: { username: 'user', password: 'pass' },
  });
});

test('trigger should use bearer auth when configured like that', async () => {
  ntfy.configuration = {
    ...configurationValid,
    auth: { token: 'token' },
  };
  const container = {
    name: 'container1',
    updateKind: {
      kind: 'tag',
      localValue: '1.0.0',
      remoteValue: '2.0.0',
    },
  };
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.trigger(container);
  expect(axios).toHaveBeenCalledWith({
    data: {
      message: 'Container container1 running with tag 1.0.0 can be updated to tag 2.0.0',
      priority: 2,
      title: 'New tag found for container container1',
      topic: 'xxx',
    },
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer token',
    },
    method: 'POST',

    timeout: 30000,
    beforeRedirect: rejectBodyDroppingRedirect,
    url: 'http://xxx.com',
  });
});

test('triggerBatch should call http client with batch body', async () => {
  ntfy.configuration = configurationValid;
  const containers = [
    {
      name: 'container1',
      updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
    },
    {
      name: 'container2',
      updateKind: { kind: 'tag', localValue: '3.0.0', remoteValue: '4.0.0' },
    },
  ];
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.triggerBatch(containers);
  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        topic: 'xxx',
        priority: 2,
      }),
      timeout: 30000,
      beforeRedirect: rejectBodyDroppingRedirect,
    }),
  );
});

test('sendHttpRequest should reject when Ntfy returns 429', async () => {
  ntfy.configuration = configurationValid;
  rejectOnceWithHttpStatus(axios, 'Ntfy rate limited', 429);

  await expect(ntfy.sendHttpRequest({ message: 'hello' })).rejects.toThrow('Ntfy rate limited');
});

test('validateConfiguration should accept topics, priorities and actions', async () => {
  const configuration = {
    ...configurationValid,
    topics: { updatefailed: 'failures', securityalert: 'alerts' },
    priorities: { updatefailed: 5, securityalert: 4 },
    actions: [
      {
        action: 'view',
        label: 'Open ${container.name}',
        url: 'https://example.test/${container.name}',
      },
    ],
  };
  expect(ntfy.validateConfiguration(configuration)).toStrictEqual(configuration);
});

test.each([
  'updateavailable',
  'updateapplied',
  'updatefailed',
  'securityalert',
  'containerunhealthy',
  'maturitycleared',
  'agentdisconnect',
  'agentreconnect',
  'gputhreshold',
])('validateConfiguration should accept a per-event topic and priority for %s', async (event) => {
  const configuration = {
    ...configurationValid,
    topics: { [event]: 'alerts' },
    priorities: { [event]: 5 },
  };
  expect(ntfy.validateConfiguration(configuration)).toStrictEqual(configuration);
});

test('validateConfiguration should reject an unknown event key', async () => {
  expect(() => {
    ntfy.validateConfiguration({ ...configurationValid, topics: { nosuchevent: 'alerts' } });
  }).toThrowError(joi.ValidationError);
});

test('validateConfiguration should reject a fourth action', async () => {
  const configuration = {
    ...configurationValid,
    actions: [
      { action: 'view', label: 'a', url: 'https://example.test/a' },
      { action: 'view', label: 'b', url: 'https://example.test/b' },
      { action: 'view', label: 'c', url: 'https://example.test/c' },
      { action: 'view', label: 'd', url: 'https://example.test/d' },
    ],
  };
  expect(() => {
    ntfy.validateConfiguration(configuration);
  }).toThrowError(joi.ValidationError);
});

test('validateConfiguration should reject an unknown action type', async () => {
  const configuration = {
    ...configurationValid,
    actions: [{ action: 'broadcast', label: 'a', url: 'https://example.test/a' }],
  };
  expect(() => {
    ntfy.validateConfiguration(configuration);
  }).toThrowError(joi.ValidationError);
});

test('trigger should route to the per-event topic and priority when configured', async () => {
  ntfy.configuration = {
    ...configurationValid,
    topics: { updatefailed: 'failures' },
    priorities: { updatefailed: 5 },
  };
  const container = {
    name: 'container1',
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
    notificationEvent: { kind: 'update-failed', error: 'boom' },
  };
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.trigger(container);
  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ topic: 'failures', priority: 5 }),
    }),
  );
});

test('trigger should fall back to the static topic and priority for an event kind with no override', async () => {
  ntfy.configuration = {
    ...configurationValid,
    topics: { updatefailed: 'failures' },
    priorities: { updatefailed: 5 },
  };
  const container = {
    name: 'container1',
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
  };
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.trigger(container);
  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ topic: 'xxx', priority: 2 }),
    }),
  );
});

test('trigger should render action templates with container variables and include them in the body', async () => {
  ntfy.configuration = {
    ...configurationValid,
    actions: [
      {
        action: 'view',
        label: 'Open ${container.name}',
        url: 'https://example.test/${container.name}',
      },
      {
        action: 'http',
        label: 'Rollback',
        url: 'https://example.test/rollback',
        method: 'POST',
        body: '${container.name}',
        clear: true,
      },
    ],
  };
  const container = {
    name: 'container1',
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
  };
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.trigger(container);
  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        actions: [
          { action: 'view', label: 'Open container1', url: 'https://example.test/container1' },
          {
            action: 'http',
            label: 'Rollback',
            url: 'https://example.test/rollback',
            method: 'POST',
            body: 'container1',
            clear: true,
          },
        ],
      }),
    }),
  );
});

test('trigger should omit actions when none are configured or the array is empty', async () => {
  ntfy.configuration = { ...configurationValid, actions: [] };
  const container = {
    name: 'container1',
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
  };
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.trigger(container);
  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ actions: undefined }),
    }),
  );
});

test('triggerBatch should route topic/priority using the first container in the batch and render its actions', async () => {
  ntfy.configuration = {
    ...configurationValid,
    topics: { updatefailed: 'failures' },
    priorities: { updatefailed: 5 },
    actions: [
      {
        action: 'view',
        label: 'Open ${container.name}',
        url: 'https://example.test/${container.name}',
      },
    ],
  };
  const containers = [
    {
      name: 'container1',
      updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
      notificationEvent: { kind: 'update-failed', error: 'boom' },
    },
    {
      name: 'container2',
      updateKind: { kind: 'tag', localValue: '3.0.0', remoteValue: '4.0.0' },
    },
  ];
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.triggerBatch(containers);
  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        topic: 'failures',
        priority: 5,
        actions: [
          { action: 'view', label: 'Open container1', url: 'https://example.test/container1' },
        ],
      }),
    }),
  );
});

test('triggerBatch should default to update-available routing and omit actions for an empty batch', async () => {
  ntfy.configuration = configurationValid;
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.triggerBatch([]);
  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ topic: 'xxx', priority: 2, actions: undefined }),
    }),
  );
});

test('triggerBatch should route a security-alert digest batch by the runtime context event kind, not the row', async () => {
  ntfy.configuration = {
    ...configurationValid,
    topics: { securityalert: 'sec-alerts' },
    priorities: { securityalert: 5 },
  };
  const rows = [{ name: 'row1' }];
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.triggerBatch(rows, {
    eventKind: 'security-alert-digest',
    title: 'Security digest: 3 findings',
    body: '- row1 has a critical finding',
  });
  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        topic: 'sec-alerts',
        priority: 5,
        title: 'Security digest: 3 findings',
        message: '- row1 has a critical finding',
      }),
    }),
  );
});

test('trigger should render action templates against the enriched template container, not the raw container', async () => {
  ntfy.configuration = {
    ...configurationValid,
    actions: [
      {
        action: 'view',
        label: 'Open on ${container.notificationServerName}',
        url: 'https://${container.notificationServerName}/containers/${container.name}',
      },
    ],
  };
  const container = {
    name: 'web',
    agent: 'edge-1',
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
  };
  axios.mockResolvedValue({ data: { id: 'msg1' } });
  await ntfy.trigger(container);
  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        actions: [
          {
            action: 'view',
            label: 'Open on edge-1',
            url: 'https://edge-1/containers/web',
          },
        ],
      }),
    }),
  );
});

describe('rich notification fields', () => {
  const container = {
    name: 'container1',
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
  };
  const baseData = {
    message: 'Container container1 running with tag 1.0.0 can be updated to tag 2.0.0',
    priority: 2,
    title: 'New tag found for container container1',
    topic: 'xxx',
  };

  function useWarnLog() {
    const warn = vi.fn();
    (ntfy as any).log = { warn };
    return warn;
  }

  test('validateConfiguration should accept markdown, tags, icon and click and split tags', () => {
    const validated = ntfy.validateConfiguration({
      ...configurationValid,
      markdown: true,
      tags: ' warning , whale ,tada',
      icon: 'https://example.test/${container.name}.png',
      click: 'https://example.test/${container.name}',
    });
    expect(validated).toStrictEqual({
      ...configurationValid,
      markdown: true,
      tags: ['warning', 'whale', 'tada'],
      icon: 'https://example.test/${container.name}.png',
      click: 'https://example.test/${container.name}',
    });
  });

  test.each([
    ['an empty item', 'a,,b'],
    ['a blank item', 'a, ,b'],
    ['a trailing comma', 'a,'],
    ['a control character', 'a,b\u0007c'],
    ['a newline', 'a\nb'],
    ['a DEL character', 'a\u007fb'],
    ['the last C0 control character', 'a\u001fb'],
  ])('validateConfiguration should reject tags with %s', (_label, tags) => {
    expect(() => ntfy.validateConfiguration({ ...configurationValid, tags })).toThrowError(
      joi.ValidationError,
    );
    expect(() => ntfy.validateConfiguration({ ...configurationValid, tags })).toThrowError(
      '"tags" contains an invalid value',
    );
  });

  test('validateConfiguration should reject a non-boolean markdown value', () => {
    expect(() =>
      ntfy.validateConfiguration({ ...configurationValid, markdown: 'maybe' }),
    ).toThrowError(joi.ValidationError);
  });

  test('trigger should send markdown, tags, icon and click', async () => {
    ntfy.configuration = {
      ...configurationValid,
      markdown: true,
      tags: ['warning', 'tada'],
      icon: 'https://example.test/icons/${container.name}.png',
      click: 'https://example.test/containers/${container.name}',
    };
    axios.mockResolvedValue({ data: { id: 'msg1' } });
    await ntfy.trigger(container);
    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          ...baseData,
          markdown: true,
          tags: ['warning', 'tada'],
          icon: 'https://example.test/icons/container1.png',
          click: 'https://example.test/containers/container1',
        },
      }),
    );
  });

  test('triggerBatch should send markdown, tags, icon and click', async () => {
    ntfy.configuration = {
      ...configurationValid,
      markdown: true,
      tags: ['whale'],
      icon: 'https://example.test/icons/${container.name}.png',
      click: 'https://example.test/containers/${container.name}',
    };
    axios.mockResolvedValue({ data: { id: 'msg1' } });
    await ntfy.triggerBatch([container, { ...container, name: 'container2' }]);
    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          markdown: true,
          tags: ['whale'],
          icon: 'https://example.test/icons/container1.png',
          click: 'https://example.test/containers/container1',
        }),
      }),
    );
  });

  test('triggerBatch should still send markdown and tags for an empty batch and skip icon and click', async () => {
    ntfy.configuration = {
      ...configurationValid,
      markdown: true,
      tags: ['whale'],
      icon: 'https://example.test/icon.png',
      click: 'https://example.test/click',
    };
    axios.mockResolvedValue({ data: { id: 'msg1' } });
    await ntfy.triggerBatch([]);
    const data = axios.mock.calls[0][0].data;
    expect(data.markdown).toBe(true);
    expect(data.tags).toEqual(['whale']);
    expect(data).not.toHaveProperty('icon');
    expect(data).not.toHaveProperty('click');
  });

  test('trigger should omit icon and click and warn when the rendered value is not an http(s) URL', async () => {
    const warn = useWarnLog();
    ntfy.configuration = {
      ...configurationValid,
      icon: 'ftp://example.test/${container.name}.png',
      click: 'not a url ${container.name}',
    };
    axios.mockResolvedValue({ data: { id: 'msg1' } });
    await ntfy.trigger(container);
    const data = axios.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('icon');
    expect(data).not.toHaveProperty('click');
    expect(data.title).toBe('New tag found for container container1');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('icon'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('click'));
  });

  test('trigger should send plain http icon and click URLs', async () => {
    ntfy.configuration = {
      ...configurationValid,
      icon: 'http://example.test/icon.png',
      click: 'http://example.test/click',
    };
    axios.mockResolvedValue({ data: { id: 'msg1' } });
    await ntfy.trigger(container);
    expect(axios.mock.calls[0][0].data).toMatchObject({
      icon: 'http://example.test/icon.png',
      click: 'http://example.test/click',
    });
  });

  test('trigger should keep the payload unchanged when no rich fields are set', async () => {
    const warn = useWarnLog();
    ntfy.configuration = configurationValid;
    axios.mockResolvedValue({ data: { id: 'msg1' } });
    await ntfy.trigger(container);
    const data = axios.mock.calls[0][0].data;
    expect(data).toEqual(baseData);
    expect(Object.keys(data)).not.toEqual(
      expect.arrayContaining(['markdown', 'tags', 'icon', 'click']),
    );
    for (const key of ['markdown', 'tags', 'icon', 'click']) {
      expect(data).not.toHaveProperty(key);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  test('trigger should not send markdown when it is false', async () => {
    ntfy.configuration = { ...configurationValid, markdown: false };
    axios.mockResolvedValue({ data: { id: 'msg1' } });
    await ntfy.trigger(container);
    expect(axios.mock.calls[0][0].data).not.toHaveProperty('markdown');
  });
});

test.each(['<!DOCTYPE html>', {}, null, '', { id: 7 }, { id: '' }])(
  'trigger should reject a response that is not a published message: %j',
  async (data) => {
    ntfy.configuration = configurationValid;
    axios.mockResolvedValue({ data });

    await expect(ntfy.triggerBatch([])).rejects.toThrow('did not confirm the message');
  },
);
