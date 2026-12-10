import { vi } from 'vitest';
import { scrubAuthorizationHeaderValues } from './auth-redaction.js';

describe('scrubAuthorizationHeaderValues', () => {
  test('redacts bearer authorization header values in diagnostic strings', () => {
    const result = scrubAuthorizationHeaderValues(
      'request failed: Authorization: Bearer secret-token, status=401',
    );

    expect(result).toBe('request failed: Authorization: Bearer [REDACTED], status=401');
    expect(result).not.toContain('secret-token');
  });

  test('redacts basic authorization header values in JSON-style diagnostic strings', () => {
    const result = scrubAuthorizationHeaderValues(
      '{"headers":{"authorization":"Basic dXNlcjpwYXNz"}}',
    );

    expect(result).toBe('{"headers":{"authorization":"Basic [REDACTED]"}}');
    expect(result).not.toContain('dXNlcjpwYXNz');
  });

  test('redacts authorization values without preserving unknown schemes', () => {
    const result = scrubAuthorizationHeaderValues('Authorization: ApiKey secret-token');

    expect(result).toBe('Authorization: [REDACTED]');
    expect(result).not.toContain('ApiKey');
    expect(result).not.toContain('secret-token');
  });

  test('redacts authorization values when leading whitespace detection has no match', () => {
    const originalMatch = String.prototype.match;
    const matchSpy = vi.spyOn(String.prototype, 'match').mockImplementation(function (
      this: string,
      pattern: string | RegExp,
    ) {
      if (pattern instanceof RegExp && pattern.source === '^\\s*') {
        return null;
      }
      return originalMatch.call(this, pattern as RegExp);
    });

    try {
      expect(scrubAuthorizationHeaderValues('Authorization: token')).toBe(
        'Authorization: [REDACTED]',
      );
    } finally {
      matchSpy.mockRestore();
    }
  });

  test('redacts registry auth header values in diagnostic strings', () => {
    const result = scrubAuthorizationHeaderValues(
      'registry failed: X-Registry-Auth=super-secret; status=401',
    );

    expect(result).toBe('registry failed: X-Registry-Auth=[REDACTED]; status=401');
    expect(result).not.toContain('super-secret');
  });

  test('redacts token and api key credential fields', () => {
    const result = scrubAuthorizationHeaderValues(
      'registry-token=registry-secret api-key=api-secret apikey=compact-secret token=plain-secret',
    );

    expect(result).toBe(
      'registry-token=[REDACTED] api-key=[REDACTED] apikey=[REDACTED] token=[REDACTED]',
    );
    expect(result).not.toContain('registry-secret');
    expect(result).not.toContain('api-secret');
    expect(result).not.toContain('compact-secret');
    expect(result).not.toContain('plain-secret');
  });

  test('redacts oauth token fields', () => {
    const result = scrubAuthorizationHeaderValues(
      'access_token=access-secret refresh_token=refresh-secret id_token=id-secret',
    );

    expect(result).toBe('access_token=[REDACTED] refresh_token=[REDACTED] id_token=[REDACTED]');
    expect(result).not.toContain('access-secret');
    expect(result).not.toContain('refresh-secret');
    expect(result).not.toContain('id-secret');
  });

  // Fake credentials are assembled at runtime so no literal looks like a real key.
  const part = (...pieces: string[]) => pieces.join('');
  const digestResponse = part('d1', 'g3', 'st', 'r3', 'sp');
  const awsKeyId = part('AK', 'IA', 'FAKE', 'ID', 'XX');
  const awsSignature = part('5ig', 'n4', 'tur', 'e0', 'ab');
  const secretValue = part('hun', 'ter', '-two');

  describe('multi-part authorization schemes', () => {
    test('redacts every part of an unquoted Digest header', () => {
      const result = scrubAuthorizationHeaderValues(
        `Authorization: Digest username="u", realm="r", response="${digestResponse}"`,
      );

      expect(result).toBe('Authorization: Digest [REDACTED]');
      expect(result).not.toContain(digestResponse);
      expect(result).not.toContain('username');
    });

    test('redacts every part of an unquoted AWS SigV4 header', () => {
      const result = scrubAuthorizationHeaderValues(
        `Authorization: AWS4-HMAC-SHA256 Credential=${awsKeyId}/20261210/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=${awsSignature}`,
      );

      expect(result).toBe('Authorization: AWS4-HMAC-SHA256 [REDACTED]');
      expect(result).not.toContain(awsKeyId);
      expect(result).not.toContain(awsSignature);
      expect(result).not.toContain('SignedHeaders');
    });

    test('redacts an unknown multi-part scheme through the end of the line', () => {
      const result = scrubAuthorizationHeaderValues(
        `Authorization: Custom a="1", b=2; c=${secretValue}`,
      );

      expect(result).toBe('Authorization: [REDACTED]');
    });

    test.each(['Basic', 'Bearer', 'Digest', 'AWS4-HMAC-SHA256'])(
      'keeps the %s scheme name visible',
      (scheme) => {
        const result = scrubAuthorizationHeaderValues(`Authorization: ${scheme} ${secretValue}`);

        expect(result).toBe(`Authorization: ${scheme} [REDACTED]`);
        expect(result).not.toContain(secretValue);
      },
    );

    test('keeps the scheme name visible when the header is quoted', () => {
      expect(
        scrubAuthorizationHeaderValues(`{"authorization":"Bearer ${secretValue}","x":1}`),
      ).toBe('{"authorization":"Bearer [REDACTED]","x":1}');
      expect(
        scrubAuthorizationHeaderValues(`{"authorization":"Digest u=1, r=${secretValue}","x":1}`),
      ).toBe('{"authorization":"Digest [REDACTED]","x":1}');
    });

    test('redacts a single-quoted multi-part value up to the matching quote', () => {
      const result = scrubAuthorizationHeaderValues(
        `{'authorization': 'Digest username="u", response="${digestResponse}"', 'host': 'h'}`,
      );

      expect(result).toBe(`{'authorization': 'Digest [REDACTED]', 'host': 'h'}`);
    });

    test('redacts a JSON-escaped quoted value without stopping at the escaped quotes', () => {
      const result = scrubAuthorizationHeaderValues(
        `{"authorization":"Digest username=\\"u\\", response=\\"${digestResponse}\\"","x":1}`,
      );

      expect(result).toBe('{"authorization":"Digest [REDACTED]","x":1}');
      expect(result).not.toContain(digestResponse);
    });

    test('redacts an unterminated quoted value through the end of the line', () => {
      const result = scrubAuthorizationHeaderValues(
        `authorization: "Digest u=x, r=${secretValue}\nstatus=401`,
      );

      expect(result).not.toContain(secretValue);
      expect(result).toContain('\nstatus=401');
    });

    test('stops an unquoted value at the end of the line', () => {
      const result = scrubAuthorizationHeaderValues(
        `Authorization: Digest u="1", r="${digestResponse}"\r\nstatus=401\nhost=h`,
      );

      expect(result).toBe('Authorization: Digest [REDACTED]\r\nstatus=401\nhost=h');
    });

    test('still stops before a following credential key', () => {
      const result = scrubAuthorizationHeaderValues(
        `Authorization: Digest u="1", r="${digestResponse}" x-registry-auth=${secretValue}`,
      );

      expect(result).toBe('Authorization: Digest [REDACTED] x-registry-auth=[REDACTED]');
    });
  });

  describe('url userinfo', () => {
    test('redacts user and password in a url', () => {
      const user = part('us', 'er');
      const result = scrubAuthorizationHeaderValues(
        `pull failed for https://${user}:${secretValue}@registry.example.com/v2/ (status 401)`,
      );

      expect(result).toBe(
        'pull failed for https://[REDACTED]@registry.example.com/v2/ (status 401)',
      );
      expect(result).not.toContain(secretValue);
    });

    test('redacts userinfo for other schemes and a password containing an at sign', () => {
      expect(scrubAuthorizationHeaderValues(`postgres://app:${secretValue}@db:5432/dd`)).toBe(
        'postgres://[REDACTED]@db:5432/dd',
      );
      expect(scrubAuthorizationHeaderValues(`amqp://app:pa@ss@mq/vh`)).toBe(
        'amqp://[REDACTED]@mq/vh',
      );
    });

    test('redacts every url in a quoted payload without spilling into neighbours', () => {
      const result = scrubAuthorizationHeaderValues(
        `{"url":"https://u:${secretValue}@h/x","owner":"a@b"}`,
      );

      expect(result).toBe('{"url":"https://[REDACTED]@h/x","owner":"a@b"}');
    });

    test('leaves urls without userinfo alone, even with an at sign elsewhere', () => {
      for (const url of [
        'https://host/a@b',
        'https://host:8080/a@b',
        'https://host/path?email=a@b',
        'https://host/#frag@x',
        'https://user@host/x',
        'mailto:a@b.example',
      ]) {
        expect(scrubAuthorizationHeaderValues(`see ${url} now`)).toBe(`see ${url} now`);
      }
    });
  });

  describe('password and secret fields', () => {
    test.each(['password', 'passwd', 'secret', 'client_secret', 'DD_AUTH_PASSWORD'])(
      'redacts %s with = and : separators',
      (key) => {
        expect(scrubAuthorizationHeaderValues(`${key}=${secretValue} next=1`)).toBe(
          `${key}=[REDACTED] next=1`,
        );
        expect(scrubAuthorizationHeaderValues(`${key}: ${secretValue}; next=1`)).toBe(
          `${key}: [REDACTED]; next=1`,
        );
      },
    );

    test('redacts quoted json values, including ones containing spaces', () => {
      const key = part('pass', 'word');
      const result = scrubAuthorizationHeaderValues(
        `{"${key}":"two words ${secretValue}","client_secret":'single ${secretValue}',"x":1}`,
      );

      expect(result).toBe(`{"${key}":"[REDACTED]","client_secret":'[REDACTED]',"x":1}`);
    });

    test('leaves field names that only start with a sensitive word alone', () => {
      const text = 'passwordPolicy=strict secretRef=vault password reset needed';

      expect(scrubAuthorizationHeaderValues(text)).toBe(text);
    });
  });

  describe('adversarial input', () => {
    const budgetMs = 1000;
    const hundredK = 100_000;

    test.each([
      ['spaces and commas after authorization', `authorization: ${' ,'.repeat(hundredK / 2)}`],
      ['spaces after authorization with no separator', `authorization${' '.repeat(hundredK)}`],
      ['repeated authorization keys', 'authorization: '.repeat(hundredK / 15)],
      ['unterminated quotes', `authorization: "${'a" '.repeat(hundredK / 3)}`],
      ['dash-separated words', 'a-'.repeat(hundredK / 2)],
      ['dash-separated words before a key', `${'a-'.repeat(hundredK / 2)}token=x`],
      ['dotted scheme-like words', 'a.'.repeat(hundredK / 2)],
      ['url userinfo scan', `x://u:${'p'.repeat(hundredK)}`],
      ['repeated url starts', 'x://u:'.repeat(hundredK / 6)],
      ['spaces after bearer', `token=bearer${' '.repeat(hundredK)}`],
      ['quoted password escapes', `password="${'\\a'.repeat(hundredK / 3)}`],
    ])('finishes quickly on %s', (_name, input) => {
      const start = performance.now();
      scrubAuthorizationHeaderValues(input);
      const elapsed = performance.now() - start;

      expect(elapsed).toBeLessThan(budgetMs);
    });
  });

  test('is idempotent on an already-redacted Basic or Bearer value', () => {
    for (const scheme of ['Basic', 'Bearer', 'basic']) {
      const once = scrubAuthorizationHeaderValues(`authorization:${scheme} abcdefgh12345678`);
      expect(once).toBe(`authorization:${scheme} [REDACTED]`);
      expect(scrubAuthorizationHeaderValues(once)).toBe(once);
    }
  });
});
