import { fc, test as fcTest } from '@fast-check/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as configuration from '../../../configuration/index.js';

// The session limit validates stored legacy users against the TOTP store.
vi.mock('../../../store/totp.js', () => ({
  getSubjectVersion: vi.fn(() => 0),
  getFactorBySubject: vi.fn(() => undefined),
  hasEnrolledUsername: vi.fn(() => false),
}));

vi.mock('../../../prometheus/auth.js', () => ({
  recordAuthLogin: vi.fn(),
  observeAuthLoginDuration: vi.fn(),
}));

import Oidc from './Oidc.js';

const IDP_ORIGIN = 'https://idp.example.com';
const IDP_ENDPOINT = `${IDP_ORIGIN}/oauth2/authorize`;
const APP_ORIGIN = 'https://dd.example.com';
const RELATIVE_BASE = 'http://relative.invalid';

function createOidc(): Oidc {
  const oidc = new Oidc() as unknown as Record<string, unknown>;
  oidc.name = 'default';
  oidc.type = 'oidc';
  oidc.configuration = {
    clientid: 'dd-client',
    discovery: `${IDP_ORIGIN}/.well-known/openid-configuration`,
    redirect: false,
    timeout: 5000,
  };
  oidc.client = {
    serverMetadata: () => ({ authorization_endpoint: IDP_ENDPOINT, issuer: IDP_ORIGIN }),
  };
  oidc.log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  return oidc as unknown as Oidc;
}

const hostLike = fc.constantFrom(
  'idp.example.com',
  'IDP.EXAMPLE.COM',
  'idp.example.com.',
  'idp.example.com.evil.example',
  'evil.example',
  'evil.example\\@idp.example.com',
  'idp.example.com@evil.example',
  'idp.example.com%2f@evil.example',
  'idp.example.com:443',
  'idp.example.com:444',
  'idp.example.com:80',
  '[::1]',
  '127.0.0.1',
  'xn--idp-example.com',
  'idp。example。com',
  'idp.example.com\t',
  'idp.example.com\n.evil.example',
);
const pathLike = fc.constantFrom(
  '/oauth2/authorize',
  '/oauth2/authorize/',
  '/oauth2/authorize//',
  '/oauth2/../oauth2/authorize',
  '/oauth2/authorize/../../evil',
  '/OAuth2/authorize',
  '/oauth2/authorize%2f',
  '/%2e%2e/oauth2/authorize',
  '/oauth2\\authorize',
  '//evil.example/oauth2/authorize',
  '',
  '/',
);
const suffixLike = fc.constantFrom('', '?x=1', '?redirect=https://evil.example', '#frag', '?', '#');
const authUrlText = fc.oneof(
  fc.webUrl(),
  fc
    .tuple(
      fc.constantFrom('https', 'http', 'HTTPS', 'javascript', 'data', 'file', 'ftp', 'wss', ''),
      hostLike,
      pathLike,
      suffixLike,
    )
    .map(([scheme, host, urlPath, suffix]) => `${scheme}://${host}${urlPath}${suffix}`),
  fc.constantFrom(
    '//evil.example/oauth2/authorize',
    '\\\\evil.example\\oauth2\\authorize',
    '/\\evil.example',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'https:evil.example',
    'https:/evil.example',
    'https:\\\\evil.example',
    `${IDP_ENDPOINT}`,
    `${IDP_ENDPOINT}/`,
    `${IDP_ENDPOINT}?state=1`,
    `${IDP_ENDPOINT}%0d%0aLocation:%20https://evil.example`,
  ),
  fc.string(),
);

function parseUrl(text: string): URL | undefined {
  try {
    return new URL(text);
  } catch {
    return undefined;
  }
}

