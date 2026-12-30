import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import yaml, { type Document, isMap, isScalar, type Node, type YAMLMap, type YAMLSeq } from 'yaml';
import { getState } from '../../registry/index.js';
import type File from '../../watchers/providers/file/File.js';
import {
  type FileImageEntry,
  type ImageListInspection,
  type ImageListProblem,
  inspectImageListFile,
} from '../../watchers/providers/file/file-entries.js';
import { configurationRevision } from './editor-snapshot.js';
import { isTooLargeToReadBack, withConfigurationWrite, writeFileAtomically } from './write.js';

/**
 * Editor for the YAML image list behind a `file` watcher (roadmap 7.5, static image list).
 *
 * The list is its own file, named by the watcher's `path`, not drydock.yml, so this shares
 * the config editor's contract (opaque HMAC revision over the file bytes, the serialized
 * write chain, atomic same-directory replace, saved versus applied) but not its document.
 * Validation is the watcher's own (`inspectImageListFile`); there is no second schema, and the
 * bytes that get validated are the bytes that get written.
 */

const MAX_LIST_BYTES = 1024 * 1024;
const MAX_CHANGES = 32;
const MAX_NAME_LENGTH = 253;
const REVISION_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CHANGE_KEYS = {
  add: ['operation', 'entry'],
  set: ['operation', 'name', 'entry'],
  remove: ['operation', 'name'],
} as const;
// What a failed write says about the file, by errno. Anything else is a real failure.
const WRITE_REFUSALS = new Map([
  ['EROFS', 'read-only-filesystem'],
  ['EACCES', 'file-not-writable'],
  ['EPERM', 'file-not-writable'],
  ['EBUSY', 'file-not-replaceable'],
]);

type ImageChange =
  | { operation: 'add'; entry: unknown }
  | { operation: 'set'; name: string; entry: unknown }
  | { operation: 'remove'; name: string };

interface ListFile {
  state: 'missing' | 'too-large' | 'ok';
  raw: string;
  revision?: string;
}

export interface ImageEditorEntry extends FileImageEntry {
  /** The entry as written in the file: a bare image string or a map. */
  raw: unknown;
}

export interface ImageEditError {
  /** Zero-based position in the request's `changes`, when the problem belongs to one. */
  change?: number;
  /** One-based position in the resulting list. */
  entry?: number;
  message: string;
}

export interface ImageEditOutcome {
  status: number;
  saved: boolean;
  applied: boolean;
  revision?: string;
  readOnlyReason?: string;
  /** Image references only, never the entries' labels. */
  added: string[];
  changed: Array<{ from: string; to: string }>;
  removed: string[];
  entries?: ImageEditorEntry[];
  errors: ImageEditError[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findFileWatcher(name: string): File | undefined {
  return Object.values(getState().watcher).find(
    (watcher) => watcher.type === 'file' && watcher.name === name && !watcher.agent,
  ) as File | undefined;
}

async function readListFile(filePath: string): Promise<ListFile> {
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'missing', raw: '' };
    }
    throw error;
  }
  if (bytes.length > MAX_LIST_BYTES) {
    return { state: 'too-large', raw: '' };
  }
  return { state: 'ok', raw: bytes.toString('utf8'), revision: configurationRevision(bytes) };
}

/**
 * Why the list cannot be replaced, or undefined when it can. The write is a temp file
 * renamed over the list, so the directory has to accept a new file as well as the list
 * itself being writable. A read-only mount shows up as EROFS from either check.
 */
async function writabilityProblem(filePath: string): Promise<string | undefined> {
  for (const [target, reason] of [
    [filePath, 'file-not-writable'],
    [dirname(filePath), 'directory-not-writable'],
  ] as const) {
    try {
      await access(target, constants.W_OK);
    } catch (error: unknown) {
      return (error as NodeJS.ErrnoException).code === 'EROFS' ? 'read-only-filesystem' : reason;
    }
  }
  return undefined;
}

function describeProblems(
  problems: ImageListProblem[],
  changeOf: (index: number) => number | undefined = () => undefined,
): ImageEditError[] {
  return problems.map(({ index, message }) => {
    if (index === undefined) {
      return { message };
    }
    const change = changeOf(index);
    return change === undefined
      ? { entry: index + 1, message }
      : { change, entry: index + 1, message };
  });
}

function entriesWithRaw(inspection: ImageListInspection): ImageEditorEntry[] {
  return inspection.entries.map((entry, index) => ({
    ...entry,
    raw: (inspection.rawEntries as unknown[])[index],
  }));
}

