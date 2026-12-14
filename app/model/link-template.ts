/**
 * Link template substitution for `dd.link.template` and the `dd.link.doc`,
 * `dd.link.changelog` and `dd.link.upstream` labels.
 *
 * The grammar is one fixed pattern, `${key}` or `${key:N}`:
 *
 * - `key` is a word (`\w+`) looked up among the variables the caller supplies.
 *   An unknown key renders as an empty string, and so does a name that exists
 *   only on `Object.prototype` (`${constructor}`, `${toString}`).
 * - `:N` (one or two digits) left-pads an all-digit value with zeros to a
 *   width of N. A value that is empty, not all digits, or already N or more
 *   characters wide is returned unchanged.
 *
 * Anything that is not that exact shape (`${process.env}`, `${a.b}`,
 * `${a:x}`) stays in the output as literal text. Nothing here evaluates
 * code: no `eval`, no `Function`, no template literal over user input.
 */
const PLACEHOLDER_PATTERN = /\$\{(\w+)(?::(\d{1,2}))?\}/g;

/** Only digits, so padding never touches a prerelease or a tag word. */
const DIGITS_ONLY_PATTERN = /^\d+$/;

/** The first three dot-separated numeric components of a version, kept as written. */
const LEADING_NUMERIC_COMPONENTS_PATTERN = /^\D*(\d+)(?:\.(\d+))?(?:\.(\d+))?/;

/** A link template must open with a literal http(s) scheme, so a variable can't pick the scheme. */
const HTTP_TEMPLATE_PREFIX_PATTERN = /^https?:\/\//i;

const WHITESPACE_OR_CONTROL_PATTERN = /[\s\p{Cc}]/u;

function padWithLeadingZeros(value: string, width: number): string {
  return DIGITS_ONLY_PATTERN.test(value) ? value.padStart(width, '0') : value;
}

/**
 * Render a link template by plain string substitution.
 * @param template the template text
 * @param variables the values a `${key}` may take
 */
export function renderLinkTemplate(
  template: string,
  variables: Readonly<Record<string, string>>,
): string {
  return template.replaceAll(PLACEHOLDER_PATTERN, (_match, key: string, width?: string) => {
    if (!Object.hasOwn(variables, key)) {
      return '';
    }
    const value = variables[key];
    return width === undefined ? value : padWithLeadingZeros(value, Number(width));
  });
}

/**
 * Whether a template's literal text starts with `http://` or `https://`.
 * Checked on the label value, before any substitution.
 */
export function isHttpLinkTemplate(template: string): boolean {
  return HTTP_TEMPLATE_PREFIX_PATTERN.test(template);
}

/**
 * Return the rendered link when it is a plain http(s) URL, otherwise undefined.
 * Whitespace and control characters are refused rather than trimmed, because a
 * rendered value that carries them was not what the template author wrote.
 */
export function toHttpLink(rendered: string): string | undefined {
  if (WHITESPACE_OR_CONTROL_PATTERN.test(rendered)) {
    return undefined;
  }
  try {
    const { protocol } = new URL(rendered);
    return protocol === 'http:' || protocol === 'https:' ? rendered : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The first three numeric components of a version string exactly as written,
 * so `2024.03.07` keeps its zeros where semver parsing returns `3` and `7`.
 */
export function leadingNumericComponents(version: string): Array<string | undefined> {
  const match = LEADING_NUMERIC_COMPONENTS_PATTERN.exec(version);
  return match ? [match[1], match[2], match[3]] : [];
}

/**
 * Prefer the version component as written when it is the same number semver
 * parsed. A mismatch (a multi-segment tag normalized before parsing) falls
 * back to the parsed number.
 */
export function preserveComponent(written: string | undefined, parsed: number): string {
  return written !== undefined && Number(written) === parsed ? written : String(parsed);
}
