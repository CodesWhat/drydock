import nodemailer from 'nodemailer';
import Smtp from './Smtp.js';

vi.mock('nodemailer', () => ({
  default: { createTransport: vi.fn() },
}));

const createTransport = vi.mocked(nodemailer.createTransport);

const baseConfiguration = {
  host: 'smtp.example.com',
  port: '587',
  from: 'from@example.com',
  to: 'to@example.com',
};

function build(configuration: Record<string, unknown> = {}) {
  const smtp = new Smtp();
  smtp.configuration = smtp.validateConfiguration({
    ...baseConfiguration,
    ...configuration,
  }) as never;
  return smtp;
}

function validationMessage(configuration: Record<string, unknown>): string {
  try {
    new Smtp().validateConfiguration({ ...baseConfiguration, ...configuration });
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected validation to fail');
}

describe('Smtp mutation guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createTransport.mockReturnValue({ sendMail: vi.fn() } as never);
  });

  describe('transport options', () => {
    test('passes host, port, auth and tls settings through exactly', () => {
      const smtp = build({
        user: 'mailer',
        pass: ['s', 'e', 'c'].join(''),
        tls: { enabled: true, verify: false },
      });
      smtp.initTrigger();
      expect(createTransport).toHaveBeenCalledTimes(1);
      expect(createTransport).toHaveBeenCalledWith({
        host: 'smtp.example.com',
        port: 587,
        auth: { user: 'mailer', pass: ['s', 'e', 'c'].join('') },
        secure: true,
        tls: { rejectUnauthorized: false },
      });
    });

    test('defaults to a plain connection that verifies certificates', () => {
      const smtp = build();
      smtp.initTrigger();
      expect(createTransport).toHaveBeenCalledWith({
        host: 'smtp.example.com',
        port: 587,
        auth: undefined,
        secure: false,
        tls: { rejectUnauthorized: true },
      });
    });

    test('sends auth when only a user is configured', () => {
      const smtp = build({ user: 'mailer' });
      smtp.initTrigger();
      expect(createTransport.mock.calls[0][0]).toMatchObject({
        auth: { user: 'mailer', pass: undefined },
      });
    });

    test('sends auth when only a password is configured', () => {
      const secret = ['p', 'w'].join('');
      const smtp = build({ pass: secret });
      smtp.initTrigger();
      expect(createTransport.mock.calls[0][0]).toMatchObject({
        auth: { user: undefined, pass: secret },
      });
    });

    test('sends no auth when neither user nor password is configured', () => {
      const smtp = build();
      smtp.initTrigger();
      expect((createTransport.mock.calls[0][0] as { auth?: unknown }).auth).toBeUndefined();
    });

    test('verifies certificates when tls verify is left unset', () => {
      const smtp = build();
      smtp.configuration = {
        ...smtp.configuration,
        tls: { enabled: true },
      } as never;
      smtp.initTrigger();
      expect(createTransport.mock.calls[0][0]).toMatchObject({
        secure: true,
        tls: { rejectUnauthorized: true },
      });
    });

    test('falls back to verifying certificates when tls is missing entirely', () => {
      const smtp = build();
      smtp.configuration = { ...smtp.configuration, tls: undefined } as never;
      smtp.initTrigger();
      const options = createTransport.mock.calls[0][0] as { secure?: boolean; tls: unknown };
      expect(options.secure).toBeUndefined();
      expect(options.tls).toEqual({ rejectUnauthorized: true });
    });
  });

  describe('message headers', () => {
    const container = {
      id: 'c1',
      name: 'web',
      watcher: 'local',
      image: {
        id: 'img',
        registry: { url: 'registry.example.com' },
        name: 'web',
        tag: { value: '1.0.0', semver: true },
        digest: { watch: false },
        architecture: 'amd64',
        os: 'linux',
      },
      updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
    };

    test('trigger sends from, to, subject and text and nothing else', async () => {
      const smtp = build({ from: 'Alerts <from@example.com>' });
      const sendMail = vi.fn().mockResolvedValue({ messageId: 'm1' });
      (smtp as unknown as { transporter: unknown }).transporter = { sendMail };
      await smtp.trigger(container as never);
      expect(sendMail).toHaveBeenCalledTimes(1);
      const message = sendMail.mock.calls[0][0];
      expect(Object.keys(message).sort()).toEqual(['from', 'subject', 'text', 'to']);
      expect(message.from).toBe('"Alerts" <from@example.com>');
      expect(message.to).toBe('to@example.com');
      expect(message.subject).toBe('New tag found for container web');
      expect(message.text).toBe('Container web running with tag 1.0.0 can be updated to tag 2.0.0');
    });

    test('triggerBatch sends from, to, subject and text and nothing else', async () => {
      const smtp = build();
      const sendMail = vi.fn().mockResolvedValue({ messageId: 'm2' });
      (smtp as unknown as { transporter: unknown }).transporter = { sendMail };
      await smtp.triggerBatch([container, { ...container, name: 'db' }] as never);
      const message = sendMail.mock.calls[0][0];
      expect(Object.keys(message).sort()).toEqual(['from', 'subject', 'text', 'to']);
      expect(message.from).toBe('from@example.com');
      expect(message.to).toBe('to@example.com');
      expect(message.subject).toBe('2 updates available');
      expect(message.text).toContain('web');
      expect(message.text).toContain('db');
    });

    test('trigger returns what the transport resolves', async () => {
      const smtp = build();
      const result = { messageId: 'abc' };
      (smtp as unknown as { transporter: unknown }).transporter = {
        sendMail: vi.fn().mockResolvedValue(result),
      };
      await expect(smtp.trigger(container as never)).resolves.toBe(result);
      await expect(smtp.triggerBatch([container] as never)).resolves.toBe(result);
    });
  });

  describe('configuration schema', () => {
    test('does not allow custom tlds unless asked to', () => {
      expect(build().configuration.allowcustomtld).toBe(false);
      expect(() => build({ from: 'a@host.invalidtld' })).toThrow();
      expect(() => build({ to: 'a@host.invalidtld' })).toThrow();
      expect(build({ allowcustomtld: true, from: 'a@host.invalidtld' }).configuration.from).toBe(
        'a@host.invalidtld',
      );
    });

    test('defaults tls to disabled with verification on', () => {
      expect(build().configuration.tls).toEqual({ enabled: false, verify: true });
      expect(build({ tls: {} }).configuration.tls).toEqual({ enabled: false, verify: true });
      expect(build({ tls: { enabled: true } }).configuration.tls).toEqual({
        enabled: true,
        verify: true,
      });
    });

    test('reports a malformed from address as an email error', () => {
      expect(validationMessage({ from: 'not-an-address' })).toBe('"from" must be a valid email');
    });

    test('reports a malformed to address as an email error', () => {
      expect(validationMessage({ to: 'not-an-address' })).toBe('"to" must be a valid email');
    });

    test('rejects a from address whose mailbox fails email validation', () => {
      expect(validationMessage({ from: 'plain-text-without-at' })).toContain('valid email');
      expect(validationMessage({ from: 'Name <no-at-sign>' })).toContain('valid email');
    });
  });

  describe('normalizeFromAddress', () => {
    const smtp = new Smtp();

    test.each([
      ['', null],
      ['Name <>', null],
      ['a b@example.com', null],
      ['Name <a b@example.com>', null],
      ['a<b@example.com', null],
      ['Name <a<b@example.com>', null],
      ['a>b@example.com', null],
      ['Name <a>b@example.com>', null],
      ['nobody', null],
      ['Name <nobody>', null],
      ['user@example.invalidtld', null],
      ['Name\r<a@example.com>', null],
      ['a@example.com', 'a@example.com'],
      ['Name <a@example.com>', '"Name" <a@example.com>'],
    ])('normalizes %j to %j', (input, expected) => {
      expect(smtp.normalizeFromAddress(input, false)).toBe(expected);
    });

    test('accepts a custom tld only when allowed', () => {
      expect(smtp.normalizeFromAddress('a@example.invalidtld', true)).toBe('a@example.invalidtld');
      expect(smtp.normalizeFromAddress('Me <a@example.invalidtld>', true)).toBe(
        '"Me" <a@example.invalidtld>',
      );
    });
  });
});
