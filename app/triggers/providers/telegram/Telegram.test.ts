import axios from 'axios';
import joi from 'joi';
import { rejectOnceWithHttpStatus } from '../../../test/notification-provider-mocks.js';
import { rejectBodyDroppingRedirect } from '../post-redirect-guard.js';

vi.mock('axios', () => ({
  default: {
    post: vi.fn().mockResolvedValue({ data: { ok: true } }),
  },
}));

import Telegram from './Telegram.js';

const telegram = new Telegram();

const configurationValid = {
  bottoken: 'token',
  chatid: '123456789',
  threshold: 'all',
  mode: 'simple',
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
  disabletitle: false,
  messageformat: 'Markdown',
  digestcron: '0 8 * * *',
};

beforeEach(async () => {
  vi.resetAllMocks();
});

test('validateConfiguration should return validated configuration when valid', async () => {
  const validatedConfiguration = telegram.validateConfiguration(configurationValid);
  expect(validatedConfiguration).toStrictEqual(configurationValid);
});

test('validateConfiguration should throw error when invalid', async () => {
  const configuration = {};
  expect(() => {
    telegram.validateConfiguration(configuration);
  }).toThrowError(joi.ValidationError);
});

test('maskConfiguration should mask sensitive data', async () => {
  telegram.configuration = configurationValid;
  expect(telegram.maskConfiguration()).toEqual({
    batchtitle: '${containers.length} updates available',
    bottoken: '[REDACTED]',
    chatid: '[REDACTED]',
    mode: 'simple',
    once: true,
    auto: 'all',
    order: 100,
    simplebody:
      '${isDigestUpdate ? "Container " + container.name + " running tag " + currentTag + " has a newer image available" : "Container " + container.name + " running with " + container.updateKind.kind + " " + container.updateKind.localValue + " can be updated to " + container.updateKind.kind + " " + container.updateKind.remoteValue}${container.result && container.result.link ? "\\n" + container.result.link : ""}',

    simpletitle:
      '${isDigestUpdate ? "New image available for container " + container.name + " (tag " + currentTag + ")" : "New " + container.updateKind.kind + " found for container " + container.name}',
    threshold: 'all',
    resolvenotifications: false,
    securitymode: 'simple',
    disabletitle: false,
    messageformat: 'Markdown',
    digestcron: '0 8 * * *',
  });
});

test('should send message with correct text', async () => {
  telegram.configuration = {
    ...configurationValid,
    simpletitle: 'Test Title',
    simplebody: 'Test Body',
  };
  telegram.sendMessage = vi.fn();
  await telegram.trigger({});
  expect(telegram.sendMessage).toHaveBeenCalledWith('*Test Title*\n\nTest Body');
});

test.each([
  { messageformat: 'Markdown', expected: '*Test Title*\n\nTest Body' },
  { messageformat: 'HTML', expected: '<b>Test Title</b>\n\nTest Body' },
])('should send message with correct text in %s format', async ({ messageformat, expected }) => {
  telegram.configuration = {
    ...configurationValid,
    simpletitle: 'Test Title',
    simplebody: 'Test Body',
    messageformat: messageformat,
  };
  telegram.sendMessage = vi.fn();
  await telegram.trigger({});
  expect(telegram.sendMessage).toHaveBeenCalledWith(expected);
});

test('disabletitle should result in no title in message', async () => {
  telegram.configuration = {
    ...configurationValid,
    simpletitle: 'Test Title',
    simplebody: 'Test Body',
    disabletitle: true,
  };

  telegram.sendMessage = vi.fn();
  await telegram.trigger({});

  expect(telegram.sendMessage).toHaveBeenCalledWith('Test Body');
});

test('disabletitle with HTML format should escape body as HTML', async () => {
  telegram.configuration = {
    ...configurationValid,
    simpletitle: 'Test Title',
    simplebody: 'Test <Body>',
    disabletitle: true,
    messageformat: 'HTML',
  };

  telegram.sendMessage = vi.fn();
  await telegram.trigger({});

  expect(telegram.sendMessage).toHaveBeenCalledWith('Test &lt;Body&gt;');
});

test('triggerBatch should send batch notification', async () => {
  telegram.configuration = configurationValid;
  telegram.sendMessage = vi.fn();
  const containers = [
    {
      name: 'container1',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
    },
    {
      name: 'container2',
      updateKind: {
        kind: 'tag',
        localValue: '1.1.0',
        remoteValue: '2.1.0',
      },
    },
  ];
  await telegram.triggerBatch(containers);
  expect(telegram.sendMessage).toHaveBeenCalledWith(
    '*2 updates available*\n\n\\- Container container1 running with tag 1\\.0\\.0 can be updated to tag 2\\.0\\.0\n\n\\- Container container2 running with tag 1\\.1\\.0 can be updated to tag 2\\.1\\.0\n',
  );
});

