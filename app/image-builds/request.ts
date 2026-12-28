/**
 * Validation of everything a client can ask of the build routes. Unknown fields are
 * refused, so nothing reaches the Docker API that is not named here.
 */
import parse from '../util/parse-image-name.js';
import { IMAGE_ID } from './reference.js';
import { type BuildFile, LIMITS } from './types.js';

export class BuildRequestError extends Error {}

type BuildSourceRequest =
  | { type: 'dockerfile'; dockerfile: string; files: BuildFile[] }
  | {
      type: 'git';
      url: string;
      ref: string | null;
      subdirectory: string | null;
      dockerfilePath: string | null;
    };

interface SecretValue {
  id: string;
  value: string;
}

export interface GitAuth {
  username: string;
  password: string;
}

export interface BuildRequest {
  hostId: string;
  source: BuildSourceRequest;
  tag: string;
  buildArgs: Record<string, string>;
  target: string | null;
  noCache: boolean;
  pull: boolean;
  replaceImageId: string | null;
  rememberArgs: boolean;
  secrets: SecretValue[];
  gitAuth: GitAuth | null;
}

export interface RebuildRequest {
  argValues: Record<string, string>;
  secrets: SecretValue[];
  gitAuth: GitAuth | null;
  pull: boolean;
  replaceImageId: string | null;
}

export interface PushRequest {
  registryId: string;
  repository: string;
  tag: string;
  replaceImageId: string | null;
}

/** The repository Drydock builds under before it gives an image its real name. */
export const OWNED_REPOSITORY = 'drydock-build';

const ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SECRET_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const TARGET = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const TAG = /^\w[\w.-]{0,127}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_PATH_BYTES = 100;
const MAX_URL_LENGTH = 2048;

function fail(message: string): never {
  throw new BuildRequestError(message);
}

