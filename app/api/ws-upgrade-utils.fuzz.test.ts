import type { IncomingMessage } from 'node:http';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      // On, so a rejected origin also runs the header logging path.
      isLevelEnabled: () => true,
    }),
  },
}));

import {
  getClientRateLimitKey,
  getDefaultRateLimitKey,
  isOriginAllowed,
  isSecureUpgradeRequest,
  type UpgradeRequest,
} from './ws-upgrade-utils.js';

function upgrade(headers: unknown, socket: unknown): UpgradeRequest {
  return { headers, socket } as unknown as IncomingMessage as UpgradeRequest;
}

const hostName = fc.stringMatching(/^[a-z]{1,8}\.[a-z]{2,4}$/);
// Never a default port: a browser leaves those out of both Origin and Host.
const host = fc
  .tuple(hostName, fc.option(fc.integer({ min: 1024, max: 65_535 })))
  .map(([name, port]) => (port === null ? name : `${name}:${port}`));

const knownHost = fc.constantFrom('dd.example', 'dd.example:3000', 'evil.example', '[::1]:3000');

const headerText = fc.oneof(
  knownHost,
  knownHost.map((name) => `http://${name}`),
  knownHost.map((name) => `https://${name}`),
  fc.constantFrom(
    '',
    ' ',
    ',',
    ', ,',
    'null',
    'http',
    'https',
    'ws',
    'wss',
    'https, http',
    ',https',
    'file:///etc',
    'http://[',
    'http://a b',
  ),
  fc.string({ unit: 'binary', maxLength: 60 }),
  fc
    .tuple(fc.constantFrom('a', ',', ', ', '10.0.0.1,', ' '), fc.integer({ min: 500, max: 5000 }))
    .map(([part, count]) => part.repeat(count)),
);

const headerValue = fc.oneof(
  { weight: 5, arbitrary: headerText },
  { weight: 1, arbitrary: fc.array(headerText, { maxLength: 3 }) },
  { weight: 1, arbitrary: fc.constant(undefined) },
);

const FORWARDED_HEADERS = [
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-for',
  'x-forwarded-port',
  'x-real-ip',
  'forwarded',
] as const;

// Names drawn from a small shared pool, so an origin often matches one of the
// direct or forwarded hosts and the decision can actually go either way.
const pooledName = fc.constantFrom('dd.example', 'evil.example');
const pooledOrigin = fc
  .tuple(fc.constantFrom('http', 'https'), pooledName)
  .map(([scheme, name]) => `${scheme}://${name}`);
const usually = (arbitrary: fc.Arbitrary<string>) =>
  fc.oneof({ weight: 3, arbitrary }, { weight: 1, arbitrary: headerValue });

const forwardedHeaders = fc
  .tuple(
    fc.dictionary(fc.constantFrom(...FORWARDED_HEADERS), headerValue),
    fc.record(
      {
        'x-forwarded-host': usually(pooledName),
        'x-forwarded-proto': usually(fc.constantFrom('http', 'https')),
      },
      { requiredKeys: [] },
    ),
  )
  .map(([odd, plausible]) => ({ ...odd, ...plausible }));
const directHeaders = fc.record(
  { origin: usually(pooledOrigin), host: usually(pooledName) },
  { requiredKeys: [] },
);

const socket = fc.oneof(
  fc.constant(undefined),
  fc.record(
    {
      encrypted: fc.oneof(fc.boolean(), fc.constant(undefined)),
      remoteAddress: fc.oneof(
        fc.ipV4(),
        fc.ipV6(),
        fc.string({ maxLength: 30 }),
        fc.constantFrom('', '  ', '::ffff:10.0.0.1', 'fe80::1%eth0'),
        fc.constant(undefined),
      ),
    },
    { requiredKeys: [] },
  ),
);

const trustOff = fc.constantFrom<Record<string, unknown> | undefined>(
  undefined,
  {},
  { trustproxy: false },
  { trustproxy: 0 },
  { trustproxy: -1 },
  { trustproxy: '' },
  { trustproxy: '  ' },
  { trustproxy: '0' },
  { trustproxy: ' FALSE ' },
);

