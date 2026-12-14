import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import { getErrorMessage } from '../../../util/error.js';
import { getComposeInterpolationVariables } from './ComposeInterpolation.js';

/**
 * Read-only resolution of "update this service's image tag by changing one
 * variable in one opt-in env file" (discussion #1831). Nothing here writes:
 * it works out which variable, which services share it and what the change
 * would be, or why it refuses.
 */

export type ComposeEnvTagRefusalCode =
  | 'no-env-file'
  | 'invalid-tag'
  | 'service-not-found'
  | 'image-not-interpolated'
  | 'unsupported-interpolation'
  | 'variable-in-process-env'
  | 'variable-used-outside-image-tag'
  | 'env-file-unreadable'
  | 'variable-not-in-env-file'
  | 'variable-duplicated'
  | 'env-value-unsupported'
  | 'env-file-not-writable';

export type ComposeEnvTagResult =
  | {
      ok: true;
      envFile: string;
      variable: string;
      currentValue: string;
      nextValue: string;
      services: string[];
    }
  | { ok: false; code: ComposeEnvTagRefusalCode; reason: string };

export interface ComposeEnvFileIo {
  readFile(filePath: string): Promise<string>;
  access(filePath: string, mode: number): Promise<void>;
}

export interface ComposeEnvTagInput {
  /** Parsed compose documents of the project, in merge order (later overrides earlier). */
  composeDocuments: unknown[];
  service: string;
  newTag: string | undefined;
  /** The configured opt-in env file, already resolved to a path. */
  envFile: string | undefined;
  processEnv?: NodeJS.ProcessEnv;
}

export const defaultComposeEnvFileIo: ComposeEnvFileIo = {
  readFile: (filePath) => fs.readFile(filePath, 'utf8'),
  access: (filePath, mode) => fs.access(filePath, mode),
};

// Docker tag grammar. JS `$` without the `m` flag only matches at the very end
// of the input, so a trailing newline cannot slip through.
const TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

// The whole tag part is exactly one of `${VAR}`, `$VAR`, `${VAR:-default}` or
// `${VAR-default}`. Anything else (required `?`, alternative `+`, text around
// the variable, a second variable, a nested default) is unsupported.
const SUPPORTED_TAG_INTERPOLATION =
  /^\$(?:\{([_a-zA-Z][_a-zA-Z0-9]*)(?:(?::-|-)[^}$]*)?\}|([_a-zA-Z][_a-zA-Z0-9]*))$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuse(code: ComposeEnvTagRefusalCode, reason: string): ComposeEnvTagResult {
  return { ok: false, code, reason };
}

/**
 * Split an image reference into repository and tag, skipping `$$` escapes and
 * `${...}` groups so a `:` or `/` inside a default value is not a separator.
 * A digest (`@`) ends the scan.
 */
function splitImageReference(image: string): { repository: string; tag: string | undefined } {
  let tagSeparator = -1;
  let index = 0;
  while (index < image.length) {
    if (image.startsWith('$$', index)) {
      index += 2;
      continue;
    }
    if (image.startsWith('${', index)) {
      const close = image.indexOf('}', index);
      if (close < 0) {
        break;
      }
      index = close + 1;
      continue;
    }
    const char = image[index];
    if (char === '@') {
      break;
    }
    if (char === '/') {
      tagSeparator = -1;
    } else if (char === ':' && tagSeparator < 0) {
      tagSeparator = index;
    }
    index++;
  }
  return tagSeparator < 0
    ? { repository: image, tag: undefined }
    : { repository: image.slice(0, tagSeparator), tag: image.slice(tagSeparator + 1) };
}

/** The tag of an image reference, without any digest. Undefined when there is none. */
export function extractImageTag(image: unknown): string | undefined {
  if (typeof image !== 'string') {
    return undefined;
  }
  const { tag } = splitImageReference(image);
  if (tag === undefined) {
    return undefined;
  }
  const bareTag = tag.split('@')[0];
  return bareTag === '' ? undefined : bareTag;
}

type TagClassification =
  | { kind: 'literal' }
  | { kind: 'unsupported' }
  | { kind: 'supported'; variable: string };