export async function getWatcherImagesSnapshot(name: string) {
  const watcher = findFileWatcher(name);
  if (!watcher) {
    return undefined;
  }
  const filePath = watcher.configuration.path;
  const base = { watcher: name, path: filePath };
  const file = await readListFile(filePath);
  if (file.state !== 'ok') {
    return {
      ...base,
      available: file.state === 'too-large',
      writable: false,
      readOnlyReason: file.state === 'missing' ? 'file-missing' : 'file-too-large',
      entries: [] as ImageEditorEntry[],
    };
  }
  const inspection = inspectImageListFile(file.raw);
  if (inspection.problems.length > 0) {
    return {
      ...base,
      available: true,
      revision: file.revision,
      writable: false,
      readOnlyReason: 'file-invalid',
      entries: [] as ImageEditorEntry[],
      errors: describeProblems(inspection.problems),
    };
  }
  const readOnlyReason = await writabilityProblem(filePath);
  return {
    ...base,
    available: true,
    revision: file.revision,
    writable: readOnlyReason === undefined,
    ...(readOnlyReason ? { readOnlyReason } : {}),
    entries: entriesWithRaw(inspection),
  };
}

function parseRequest(request: unknown): { revision: string; changes: ImageChange[] } | undefined {
  if (
    !isPlainObject(request) ||
    Object.keys(request).length !== 2 ||
    typeof request.revision !== 'string' ||
    !REVISION_PATTERN.test(request.revision) ||
    !Array.isArray(request.changes) ||
    request.changes.length < 1 ||
    request.changes.length > MAX_CHANGES
  ) {
    return undefined;
  }
  const targets = new Set<string>();
  for (const change of request.changes) {
    const operation = isPlainObject(change) ? change.operation : undefined;
    if (typeof operation !== 'string' || !Object.hasOwn(CHANGE_KEYS, operation)) {
      return undefined;
    }
    const keys = CHANGE_KEYS[operation as keyof typeof CHANGE_KEYS];
    if (
      Object.keys(change).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(change, key))
    ) {
      return undefined;
    }
    if (
      Object.hasOwn(change, 'entry') &&
      typeof change.entry !== 'string' &&
      !isPlainObject(change.entry)
    ) {
      return undefined;
    }
    if (operation === 'add') {
      continue;
    }
    // A name addresses one entry, so naming it twice in one request is ambiguous.
    if (
      typeof change.name !== 'string' ||
      change.name === '' ||
      change.name.length > MAX_NAME_LENGTH ||
      targets.has(change.name)
    ) {
      return undefined;
    }
    targets.add(change.name);
  }
  return request as { revision: string; changes: ImageChange[] };
}

function refusal(
  status: number,
  errors: ImageEditError[],
  extra: { readOnlyReason?: string; revision?: string } = {},
): ImageEditOutcome {
  return {
    status,
    saved: false,
    applied: false,
    added: [],
    changed: [],
    removed: [],
    errors,
    ...extra,
  };
}

function refuse(status: number, message: string, extra?: Parameters<typeof refusal>[2]) {
  return refusal(status, [{ message }], extra);
}

/**
 * Replace one entry in place. Two maps are patched key by key, so the comments on the
 * entry and on the keys that did not change stay where they are; any other pairing is a
 * new node that takes over the old node's comments.
 */
function mergeEntry(doc: Document, current: Node, next: unknown): Node {
  if (isMap(current) && !current.anchor && isPlainObject(next)) {
    patchMap(doc, current, next);
    return current;
  }
  const node = doc.createNode(next);
  node.commentBefore = current.commentBefore;
  node.comment = current.comment;
  node.spaceBefore = current.spaceBefore;
  return node;
}

function patchMap(doc: Document, map: YAMLMap, next: Record<string, unknown>): void {
  map.items = map.items.filter(
    ({ key }) => isScalar(key) && Object.hasOwn(next, String(key.value)),
  );
  for (const [key, value] of Object.entries(next)) {
    const current = map.get(key, true) as Node | undefined;
    if (current === undefined) {
      map.set(key, doc.createNode(value));
    } else if (isMap(current) && !current.anchor && isPlainObject(value)) {
      patchMap(doc, current, value);
    } else if (!isDeepStrictEqual(current.toJS(doc), value)) {
      const node = doc.createNode(value);
      if (isScalar(current) && isScalar(node)) {
        current.value = node.value;
      } else {
        map.set(key, mergeEntry(doc, current, value));
      }
    }
  }
}

async function reloaded(watcher: File): Promise<boolean> {
  try {
    await watcher.reload();
    return watcher.lastLoadError === undefined;
  } catch {
    return false;
  }
}

