import { rejectOnceWithHttpStatus } from '../../../test/notification-provider-mocks.js';
import { rejectBodyDroppingRedirect } from '../post-redirect-guard.js';
import Discord from './Discord.js';

// Mock axios
vi.mock('axios', () => ({ default: vi.fn().mockResolvedValue({ data: {} }) }));

describe('Discord Trigger', () => {
  let discord;

  beforeEach(async () => {
    discord = new Discord();
    vi.clearAllMocks();
  });

  test('should create instance', async () => {
    expect(discord).toBeDefined();
    expect(discord).toBeInstanceOf(Discord);
  });

  test('should have correct configuration schema', async () => {
    const schema = discord.getConfigurationSchema();
    expect(schema).toBeDefined();
  });

  test('should validate configuration with webhook URL', async () => {
    const config = {
      url: 'https://discord.com/api/webhooks/123/abc',
    };

    expect(() => discord.validateConfiguration(config)).not.toThrow();
  });

  test('should reject non-https webhook URLs', async () => {
    const config = {
      url: 'git://discord.com/api/webhooks/123/abc',
    };

    expect(() => discord.validateConfiguration(config)).toThrow();
  });

  test('should apply default configuration values', async () => {
    const validated = discord.validateConfiguration({
      url: 'https://discord.com/api/webhooks/123/abc',
    });

    expect(validated.botusername).toBe('drydock');
    expect(validated.cardcolor).toBe(65280);
    expect(validated.cardlabel).toBe('');
  });

  test('should throw error when webhook URL is missing', async () => {
    const config = {};

    expect(() => discord.validateConfiguration(config)).toThrow();
  });

  test('should mask configuration URL', async () => {
    discord.configuration = {
      url: 'https://discord.com/api/webhooks/123/secret',
    };
    const masked = discord.maskConfiguration();
    expect(masked.url).toBe('[REDACTED]');
  });

  test('should trigger with container', async () => {
    discord.configuration = {
      url: 'https://discord.com/api/webhooks/123/abc',
    };
    discord.renderSimpleTitle = vi.fn().mockReturnValue('Title');
    discord.renderSimpleBody = vi.fn().mockReturnValue('Body');
    const container = { name: 'test' };

    await discord.trigger(container);
    expect(discord.renderSimpleTitle).toHaveBeenCalledWith(container);
    expect(discord.renderSimpleBody).toHaveBeenCalledWith(container);
  });

  test('should trigger batch with containers', async () => {
    discord.configuration = {
      url: 'https://discord.com/api/webhooks/123/abc',
    };
    discord.renderBatchTitle = vi.fn().mockReturnValue('Batch Title');
    discord.renderBatchBody = vi.fn().mockReturnValue('Batch Body');
    const containers = [{ name: 'test1' }, { name: 'test2' }];

    await discord.triggerBatch(containers);
    expect(discord.renderBatchTitle).toHaveBeenCalledWith(containers, undefined);
    expect(discord.renderBatchBody).toHaveBeenCalledWith(containers, undefined);
  });

  test('should send message with custom configuration', async () => {
    const { default: axios } = await import('axios');
    discord.configuration = {
      url: 'https://discord.com/api/webhooks/123/abc',
      botusername: 'CustomBot',
      cardcolor: 16711680,
      cardlabel: 'Updates',
    };

    await discord.sendMessage('Test Title', 'Test Body');
    expect(axios).toHaveBeenCalledWith({
      method: 'POST',
      url: 'https://discord.com/api/webhooks/123/abc',
      data: {
        username: 'CustomBot',
        embeds: [
          {
            title: 'Test Title',
            color: 16711680,
            fields: [
              {
                name: 'Updates',
                value: 'Test Body',
              },
            ],
          },
        ],
      },
      timeout: 30000,
      beforeRedirect: rejectBodyDroppingRedirect,
    });
  });
});

test('sendMessage should reject when Discord webhook returns 5xx', async () => {
  const { default: axios } = await import('axios');
  const discordTrigger = new Discord();
  rejectOnceWithHttpStatus(axios, 'Discord webhook failed with 500', 500);
  discordTrigger.configuration = {
    url: 'https://discord.com/api/webhooks/123/abc',
    botusername: 'drydock',
    cardcolor: 65280,
    cardlabel: '',
  };

  await expect(discordTrigger.sendMessage('Title', 'Body')).rejects.toThrow(
    'Discord webhook failed with 500',
  );
});