function classifyTag(tag: string | undefined): TagClassification {
  const text = tag ?? '';
  const match = SUPPORTED_TAG_INTERPOLATION.exec(text);
  if (match) {
    return { kind: 'supported', variable: (match[1] ?? match[2]) as string };
  }
  return { kind: getComposeInterpolationVariables(text).length > 0 ? 'unsupported' : 'literal' };
}

function classifyImageUse(
  image: string,
  variable: string,
): 'absent' | 'tag' | 'outside' | 'unsupported' {
  if (!getComposeInterpolationVariables(image).includes(variable)) {
    return 'absent';
  }
  const { repository, tag } = splitImageReference(image);
  if (getComposeInterpolationVariables(repository).includes(variable)) {
    return 'outside';
  }
  // The variable is in the tag and a supported tag holds exactly one variable.
  return classifyTag(tag).kind === 'supported' ? 'tag' : 'unsupported';
}

/** Effective `image:` per service, a later document overriding an earlier one. */
function collectServiceImages(documents: Record<string, unknown>[]): Map<string, string> {
  const images = new Map<string, string>();
  for (const document of documents) {
    const services = document.services;
    if (!isPlainObject(services)) {
      continue;
    }
    for (const [name, service] of Object.entries(services)) {
      if (isPlainObject(service) && typeof service.image === 'string') {
        images.set(name, service.image);
      }
    }
  }
  return images;
}

function scanVariableUsage(
  documents: Record<string, unknown>[],
  images: Map<string, string>,
  variable: string,
) {
  const usage = { services: [] as string[], outsideTag: false, unsupported: false };
  for (const [name, image] of images) {
    const use = classifyImageUse(image, variable);
    if (use === 'tag') {
      usage.services.push(name);
    } else if (use === 'outside') {
      usage.outsideTag = true;
    } else if (use === 'unsupported') {
      usage.unsupported = true;
    }
  }

  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (getComposeInterpolationVariables(value).includes(variable)) {
        usage.outsideTag = true;
      }
      return;
    }
    if (value === null || typeof value !== 'object' || seen.has(value)) {
      return;
    }
    seen.add(value);
    for (const child of Object.values(value)) {
      visit(child);
    }
  };
  for (const document of documents) {
    for (const [key, value] of Object.entries(document)) {
      if (key !== 'services' || !isPlainObject(value)) {
        visit(value);
        continue;
      }
      for (const service of Object.values(value)) {
        if (!isPlainObject(service)) {
          visit(service);
          continue;
        }
        // Service images were classified above through their effective value.
        for (const [field, fieldValue] of Object.entries(service)) {
          if (field !== 'image') {
            visit(fieldValue);
          }
        }
      }
    }
  }
  return usage;
}

function findQuotedValueEnd(text: string, quote: string): number {
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\\') {
      index++;
    } else if (text[index] === quote) {
      return index;
    }
  }
  return -1;
}

const DOUBLE_QUOTE_ESCAPES: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  '"': '"',
  '\\': '\\',
};

export interface ComposeEnvEntry {
  name: string;
  /** Undefined when the line is malformed (unterminated quote, text after the quote). */
  value: string | undefined;
}

const ENV_ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*(?:=|:)\s*(.*)$/;

/**
 * Conservative reader for Compose `.env` syntax: `KEY=value`, optional
 * `export`, single and double quotes (a quoted value may span lines), `#`
 * comments and blank lines. Every assignment is reported, so a repeated key
 * shows up more than once. Values are not interpolated.
 */