const anyTrust = fc.oneof(
  trustOff,
  fc
    .oneof(
      fc.constant(true),
      fc.integer({ min: 1, max: 5 }),
      fc.constantFrom('1', 'true', 'loopback', 'uniquelocal, 10.0.0.1', '10.0.0.0/8', ','),
      fc.string({ unit: 'binary', maxLength: 30 }),
    )
    .map((trustproxy) => ({ trustproxy })),
);

describe('WebSocket upgrade header fuzz tests', () => {
  it('keeps the documented example', () => {
    const request = upgrade({ origin: 'http://dd.example', host: 'dd.example' }, {});
    expect(isOriginAllowed(request)).toBe(true);
  });

  fcTest.prop([fc.tuple(directHeaders, forwardedHeaders), socket, anyTrust])(
    'odd headers never make a decision throw',
    ([direct, forwarded], connection, configuration) => {
      const request = upgrade({ ...direct, ...forwarded }, connection);
      expect(typeof isOriginAllowed(request, configuration)).toBe('boolean');
      expect(typeof isSecureUpgradeRequest(request, configuration)).toBe('boolean');
      expect(getDefaultRateLimitKey(request)).toMatch(/^ip:/);
      expect(getClientRateLimitKey(request, configuration)).toMatch(/^ip:/);
    },
  );

  fcTest.prop([directHeaders, forwardedHeaders, socket, trustOff])(
    'with trust proxy off, forwarded headers change nothing',
    (direct, forwarded, connection, configuration) => {
      const plain = upgrade(direct, connection);
      const spoofed = upgrade({ ...direct, ...forwarded }, connection);
      expect(isOriginAllowed(spoofed, configuration)).toBe(isOriginAllowed(plain, configuration));
      expect(isSecureUpgradeRequest(spoofed, configuration)).toBe(connection?.encrypted === true);
      expect(getClientRateLimitKey(spoofed, configuration)).toBe(getDefaultRateLimitKey(plain));
    },
  );

  fcTest.prop([host, fc.boolean(), fc.constantFrom('http', 'https'), trustOff])(
    'a same-host origin is allowed exactly when its scheme matches the socket',
    (name, encrypted, scheme, configuration) => {
      const request = upgrade({ origin: `${scheme}://${name}`, host: name }, { encrypted });
      expect(isOriginAllowed(request, configuration)).toBe((scheme === 'https') === encrypted);
    },
  );

  fcTest.prop([host, host, fc.boolean(), fc.constantFrom('http', 'https'), anyTrust])(
    'an origin from another host is refused when nothing forwards a host',
    (server, other, encrypted, scheme, configuration) => {
      fc.pre(server !== other);
      const request = upgrade(
        { origin: `${scheme}://${other}`, host: server, 'x-forwarded-proto': scheme },
        { encrypted },
      );
      expect(isOriginAllowed(request, configuration)).toBe(false);
    },
  );

  fcTest.prop([
    fc.integer({ min: 1, max: 3 }),
    fc.array(fc.ipV4(), { minLength: 3, maxLength: 3 }),
    fc.array(fc.string({ unit: 'binary', maxLength: 30 }), { maxLength: 4 }),
    fc.ipV4(),
  ])(
    'entries a client adds ahead of the trusted hops never change its rate-limit key',
    (hops, chain, added, remoteAddress) => {
      const trusted = chain.slice(0, hops);
      const keyFor = (entries: string[]) =>
        getClientRateLimitKey(
          upgrade({ 'x-forwarded-for': entries.join(', ') }, { remoteAddress }),
          { trustproxy: hops },
        );
      expect(keyFor([...added, ...trusted])).toBe(keyFor(trusted));
    },
  );

  fcTest.prop([fc.stringMatching(/^[g-z]{3,12}$/), headerValue, fc.ipV4()])(
    'an unusable trust list falls back to the socket address',
    (trustproxy, forwardedFor, remoteAddress) => {
      const request = upgrade({ 'x-forwarded-for': forwardedFor }, { remoteAddress });
      expect(getClientRateLimitKey(request, { trustproxy })).toBe(getDefaultRateLimitKey(request));
    },
  );
});