async function performImageEdits(watcher: File, request: unknown): Promise<ImageEditOutcome> {
  const body = parseRequest(request);
  if (!body) {
    return refuse(400, 'Invalid image list edit request');
  }
  const filePath = watcher.configuration.path;
  const file = await readListFile(filePath);
  if (file.state !== 'ok') {
    return refuse(409, 'The image list file is not available to edit', {
      readOnlyReason: file.state === 'missing' ? 'file-missing' : 'file-too-large',
    });
  }
  if (body.revision !== file.revision) {
    return refuse(409, 'The image list changed; reload the editor', { revision: file.revision });
  }
  const before = inspectImageListFile(file.raw);
  if (before.problems.length > 0) {
    return refuse(409, 'The image list file is invalid and cannot be edited', {
      readOnlyReason: 'file-invalid',
    });
  }
  const readOnlyReason = await writabilityProblem(filePath);
  if (readOnlyReason) {
    return refuse(409, 'The image list file is read-only', { readOnlyReason });
  }

  const targets = new Map<number, number>();
  const unknown: ImageEditError[] = [];
  for (const [change, edit] of body.changes.entries()) {
    if (edit.operation === 'add') {
      continue;
    }
    const index = before.entries.findIndex((entry) => entry.name === edit.name);
    if (index === -1) {
      unknown.push({ change, message: `no entry is named "${edit.name}"` });
    } else {
      targets.set(change, index);
    }
  }
  if (unknown.length > 0) {
    return refusal(400, unknown);
  }

  const doc = yaml.parseDocument(file.raw);
  const seq = doc.contents as YAMLSeq;
  const originalNodes = [...seq.items] as Node[];
  const resultNodes = new Map<number, unknown>();
  const removedNodes = new Set<unknown>();
  for (const [change, edit] of body.changes.entries()) {
    if (edit.operation === 'add') {
      // An empty `[]` is a flow sequence; the first entry should read as a normal list.
      if (seq.items.length === 0) {
        seq.flow = false;
      }
      const node = doc.createNode(edit.entry);
      seq.items.push(node);
      resultNodes.set(change, node);
      continue;
    }
    const current = originalNodes[targets.get(change) as number];
    if (edit.operation === 'remove') {
      removedNodes.add(current);
      continue;
    }
    const node = mergeEntry(doc, current, edit.entry);
    seq.items[seq.items.indexOf(current)] = node;
    resultNodes.set(change, node);
  }
  seq.items = seq.items.filter((node) => !removedNodes.has(node));

  // Validate the exact bytes that would be written, so what is checked is what is saved.
  let output: string;
  try {
    output = doc.toString({ lineWidth: 0 });
  } catch {
    // The only way a parsed list stops serializing is an alias whose anchor the edit removed.
    return refuse(400, 'The edit would leave an alias in the list without its anchor');
  }
  if (isTooLargeToReadBack(output)) {
    return refuse(400, 'The image list would be larger than 1 MiB');
  }
  const after = inspectImageListFile(output);
  if (after.problems.length > 0) {
    const changeByNode = new Map([...resultNodes].map(([change, node]) => [node, change]));
    return refusal(
      400,
      describeProblems(after.problems, (index) => changeByNode.get(seq.items[index])),
    );
  }

  const current = await readListFile(filePath);
  if (current.revision !== body.revision) {
    return refuse(409, 'The image list changed; reload the editor', { revision: current.revision });
  }
  try {
    await writeFileAtomically(filePath, output, (await stat(filePath)).mode & 0o7777);
  } catch (error: unknown) {
    const reason = WRITE_REFUSALS.get(String((error as NodeJS.ErrnoException).code));
    if (!reason) {
      throw error;
    }
    return refuse(409, 'The image list file could not be replaced', { readOnlyReason: reason });
  }

  const imageAt = (node: unknown) => after.entries[seq.items.indexOf(node as never)].image;
  const added: string[] = [];
  const changed: Array<{ from: string; to: string }> = [];
  for (const [change, edit] of body.changes.entries()) {
    if (edit.operation === 'add') {
      added.push(imageAt(resultNodes.get(change)));
    } else if (edit.operation === 'set') {
      changed.push({
        from: before.entries[targets.get(change) as number].image,
        to: imageAt(resultNodes.get(change)),
      });
    }
  }
  const removed = body.changes.flatMap((edit, change) =>
    edit.operation === 'remove' ? [before.entries[targets.get(change) as number].image] : [],
  );

  const applied = await reloaded(watcher);
  return {
    status: 200,
    saved: true,
    applied,
    revision: configurationRevision(output),
    added,
    changed,
    removed,
    entries: entriesWithRaw(after),
    errors: applied
      ? []
      : [{ message: 'The image list was saved but the watcher did not apply it' }],
  };
}

/** `undefined` when no file watcher has that name. */
export async function writeWatcherImages(
  name: string,
  request: unknown,
): Promise<ImageEditOutcome | undefined> {
  const watcher = findFileWatcher(name);
  if (!watcher) {
    return undefined;
  }
  return withConfigurationWrite(async () => {
    try {
      return await performImageEdits(watcher, request);
    } catch {
      return refuse(500, 'Unable to save the image list');
    }
  });
}