test('trigger should escape MarkdownV2 special characters in body', async () => {
  telegram.configuration = {
    ...configurationValid,
    simpletitle: 'Update',
    simplebody: 'nginx:1.25.5 -> 1.29.7 (minor)',
  };
  telegram.sendMessage = vi.fn();
  await telegram.trigger({});
  expect(telegram.sendMessage).toHaveBeenCalledWith(
    '*Update*\n\nnginx:1\\.25\\.5 \\-\\> 1\\.29\\.7 \\(minor\\)',
  );
});

test.each([...'_*[]()~>#+-=|{}.!'])(
  'triggerBatch should escape %s in container names and versions for MarkdownV2 (WUD 74d5d411)',
  async (character) => {
    telegram.configuration = { ...configurationValid };
    telegram.sendMessage = vi.fn();
    await telegram.triggerBatch([
      {
        name: `app${character}one`,
        updateKind: {
          kind: 'tag',
          localValue: `1${character}0`,
          remoteValue: `2${character}0`,
        },
      },
    ]);
    const sent = telegram.sendMessage.mock.calls[0][0] as string;
    expect(sent).toContain(`app\\${character}one`);
    expect(sent).toContain(`tag 1\\${character}0`);
    expect(sent).toContain(`tag 2\\${character}0`);
  },
);

test('initTrigger should set apiUrl from bottoken', async () => {
  telegram.configuration = { ...configurationValid };
  await telegram.initTrigger();
  expect(telegram.apiUrl).toBe('https://api.telegram.org/bottoken');
});

test('triggerBatch with disabletitle should send body only', async () => {
  telegram.configuration = {
    ...configurationValid,
    disabletitle: true,
  };
  telegram.sendMessage = vi.fn();
  const containers = [
    {
      name: 'container1',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
    },
  ];
  await telegram.triggerBatch(containers);
  expect(telegram.sendMessage).toHaveBeenCalled();
  const callArg = telegram.sendMessage.mock.calls[0][0];
  // Should not contain bold markers since title is disabled
  expect(callArg).not.toMatch(/^\*/);
});

test('sendMessage should post to telegram API and return data', async () => {
  // Create a fresh Telegram instance to avoid interference from resetAllMocks
  const tg = new Telegram();
  tg.configuration = { ...configurationValid };
  await tg.initTrigger();

  // Set up mock after resetAllMocks has cleared it
  axios.post.mockResolvedValue({ data: { ok: true } });

  const result = await tg.sendMessage('Hello');
  expect(axios.post).toHaveBeenCalledWith(
    'https://api.telegram.org/bottoken/sendMessage',
    {
      chat_id: '123456789',
      text: 'Hello',
      parse_mode: 'MarkdownV2',
    },
    { timeout: 30000, beforeRedirect: rejectBodyDroppingRedirect },
  );
  expect(result).toEqual({ ok: true });
});

test.each(['Markdown', 'HTML'])(
  'can disable link previews in %s messages',
  async (messageformat) => {
    const tg = new Telegram();
    tg.configuration = tg.validateConfiguration({
      ...configurationValid,
      messageformat,
      disablelinkpreview: 'true',
    });
    tg.initTrigger();
    vi.mocked(axios.post).mockResolvedValue({ data: { ok: true } });
    await tg.sendMessage('https://example.org');
    expect(vi.mocked(axios.post).mock.calls[0][1]).toMatchObject({
      text: 'https://example.org',
      link_preview_options: { is_disabled: true },
    });
  },
);

test('explicit false preserves Telegram defaults and invalid preview settings are rejected', () => {
  const input = { ...configurationValid, disablelinkpreview: 'false' };
  expect(telegram.validateConfiguration(input).disablelinkpreview).toBe(false);
  expect(() => telegram.validateConfiguration({ ...input, disablelinkpreview: 'never' })).toThrow(
    joi.ValidationError,
  );
});

test('sendMessage should reject when Telegram API returns 429', async () => {
  const tg = new Telegram();
  tg.configuration = { ...configurationValid };
  await tg.initTrigger();
  rejectOnceWithHttpStatus(axios.post, 'Telegram rate limited', 429);

  await expect(tg.sendMessage('Hello')).rejects.toThrow('Telegram rate limited');
});

test('getParseMode should return HTML when messageformat is HTML', () => {
  telegram.configuration = { ...configurationValid, messageformat: 'HTML' };
  expect(telegram.getParseMode()).toBe('HTML');
});

test('getParseMode should return MarkdownV2 when messageformat is Markdown', () => {
  telegram.configuration = { ...configurationValid, messageformat: 'Markdown' };
  expect(telegram.getParseMode()).toBe('MarkdownV2');
});