function readObject(
  value: unknown,
  label: string,
  keys: readonly string[],
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be an object`);
  }
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) {
    fail(`${label} has an unsupported field: ${unknown.slice(0, 64)}`);
  }
  return value as Record<string, unknown>;
}

function readString(value: unknown, label: string, maxLength = 4096): string {
  if (typeof value !== 'string' || value === '' || value.length > maxLength) {
    fail(`${label} must be a non-empty string of at most ${maxLength} characters`);
  }
  return value;
}

function readOptionalString(value: unknown, label: string, maxLength?: number): string | null {
  return value === undefined || value === null || value === ''
    ? null
    : readString(value, label, maxLength);
}

function readBoolean(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  return typeof value === 'boolean' ? value : fail(`${label} must be true or false`);
}

/** A relative path with no way out of its root. */
function readPath(value: unknown, label: string): string {
  const path = readString(value, label, 1024);
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // A lone percent sign is an ordinary character in a file name.
  }
  const unsafe = [path, decoded].some(
    (candidate) =>
      CONTROL.test(candidate) ||
      /^\/|[\\#?:]/.test(candidate) ||
      candidate.split('/').some((segment) => segment === '..'),
  );
  return unsafe
    ? fail(`${label} must be a relative path with no "..": ${path.slice(0, 64)}`)
    : path;
}

function readFiles(value: unknown, dockerfile: string): BuildFile[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > LIMITS.sourceFiles) {
    fail(`files must be a list of at most ${LIMITS.sourceFiles} files`);
  }
  const taken = new Set(['dockerfile']);
  const directories = new Set<string>();
  let total = Buffer.byteLength(dockerfile);
  const files = value.map((entry) => {
    const file = readObject(entry, 'Each file', ['path', 'content']);
    const path = readPath(file.path, 'File path');
    const segments = path.split('/');
    if (
      Buffer.byteLength(path) > MAX_PATH_BYTES ||
      segments.some((segment) => segment === '' || segment === '.')
    ) {
      fail(`File path is not a plain relative path of at most ${MAX_PATH_BYTES} bytes`);
    }
    const key = path.toLowerCase();
    const parents = segments.slice(0, -1).map((_, at) => key.split('/', at + 1).join('/'));
    if (taken.has(key) || directories.has(key) || parents.some((parent) => taken.has(parent))) {
      fail(`Duplicate or conflicting file path: ${path}`);
    }
    taken.add(key);
    for (const parent of parents) {
      directories.add(parent);
    }
    const { content } = file;
    if (typeof content !== 'string' || content.includes('\u0000')) {
      fail(`File ${path} must be text`);
    }
    total += Buffer.byteLength(content);
    return { path, content };
  });
  return total > LIMITS.sourceBytes
    ? fail(`The Dockerfile and files are larger than ${LIMITS.sourceBytes} bytes together`)
    : files;
}

function readGitUrl(value: unknown): string {
  const raw = readString(value, 'Git url', MAX_URL_LENGTH);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail('Git url is not a valid URL');
  }
  const hasCredentials = url.username !== '' || url.password !== '';
  const invalidUrl = !raw.startsWith('https://') || /[\s\\?#]/.test(raw) || CONTROL.test(raw);
  if (invalidUrl || hasCredentials || !url.pathname.endsWith('.git')) {
    fail('Git url must be an https URL ending in .git with no user, query or fragment');
  }
  return url.href;
}

function readRef(value: unknown): string | null {
  const ref = readOptionalString(value, 'Git ref', 255);
  if (ref !== null && (/^-|[\s:#]|\.\./.test(ref) || CONTROL.test(ref))) {
    fail('Git ref cannot start with "-" or contain spaces, ":", ".." or "#"');
  }
  return ref;
}

function readSource(value: unknown): BuildSourceRequest {
  const type = (value as { type?: unknown } | null | undefined)?.type;
  if (type === 'dockerfile') {
    const source = readObject(value, 'source', ['type', 'dockerfile', 'files']);
    const dockerfile = source.dockerfile;
    if (
      typeof dockerfile !== 'string' ||
      dockerfile.trim() === '' ||
      dockerfile.includes('\u0000') ||
      Buffer.byteLength(dockerfile) > LIMITS.dockerfileBytes
    ) {
      fail(`dockerfile must be text of at most ${LIMITS.dockerfileBytes} bytes`);
    }
    return { type, dockerfile, files: readFiles(source.files, dockerfile) };
  }
  if (type === 'git') {
    const source = readObject(value, 'source', [
      'type',
      'url',
      'ref',
      'subdirectory',
      'dockerfilePath',
    ]);
    const subdirectory = readOptionalString(source.subdirectory, 'Git subdirectory', 1024);
    const dockerfilePath = readOptionalString(source.dockerfilePath, 'Dockerfile path', 1024);
    return {
      type,
      url: readGitUrl(source.url),
      ref: readRef(source.ref),
      subdirectory: subdirectory === null ? null : readPath(subdirectory, 'Git subdirectory'),
      dockerfilePath: dockerfilePath === null ? null : readPath(dockerfilePath, 'Dockerfile path'),
    };
  }
  return fail('source.type must be "dockerfile" or "git"');
}

/** The destination name of a build: an explicit tag and no digest. */
function readTag(value: unknown): string {
  const tag = readString(value, 'tag', 512);
  const parsed = parse(tag);
  // The parser folds a dotless first segment into the path, uppercase and all.
  if (
    parsed.path === undefined ||
    parsed.path !== parsed.path.toLowerCase() ||
    parsed.tag === undefined ||
    parsed.digest !== undefined
  ) {
    fail('tag must be a valid image reference with an explicit tag and no digest');
  }
  if (parsed.domain === undefined && parsed.path === OWNED_REPOSITORY) {
    fail(`The repository ${OWNED_REPOSITORY} is reserved`);
  }
  return tag;
}

function readArgValues(value: unknown): Record<string, string> {
  if (value === undefined) {
    return {};
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('Build arguments must be an object');
  }
  const entries = Object.entries(value);
  if (entries.length > LIMITS.buildArgs) {
    fail(`At most ${LIMITS.buildArgs} build arguments are allowed`);
  }
  let total = 0;
  for (const [name, argument] of entries) {
    if (!ARG_NAME.test(name) || typeof argument !== 'string' || argument.includes('\u0000')) {
      fail(`Invalid build argument: ${name.slice(0, 64)}`);
    }
    total += Buffer.byteLength(argument);
  }
  if (total > LIMITS.buildArgBytes) {
    fail(`Build argument values are larger than ${LIMITS.buildArgBytes} bytes together`);
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function readSecrets(value: unknown): SecretValue[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > LIMITS.secrets) {
    fail(`secrets must be a list of at most ${LIMITS.secrets} entries`);
  }
  const ids = new Set<string>();
  let total = 0;
  const secrets = value.map((entry) => {
    const secret = readObject(entry, 'Each secret', ['id', 'value']);
    const id = readString(secret.id, 'Secret id', 128);
    if (!SECRET_ID.test(id) || id.startsWith('GIT_AUTH_') || ids.has(id)) {
      fail(`Invalid, reserved or repeated secret id: ${id.slice(0, 64)}`);
    }
    ids.add(id);
    const content = readString(secret.value, `Secret ${id}`, LIMITS.secretBytes);
    total += Buffer.byteLength(content);
    return { id, value: content };
  });
  return total > LIMITS.secretBytes
    ? fail(`Secret values are larger than ${LIMITS.secretBytes} bytes together`)
    : secrets;
}

function readGitAuth(value: unknown): GitAuth | null {
  if (value === undefined || value === null) {
    return null;
  }
  const auth = readObject(value, 'gitAuth', ['username', 'password']);
  const username = readOptionalString(auth.username, 'gitAuth.username', 256) ?? 'x-access-token';
  if (username.includes(':')) {
    fail('gitAuth.username cannot contain ":"');
  }
  return { username, password: readString(auth.password, 'gitAuth.password') };
}

function readReplace(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const { imageId } = readObject(value, 'replace', ['imageId']);
  return typeof imageId === 'string' && IMAGE_ID.test(imageId)
    ? imageId
    : fail('replace.imageId must be a full image ID');
}

const CONTAINER_ID = /^[a-f0-9]{64}$/;
const MAX_RECREATE_CONTAINERS = 100;

export interface RecreateRequest {
  /** The image the user confirmed. The server never takes an image reference here. */
  imageId: string;
  containers: string[];
}

export function readRecreateRequest(body: unknown): RecreateRequest {
  const input = readObject(body, 'The request', ['imageId', 'containers']);
  const imageId = readString(input.imageId, 'imageId', 71);
  if (!IMAGE_ID.test(imageId)) {
    fail('imageId must be a full image ID');
  }
  const { containers } = input;
  if (
    !Array.isArray(containers) ||
    containers.length === 0 ||
    containers.length > MAX_RECREATE_CONTAINERS
  ) {
    fail(`containers must list 1 to ${MAX_RECREATE_CONTAINERS} container IDs`);
  }
  if (!containers.every((value) => typeof value === 'string' && CONTAINER_ID.test(value))) {
    fail('containers must hold full container IDs');
  }
  if (new Set(containers).size !== containers.length) {
    fail('containers must not repeat an ID');
  }
  return { imageId, containers: containers as string[] };
}

export function readBuildRequest(body: unknown): BuildRequest {
  const input = readObject(body, 'The request', [
    'hostId',
    'source',
    'tag',
    'buildArgs',
    'target',
    'noCache',
    'pull',
    'replace',
    'rememberArgs',
    'secrets',
    'gitAuth',
  ]);
  const source = readSource(input.source);
  const target = readOptionalString(input.target, 'target', 128);
  if (target !== null && !TARGET.test(target)) {
    fail('target is not a valid stage name');
  }
  const gitAuth = readGitAuth(input.gitAuth);
  if (gitAuth && source.type !== 'git') {
    fail('gitAuth only applies to a Git source');
  }
  return {
    hostId: readString(input.hostId, 'hostId', 256),
    source,
    tag: readTag(input.tag),
    buildArgs: readArgValues(input.buildArgs),
    target,
    noCache: readBoolean(input.noCache, 'noCache', false),
    pull: readBoolean(input.pull, 'pull', false),
    replaceImageId: readReplace(input.replace),
    rememberArgs: readBoolean(input.rememberArgs, 'rememberArgs', false),
    secrets: readSecrets(input.secrets),
    gitAuth,
  };
}

export function readRebuildRequest(body: unknown): RebuildRequest {
  const input = readObject(body ?? {}, 'The request', [
    'argValues',
    'secrets',
    'gitAuth',
    'pull',
    'replace',
  ]);
  return {
    argValues: readArgValues(input.argValues),
    secrets: readSecrets(input.secrets),
    gitAuth: readGitAuth(input.gitAuth),
    pull: readBoolean(input.pull, 'pull', true),
    replaceImageId: readReplace(input.replace),
  };
}

export function readTagRequest(body: unknown): { replaceImageId: string | null } {
  const input = readObject(body ?? {}, 'The request', ['replace']);
  return { replaceImageId: readReplace(input.replace) };
}

export function readPushRequest(body: unknown): PushRequest {
  const input = readObject(body, 'The request', ['registryId', 'repository', 'tag', 'replace']);
  const tag = readString(input.tag, 'tag', 128);
  if (!TAG.test(tag)) {
    fail('tag is not a valid image tag');
  }
  return {
    registryId: readString(input.registryId, 'registryId', 256),
    repository: readString(input.repository, 'repository', 255),
    tag,
    replaceImageId: readReplace(input.replace),
  };
}