export function parseComposeEnvEntries(text: string): ComposeEnvEntry[] {
  const entries: ComposeEnvEntry[] = [];
  const lines = text.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const assignment = ENV_ASSIGNMENT.exec(lines[lineIndex]);
    if (!assignment) {
      continue;
    }
    const name = assignment[1];
    const raw = assignment[2];
    const quote = raw[0];
    if (quote !== '"' && quote !== "'") {
      const commentIndex = raw.search(/(?:^|\s)#/);
      entries.push({
        name,
        value: (commentIndex < 0 ? raw : raw.slice(0, commentIndex)).trimEnd(),
      });
      continue;
    }
    let body = raw.slice(1);
    let end = findQuotedValueEnd(body, quote);
    while (end < 0 && lineIndex + 1 < lines.length) {
      lineIndex++;
      body += `\n${lines[lineIndex]}`;
      end = findQuotedValueEnd(body, quote);
    }
    const remainder = end < 0 ? '' : body.slice(end + 1).trim();
    if (end < 0 || (remainder !== '' && !remainder.startsWith('#'))) {
      entries.push({ name, value: undefined });
      continue;
    }
    const inner = body.slice(0, end);
    entries.push({
      name,
      value:
        quote === "'"
          ? inner.replaceAll("\\'", "'")
          : inner.replace(/\\([nrt"\\])/g, (_escape, char: string) => DOUBLE_QUOTE_ESCAPES[char]),
    });
  }
  return entries;
}

/**
 * Work out the env-file change that would move `service` to `newTag`, or
 * refuse with a stable code. Reads the env file and checks it is writable
 * through `io`; writes nothing.
 */
export async function resolveComposeEnvTagUpdate(
  input: ComposeEnvTagInput,
  io: ComposeEnvFileIo = defaultComposeEnvFileIo,
): Promise<ComposeEnvTagResult> {
  const { composeDocuments, service, newTag, envFile, processEnv = process.env } = input;

  if (!envFile) {
    return refuse('no-env-file', 'No env file is configured for compose image tag updates.');
  }
  if (typeof newTag !== 'string' || !TAG_PATTERN.test(newTag)) {
    return refuse('invalid-tag', 'The new tag is not a valid Docker image tag.');
  }

  const documents = composeDocuments.filter(isPlainObject);
  const images = collectServiceImages(documents);
  const targetImage = images.get(service);
  if (targetImage === undefined) {
    return refuse('service-not-found', `Compose service ${service} has no image.`);
  }
  const targetTag = classifyTag(splitImageReference(targetImage).tag);
  if (targetTag.kind === 'literal') {
    return refuse(
      'image-not-interpolated',
      `The image of compose service ${service} does not take its tag from a variable.`,
    );
  }
  if (targetTag.kind === 'unsupported') {
    return refuse(
      'unsupported-interpolation',
      `The image of compose service ${service} uses an interpolation form that cannot be updated through an env file; only \${VAR}, $VAR, \${VAR:-default} and \${VAR-default} as the whole tag are supported.`,
    );
  }

  const variable = targetTag.variable;
  if (processEnv[variable] !== undefined) {
    return refuse(
      'variable-in-process-env',
      `${variable} is set in the process environment, which takes precedence over the env file, so editing the file would not change the image.`,
    );
  }

  const usage = scanVariableUsage(documents, images, variable);
  if (usage.unsupported) {
    return refuse(
      'unsupported-interpolation',
      `${variable} is used with an interpolation form that cannot be updated through an env file; only \${VAR}, $VAR, \${VAR:-default} and \${VAR-default} as the whole tag are supported.`,
    );
  }
  if (usage.outsideTag) {
    return refuse(
      'variable-used-outside-image-tag',
      `${variable} is also used outside an image tag in the compose project, so changing it would change more than the tag.`,
    );
  }

  let envText: string;
  try {
    envText = await io.readFile(envFile);
  } catch (error) {
    return refuse(
      'env-file-unreadable',
      `Cannot read the env file ${envFile}: ${getErrorMessage(error)}`,
    );
  }
  const definitions = parseComposeEnvEntries(envText).filter((entry) => entry.name === variable);
  if (definitions.length === 0) {
    return refuse('variable-not-in-env-file', `${variable} is not defined in ${envFile}.`);
  }
  if (definitions.length > 1) {
    return refuse(
      'variable-duplicated',
      `${variable} is defined ${definitions.length} times in ${envFile}.`,
    );
  }
  const currentValue = definitions[0].value;
  if (currentValue === undefined) {
    return refuse(
      'env-value-unsupported',
      `The value of ${variable} in ${envFile} cannot be read safely.`,
    );
  }
  try {
    await io.access(envFile, fsConstants.W_OK);
  } catch {
    return refuse('env-file-not-writable', `The env file ${envFile} is not writable.`);
  }

  return {
    ok: true,
    envFile,
    variable,
    currentValue,
    nextValue: newTag,
    services: usage.services,
  };
}
