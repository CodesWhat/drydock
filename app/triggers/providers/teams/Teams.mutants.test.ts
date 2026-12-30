import { beforeEach, describe, expect, test, vi } from 'vitest';
import { rejectBodyDroppingRedirect } from '../post-redirect-guard.js';

vi.mock('axios', () => ({
  default: {
    post: vi.fn().mockResolvedValue({ data: {} }),
  },
}));

import Teams from './Teams.js';

const URL_VALID =
  'https://prod-00.westus.logic.azure.com/workflows/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/triggers/manual/paths/invoke';

const teams = new Teams();

beforeEach(() => {
  vi.clearAllMocks();
  teams.configuration = {
    url: URL_VALID,
    cardversion: '1.4',
    simpletitle: 'Title',
    simplebody: 'Body',
    disabletitle: false,
  } as never;
  teams.postMessage = vi.fn();
});

describe('Teams mutants', () => {
  describe('configuration schema', () => {
    test('requires an https webhook url', () => {
      expect(() => teams.validateConfiguration({ url: 'http://example.test/hook' })).toThrow();
      expect(() => teams.validateConfiguration({ url: 'ftp://example.test/hook' })).toThrow();
      expect(teams.validateConfiguration({ url: URL_VALID }).url).toBe(URL_VALID);
    });

    test('defaults leave the title enabled', () => {
      const validated = teams.validateConfiguration({ url: URL_VALID });
      expect(validated.disabletitle).toBe(false);
      expect(validated.cardversion).toBe('1.4');
    });

    test('accepts an explicit disabletitle', () => {
      expect(teams.validateConfiguration({ url: URL_VALID, disabletitle: true }).disabletitle).toBe(
        true,
      );
    });
  });

  describe('trigger result link', () => {
    test('posts without a link for a container with no result', async () => {
      await teams.trigger({});
      expect(teams.postMessage).toHaveBeenCalledTimes(1);
      expect((teams.postMessage as ReturnType<typeof vi.fn>).mock.calls[0]).toHaveLength(1);
    });

    test.each([
      ['a result with no link', { result: {} }],
      ['an empty link', { result: { link: '' } }],
      ['a numeric link', { result: { link: 42 } }],
      ['an array link', { result: { link: ['https://example.test/release'] } }],
      ['an object link', { result: { link: { length: 3 } } }],
    ])('posts without a link for %s', async (_label, container) => {
      await teams.trigger(container);
      expect((teams.postMessage as ReturnType<typeof vi.fn>).mock.calls[0]).toHaveLength(1);
    });

    test('posts the link when it is a non-empty string', async () => {
      await teams.trigger({ result: { link: 'https://example.test/release' } });
      expect((teams.postMessage as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe(
        'https://example.test/release',
      );
    });
  });

  describe('postMessage', () => {
    test('posts the card as JSON to the webhook with a timeout', async () => {
      const { default: axios } = await import('axios');
      teams.postMessage = Teams.prototype.postMessage;
      await teams.postMessage('hello', 'https://example.test/release');
      expect(axios.post).toHaveBeenCalledWith(
        URL_VALID,
        teams.buildMessageBody('hello', 'https://example.test/release'),
        {
          headers: { 'content-type': 'application/json' },
          timeout: expect.any(Number),
          beforeRedirect: rejectBodyDroppingRedirect,
        },
      );
    });

    test('buildMessageBody adds no actions without a link', () => {
      const body = teams.buildMessageBody('hello');
      expect(body.attachments[0].content).not.toHaveProperty('actions');
    });
  });
});
