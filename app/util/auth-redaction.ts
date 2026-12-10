const REDACTED_AUTH_HEADER_VALUE = '[REDACTED]';

// Keys whose value is a credential. `[a-z0-9_-]*` lets prefixed names such as
// `registry-token`, `client_secret` and `DD_AUTH_PASSWORD` match. A key that
// merely starts with one of these words (`passwordPolicy`) does not, because
// the separator has to follow the word directly.
const SENSITIVE_KEY = `(?:x-registry-auth|[a-z0-9_-]*(?:token|secret|password|passwd)|api[-_]?key)`;
// Ends an unquoted Authorization value early when another credential key follows.
// The lookbehind keeps `\s+` from rescanning the rest of a whitespace run at
// every position, which would make long runs quadratic.
const FOLLOWING_SENSITIVE_KEY = String.raw`(?<!\s)\s+${SENSITIVE_KEY}["']?\s*[:=]`;
const DOUBLE_QUOTED = String.raw`"(?:[^"\\\r\n]|\\.)*"`;
const SINGLE_QUOTED = String.raw`'(?:[^'\\\r\n]|\\.)*'`;
const DELIMITERS = String.raw`[\r\n"',;}\]]`;

// Group 1 is the key and separator. Group 2 is the value, one of:
//   a closed quoted string (escapes allowed), redacted up to the matching quote;
//   an unterminated quoted string, redacted through the end of the line;
//   an already-redacted Basic/Bearer value, kept as is so a second pass doesn't grow a `]`;
//   a Basic/Bearer value, a single credential that stops at the first delimiter;
//   anything else (Digest, AWS SigV4, unknown schemes), redacted through the end
//   of the line because those schemes carry commas, quotes and semicolons.
const AUTHORIZATION_HEADER_VALUE_PATTERN = new RegExp(
  String.raw`\b(authorization["']?\s*[:=]\s*)(${DOUBLE_QUOTED}|${SINGLE_QUOTED}|["'][^\r\n]*|(?:basic|bearer)\s+\[REDACTED\](?=[\s"',;}\]]|$)|(?:basic|bearer)[^\r\n"',;}\]]*?(?=${FOLLOWING_SENSITIVE_KEY}|${DELIMITERS}|$)|[^\r\n]*?(?=${FOLLOWING_SENSITIVE_KEY}|[\r\n]|$))`,
  'gi',
);
// The lookbehind (instead of \b) starts a match only at the beginning of a
// key, so a long run like `a-a-a-a-` isn't rescanned from every word boundary.
const SENSITIVE_CREDENTIAL_VALUE_PATTERN = new RegExp(
  String.raw`(?<![a-z0-9_-])(${SENSITIVE_KEY}["']?\s*[:=]\s*)("(?:[^"\\\r\n]|\\.)+"|'(?:[^'\\\r\n]|\\.)+'|["']?(?:(?:basic|bearer)\s+)?[^\s\r\n"',;&}\]]+)`,
  'gi',
);
// `scheme://user:password@host`. A userinfo without a colon, or an `@` that
// only appears in the path or query, is not matched.
const URL_USERINFO_PATTERN =
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s"'<>/?#:@]*:[^\s"'<>/?#]*@/gi;
const AUTHORIZATION_SCHEME_PATTERN = /^(basic|bearer|digest|aws4-hmac-sha256)(?=\s|$)/i;

function redactAuthorizationValue(value: string): string {
  const leadingWhitespace = value.match(/^\s*/)?.[0] ?? '';
  const trimmed = value.trimStart();
  const scheme = AUTHORIZATION_SCHEME_PATTERN.exec(trimmed)?.[0];

  if (scheme) {
    return `${leadingWhitespace}${scheme} ${REDACTED_AUTH_HEADER_VALUE}`;
  }
  return `${leadingWhitespace}${REDACTED_AUTH_HEADER_VALUE}`;
}

function redactMatchedValue(value: string, redact: (inner: string) => string): string {
  const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : '';
  if (!quote) {
    return redact(value);
  }
  const closed = value.length >= 2 && value.endsWith(quote);
  const inner = closed ? value.slice(1, -1) : value.slice(1);
  return `${quote}${redact(inner)}${closed ? quote : ''}`;
}

export function scrubAuthorizationHeaderValues(message: string): string {
  return message
    .replace(
      URL_USERINFO_PATTERN,
      (_match, scheme: string) => `${scheme}${REDACTED_AUTH_HEADER_VALUE}@`,
    )
    .replace(
      AUTHORIZATION_HEADER_VALUE_PATTERN,
      (_match, prefix: string, value: string) =>
        `${prefix}${redactMatchedValue(value, redactAuthorizationValue)}`,
    )
    .replace(
      SENSITIVE_CREDENTIAL_VALUE_PATTERN,
      (_match, prefix: string, value: string) =>
        `${prefix}${redactMatchedValue(value, () => REDACTED_AUTH_HEADER_VALUE)}`,
    );
}
