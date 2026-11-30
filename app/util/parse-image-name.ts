import { RE2JS } from 're2js';

/**
 * Components of a Docker image reference. Only the parts present in the
 * reference are set; an unparseable reference yields an empty object.
 */
export interface ParsedImageName {
  domain?: string;
  path?: string;
  tag?: string;
  digest?: string;
}

/*
 * Image reference grammar from docker/distribution's `reference` package
 * (the implementation the abandoned `parse-docker-image-name` package
 * compiled with gopherjs), written out as RE2 expressions. They run on re2js,
 * so a hostile reference cannot trigger catastrophic backtracking: the
 * name-component pattern has an optionally empty separator, which a
 * backtracking engine would take exponential time on.
 */
const NAME_COMPONENT = '[a-z0-9]+(?:(?:[._]|__|[-]*)[a-z0-9]+)*';
const DOMAIN_COMPONENT = '(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])';
const DOMAIN = `${DOMAIN_COMPONENT}(?:(?:\\.${DOMAIN_COMPONENT})+)?(?::[0-9]+)?`;
const TAG = '[\\w][\\w.-]{0,127}';
const DIGEST = '[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*:[0-9a-fA-F]{32,}';
const NAME = `(?:${DOMAIN}/)?${NAME_COMPONENT}(?:(?:/${NAME_COMPONENT})+)?`;

const REFERENCE = RE2JS.compile(`^(${NAME})(?::(${TAG}))?(?:@(${DIGEST}))?$`);
const ANCHORED_NAME = RE2JS.compile(
  `^(?:(${DOMAIN})/)?(${NAME_COMPONENT}(?:(?:/${NAME_COMPONENT})+)?)$`,
);

const NAME_TOTAL_LENGTH_MAX = 255;

// Digest algorithms the reference parser accepts, with their lowercase hex length.
const DIGEST_ENCODED_PATTERNS = new Map<string, RE2JS>([
  ['sha256', RE2JS.compile('^[a-f0-9]{64}$')],
  ['sha384', RE2JS.compile('^[a-f0-9]{96}$')],
  ['sha512', RE2JS.compile('^[a-f0-9]{128}$')],
]);

const HAS_PORT = /:[0-9]+/;
const HAS_DOT = /\./;
const IS_LOCALHOST = /^localhost(:[0-9]+)?$/;

function isValidDigest(digest: string): boolean {
  const separator = digest.indexOf(':');
  const encodedPattern = DIGEST_ENCODED_PATTERNS.get(digest.slice(0, separator));
  return encodedPattern?.matcher(digest.slice(separator + 1)).find() ?? false;
}

/**
 * Parse a Docker image reference (`[domain/]path[:tag][@digest]`) into its
 * components. A first path segment that isn't a hostname (no dot, no port,
 * not `localhost`) is an organisation, not a registry, so it stays in `path`.
 *
 * Returns `{}` for anything that isn't a valid reference: bad characters,
 * uppercase in the path, a name over 255 characters, a malformed or
 * unsupported digest. Throws a TypeError for a non-string.
 */
export default function parse(image: string): ParsedImageName {
  if (typeof image !== 'string') {
    throw new TypeError('image reference must be a string');
  }

  const reference = REFERENCE.matcher(image);
  if (!reference.find()) {
    return {};
  }
  const name = reference.group(1) as string;
  const tag = reference.group(2);
  const digest = reference.group(3);
  if (name.length > NAME_TOTAL_LENGTH_MAX) {
    return {};
  }
  if (digest && !isValidDigest(digest)) {
    return {};
  }

  const nameParts = ANCHORED_NAME.matcher(name);
  nameParts.find();
  let domain = nameParts.group(1) || undefined;
  let path = nameParts.group(2) as string;
  if (domain && !HAS_PORT.test(domain) && !HAS_DOT.test(domain) && !IS_LOCALHOST.test(domain)) {
    path = `${domain}/${path}`;
    domain = undefined;
  }

  const parsed: ParsedImageName = {};
  if (domain) {
    parsed.domain = domain;
  }
  parsed.path = path;
  if (tag) {
    parsed.tag = tag;
  }
  if (digest) {
    parsed.digest = digest;
  }
  return parsed;
}