describe('OIDC redirect fuzz tests', () => {
  it('allows the authorization endpoint itself, with a query', () => {
    const oidc = createOidc();
    expect(oidc.isAllowedAuthorizationRedirect(new URL(`${IDP_ENDPOINT}?state=1`))).toBe(true);
  });

  fcTest.prop([authUrlText])(
    'an authorization redirect is only allowed to the identity provider host, over http(s)',
    (text) => {
      const url = parseUrl(text);
      fc.pre(url !== undefined);
      const oidc = createOidc();
      const allowed = oidc.isAllowedAuthorizationRedirect(url as URL);
      expect(typeof allowed).toBe('boolean');
      if (allowed) {
        const parsed = url as URL;
        expect(['http:', 'https:']).toContain(parsed.protocol);
        expect(parsed.origin).toBe(IDP_ORIGIN);
        expect(parsed.host).toBe('idp.example.com');
        expect(parsed.pathname.replace(/\/+$/, '')).toBe('/oauth2/authorize');
      }
    },
  );

  fcTest.prop([authUrlText])(
    'with no authorization endpoint metadata nothing is allowed',
    (text) => {
      const url = parseUrl(text);
      fc.pre(url !== undefined);
      const oidc = createOidc() as unknown as {
        client: unknown;
        isAllowedAuthorizationRedirect(u: URL): boolean;
      };
      oidc.client = { serverMetadata: () => ({ issuer: IDP_ORIGIN }) };
      expect(oidc.isAllowedAuthorizationRedirect(url as URL)).toBe(false);
    },
  );

  describe('post-login redirect', () => {
    const previous = {
      publicUrl: configuration.ddEnvVars.DD_PUBLIC_URL,
      basePath: configuration.ddEnvVars.DD_SERVER_BASEPATH,
    };

    afterEach(() => {
      for (const [key, value] of [
        ['DD_PUBLIC_URL', previous.publicUrl],
        ['DD_SERVER_BASEPATH', previous.basePath],
      ] as const) {
        if (value === undefined) {
          delete configuration.ddEnvVars[key];
        } else {
          configuration.ddEnvVars[key] = value;
        }
      }
    });

    const requestHostArb = fc.oneof(
      fc.domain(),
      fc.constantFrom(
        'dd.example.com',
        'DD.Example.COM',
        'evil.example',
        'dd.example.com@evil.example',
        'evil.example\\@dd.example.com',
        '//evil.example',
        '\\\\evil.example',
        '/\\evil.example',
        'evil.example/',
        'evil.example?x',
        'evil.example#x',
        '[::1]',
        '127.0.0.1',
        '',
      ),
      fc.string(),
    );
    const protocolArb = fc.oneof(
      fc.constantFrom('http', 'https', 'javascript', 'data', 'file', 'ftp', 'HTTPS', ''),
      fc.string(),
    );
    const publicUrlArb = fc.oneof(
      fc.constant(undefined),
      fc.constantFrom(
        APP_ORIGIN,
        `${APP_ORIGIN}/ignored/path`,
        'not a url',
        'javascript:alert(1)',
        '//evil.example',
        'https://user:pw@evil.example',
        '',
        '   ',
      ),
      fc.webUrl(),
      fc.string(),
    );
    const basePathArb = fc.oneof(
      fc.constantFrom(
        '',
        '/',
        '/drydock',
        'drydock/',
        '//evil.example',
        '/\\evil.example',
        '/a/../b',
      ),
      fc.string({ maxLength: 20 }),
    );

    fcTest.prop([requestHostArb, protocolArb, publicUrlArb, basePathArb])(
      'the redirect after login is relative or on the configured or requesting origin, never another host',
      (hostname, protocol, publicUrl, basePath) => {
        fc.pre(configuration.normalizeServerBasePath(basePath) !== undefined);
        if (publicUrl === undefined) {
          delete configuration.ddEnvVars.DD_PUBLIC_URL;
        } else {
          configuration.ddEnvVars.DD_PUBLIC_URL = publicUrl;
        }
        configuration.ddEnvVars.DD_SERVER_BASEPATH = basePath;

        const oidc = createOidc();
        const redirect = vi.fn();
        const req = { protocol, hostname, session: {} } as never;
        oidc.completeLogin(req, { redirect } as never, { username: 'u' }, 0n);

        expect(redirect).toHaveBeenCalledTimes(1);
        const target = redirect.mock.calls[0][0] as unknown;
        expect(typeof target).toBe('string');
        const resolved = new URL(target as string, RELATIVE_BASE);

        const allowedOrigins = new Set<string>([RELATIVE_BASE]);
        const configured = parseUrl((publicUrl ?? '').trim());
        if (configured && ['http:', 'https:'].includes(configured.protocol)) {
          allowedOrigins.add(configured.origin);
        }
        // With no usable public URL the origin comes from the request the user actually made.
        const requested = parseUrl(`${protocol}://${hostname}`);
        if (requested && ['http:', 'https:'].includes(requested.protocol)) {
          allowedOrigins.add(requested.origin);
        }
        expect(allowedOrigins.has(resolved.origin)).toBe(true);
        expect(resolved.username).toBe('');
        expect(resolved.password).toBe('');
        expect(['http:', 'https:']).toContain(resolved.protocol);
        // A relative target stays a path on this host, never scheme-relative or backslash-relative.
        if (!/^https?:\/\//i.test(target as string)) {
          expect(target).toMatch(/^\/(?![/\\])/);
        }
      },
    );
  });
});
