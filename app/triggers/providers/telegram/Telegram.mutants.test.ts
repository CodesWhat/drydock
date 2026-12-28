import { beforeEach, describe, expect, test, vi } from 'vitest';
import { rejectBodyDroppingRedirect } from '../post-redirect-guard.js';

vi.mock('axios', () => ({
  default: {
    post: vi.fn().mockResolvedValue({ data: { ok: true } }),
  },
}));

import Telegram from './Telegram.js';

const telegram = new Telegram();

const SPECIALS = `a&b<c>d"e'f`;
const ESCAPED = 'a&amp;b&lt;c&gt;d&quot;e&#039;f';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Telegram mutants', () => {
  describe('configuration defaults', () => {
    test('title is enabled and Markdown is the default message format', () => {
      const validated = telegram.validateConfiguration({ bottoken: 'bot', chatid: '1' });
      expect(validated.disabletitle).toBe(false);
      expect(validated.messageformat).toBe('Markdown');
    });

    test.each(['Markdown', 'HTML'])('accepts the %s message format', (messageformat) => {
      expect(
        telegram.validateConfiguration({ bottoken: 'bot', chatid: '1', messageformat })
          .messageformat,
      ).toBe(messageformat);
    });

    test('accepts a message format in any case', () => {
      expect(
        telegram.validateConfiguration({ bottoken: 'bot', chatid: '1', messageformat: 'html' })
          .messageformat,
      ).toBe('HTML');
      expect(
        telegram.validateConfiguration({ bottoken: 'bot', chatid: '1', messageformat: 'MARKDOWN' })
          .messageformat,
      ).toBe('Markdown');
    });

    test.each(['', 'Plain', 'MarkdownV2'])('rejects the %j message format', (messageformat) => {
      expect(() =>
        telegram.validateConfiguration({ bottoken: 'bot', chatid: '1', messageformat }),
      ).toThrow();
    });

    test('accepts an explicit disabletitle', () => {
      expect(
        telegram.validateConfiguration({ bottoken: 'bot', chatid: '1', disabletitle: true })
          .disabletitle,
      ).toBe(true);
    });
  });

  describe('HTML escaping', () => {
    beforeEach(() => {
      telegram.configuration = {
        messageformat: 'HTML',
        simpletitle: SPECIALS,
        simplebody: SPECIALS,
        disabletitle: false,
      } as never;
      telegram.sendMessage = vi.fn();
    });

    test('escapes every HTML special character in a bare body', async () => {
      (telegram.configuration as Record<string, unknown>).disabletitle = true;
      await telegram.trigger({});
      expect(telegram.sendMessage).toHaveBeenCalledWith(ESCAPED);
    });

    test('escapes the bold title and the body', async () => {
      await telegram.trigger({});
      expect(telegram.sendMessage).toHaveBeenCalledWith(`<b>${ESCAPED}</b>\n\n${ESCAPED}`);
    });

    test('escapes ampersands once and in order', async () => {
      (telegram.configuration as Record<string, unknown>).simplebody = '&lt; & <';
      (telegram.configuration as Record<string, unknown>).disabletitle = true;
      await telegram.trigger({});
      expect(telegram.sendMessage).toHaveBeenCalledWith('&amp;lt; &amp; &lt;');
    });
  });

  test('sendMessage posts to the bot endpoint with the parse mode and returns the body', async () => {
    const { default: axios } = await import('axios');
    const sender = new Telegram();
    sender.configuration = {
      bottoken: 'bot-id',
      chatid: '42',
      messageformat: 'HTML',
    } as never;
    sender.initTrigger();
    await expect(sender.sendMessage('hello')).resolves.toStrictEqual({ ok: true });
    expect(axios.post).toHaveBeenCalledWith(
      'https://api.telegram.org/botbot-id/sendMessage',
      { chat_id: '42', text: 'hello', parse_mode: 'HTML' },
      { timeout: expect.any(Number), beforeRedirect: rejectBodyDroppingRedirect },
    );
  });
});
