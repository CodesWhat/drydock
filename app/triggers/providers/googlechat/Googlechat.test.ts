import joi from 'joi';
import { rejectOnceWithHttpStatus } from '../../../test/notification-provider-mocks.js';
import { rejectBodyDroppingRedirect } from '../post-redirect-guard.js';
import Googlechat from './Googlechat.js';

vi.mock('axios', () => ({
  default: {
    post: vi.fn().mockResolvedValue({ data: {} }),
  },
}));

const googlechat = new Googlechat();

beforeEach(() => {
  vi.clearAllMocks();
  googlechat.postMessage = Googlechat.prototype.postMessage;
});

const configurationValid = {
  url: 'https://chat.googleapis.com/v1/spaces/AAA/messages?key=key123&token=token123',
  threadkey: 'drydock-thread',
  messagereplyoption: 'REPLY_MESSAGE_OR_FAIL',
  threshold: 'all',
  mode: 'simple',
  once: true,
  auto: 'all',
  order: 100,
  simpletitle: 'Test Title',
  simplebody: 'Test Body',
  batchtitle: 'Batch Title',
  resolvenotifications: false,
  securitymode: 'simple',
  disabletitle: false,
  digestcron: '0 8 * * *',
};

test('validateConfiguration should return validated configuration when valid', async () => {
  const validatedConfiguration = googlechat.validateConfiguration(configurationValid);
  expect(validatedConfiguration).toStrictEqual(configurationValid);
});

test('validateConfiguration should throw error when invalid', async () => {
  expect(() => {
    googlechat.validateConfiguration({});
  }).toThrowError(joi.ValidationError);
});

test('validateConfiguration should reject non-https webhook URLs', async () => {
  expect(() => {
    googlechat.validateConfiguration({
      url: 'git://chat.googleapis.com/v1/spaces/AAA/messages?key=key123&token=token123',
    });
  }).toThrowError(joi.ValidationError);
});

test('validateConfiguration should accept the fallback reply option', async () => {
  const validatedConfiguration = googlechat.validateConfiguration({
    ...configurationValid,
    messagereplyoption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD',
  });

  expect(validatedConfiguration.messagereplyoption).toBe('REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD');
});

test('validateConfiguration should default disabletitle to false', async () => {
  const validatedConfiguration = googlechat.validateConfiguration({
    url: configurationValid.url,
  });

  expect(validatedConfiguration.disabletitle).toBe(false);
});

test('maskConfiguration should mask sensitive data', async () => {
  googlechat.configuration = configurationValid;
  const masked = googlechat.maskConfiguration();
  expect(masked.url).toBe('[REDACTED]');
});

test('buildMessageBody should include thread key when configured', async () => {
  googlechat.configuration = configurationValid;
  expect(googlechat.buildMessageBody('Test message')).toEqual({
    text: 'Test message',
    thread: {
      threadKey: 'drydock-thread',
    },
  });
});

test('buildMessageBody should omit thread when not configured', async () => {
  googlechat.configuration = {
    url: configurationValid.url,
  };
  expect(googlechat.buildMessageBody('Test message')).toEqual({
    text: 'Test message',
  });
});

test('buildWebhookUrl should keep base URL when message reply option is missing', async () => {
  googlechat.configuration = {
    url: configurationValid.url,
  };
  expect(googlechat.buildWebhookUrl()).toEqual(configurationValid.url);
});

test('buildWebhookUrl should append message reply option when configured', async () => {
  googlechat.configuration = configurationValid;
  expect(googlechat.buildWebhookUrl()).toEqual(
    'https://chat.googleapis.com/v1/spaces/AAA/messages?key=key123&token=token123&messageReplyOption=REPLY_MESSAGE_OR_FAIL',
  );
});

test('trigger should send title and body when disabletitle is false', async () => {
  googlechat.configuration = configurationValid;
  googlechat.postMessage = vi.fn();
  await googlechat.trigger({});
  expect(googlechat.postMessage).toHaveBeenCalledWith('Test Title\n\nTest Body');
});

test('trigger should send body only when disabletitle is true', async () => {
  googlechat.configuration = {
    ...configurationValid,
    disabletitle: true,
  };
  googlechat.postMessage = vi.fn();
  await googlechat.trigger({});
  expect(googlechat.postMessage).toHaveBeenCalledWith('Test Body');
});

test('triggerBatch should send formatted batch message', async () => {
  googlechat.configuration = configurationValid;
  googlechat.postMessage = vi.fn();
  await googlechat.triggerBatch([{ name: 'container1' }, { name: 'container2' }]);
  expect(googlechat.postMessage).toHaveBeenCalledWith(
    'Batch Title\n\n- Test Body\n\n- Test Body\n',
  );
});

test('postMessage should call Google Chat webhook endpoint', async () => {
  const { default: axios } = await import('axios');
  googlechat.configuration = configurationValid;
  await googlechat.postMessage('Message to Google Chat');
  expect(axios.post).toHaveBeenCalledWith(
    'https://chat.googleapis.com/v1/spaces/AAA/messages?key=key123&token=token123&messageReplyOption=REPLY_MESSAGE_OR_FAIL',
    {
      text: 'Message to Google Chat',
      thread: {
        threadKey: 'drydock-thread',
      },
    },
    {
      headers: {
        'content-type': 'application/json',
      },
      timeout: 30000,
      beforeRedirect: rejectBodyDroppingRedirect,
    },
  );
});

test('postMessage should reject when Google Chat webhook returns 4xx', async () => {
  const { default: axios } = await import('axios');
  rejectOnceWithHttpStatus(axios.post, 'Google Chat webhook failed with 400', 400);
  googlechat.configuration = configurationValid;

  await expect(googlechat.postMessage('Message to Google Chat')).rejects.toThrow(
    'Google Chat webhook failed with 400',
  );
});
