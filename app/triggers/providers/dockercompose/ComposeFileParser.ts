import fs from 'node:fs/promises';
import yaml, { type Pair, type ParsedNode } from 'yaml';
import { getErrorMessage } from '../../../util/error.js';

export const YAML_MAX_ALIAS_COUNT = 10_000;
export const COMPOSE_CACHE_MAX_ENTRIES = 256;

type ComposeTextEdit = {
  start: number;
  end: number;
  text: string;
};

type ComposeParserLog = {
  error?: (message: string) => void;
};

interface ComposeFileParserOptions {
  resolveComposeFilePath: (file: string) => string;
  getDefaultComposeFilePath?: () => string | null | undefined;
  getLog?: () => ComposeParserLog | undefined;
  composeCacheMaxEntries?: number;
}

function getLineStartOffset(text: string, offset: number) {
  const beforeOffset = Math.max(0, offset - 1);
  return text.lastIndexOf('\n', beforeOffset) + 1;
}

function getLineIndentationAtOffset(text: string, offset: number) {
  const lineStart = getLineStartOffset(text, offset);
  // Leading whitespace only: an explicit key (`? name`) puts its `? ` marker
  // between the line start and the key.
  return /^[ \t]*/.exec(text.slice(lineStart, offset))![0];
}

// Read the `?` indicator from the CST rather than the key's own line: the
// indicator can sit alone on the line above the key scalar.
function getExplicitKeyIndicatorOffset(mapNode: unknown, keyOffset: number) {
  const cstItems = (
    mapNode as {
      srcToken?: {
        items: { start: { type: string; offset: number }[]; key?: { offset: number } }[];
      };
    }
  ).srcToken?.items;
  const item = cstItems?.find((candidate) => candidate.key?.offset === keyOffset);
  return item?.start.find((token) => token.type === 'explicit-key-ind')?.offset;
}

function isExplicitKeyAtOffset(mapNode: unknown, text: string, keyOffset: number) {
  if (getExplicitKeyIndicatorOffset(mapNode, keyOffset) !== undefined) {
    return true;
  }
  // A document parsed without source tokens has no CST; fall back to the key's own line.
  const lineStart = getLineStartOffset(text, keyOffset);
  return text.slice(lineStart, keyOffset).trimStart().startsWith('?');
}

function getServiceChildIndentation(
  composeFileText: string,
  composeDoc: ComposeDocument,
  serviceValueNode: unknown,
  serviceIndentation: string,
) {
  // Prefer the indentation the file already uses for this service's own keys.
  if (yaml.isMap(serviceValueNode) && serviceValueNode.items.length > 0) {
    const firstChildKey = serviceValueNode.items[0].key as { range: number[] };
    // An own-line `?` indicator carries the indentation, not the key scalar below it.
    const indicatorOffset =
      getExplicitKeyIndicatorOffset(serviceValueNode, firstChildKey.range[0]) ??
      firstChildKey.range[0];
    return getLineIndentationAtOffset(composeFileText, indicatorOffset);
  }
  // No children to copy: reuse the step between the services key and its entries.
  const servicesPair = getMapPairByKey(composeDoc.contents, 'services');
  const servicesKeyOffset = (servicesPair!.key as { range: number[] }).range[0];
  const servicesIndentation = getLineIndentationAtOffset(composeFileText, servicesKeyOffset);
  const step = serviceIndentation.length - servicesIndentation.length;
  return `${serviceIndentation}${' '.repeat(Math.max(step, 1))}`;
}

function getMapPairByKey(
  mapNode: unknown,
  keyName: string,
): Pair<ParsedNode | null, ParsedNode | null> | undefined {
  return (mapNode as { items: Pair<ParsedNode | null, ParsedNode | null>[] }).items.find(
    (pair): pair is Pair<ParsedNode | null, ParsedNode | null> => {
      const pairKeyValue = (pair?.key as { value?: unknown })?.value;
      return `${pairKeyValue}` === keyName;
    },
  );
}

function formatReplacementImageValue(currentImageValueText: string, newImage: string) {
  if (currentImageValueText.startsWith("'") && currentImageValueText.endsWith("'")) {
    return `'${newImage.replace(/'/g, "''")}'`;
  }
  if (currentImageValueText.startsWith('"') && currentImageValueText.endsWith('"')) {
    return JSON.stringify(newImage);
  }
  return newImage;
}

function parseComposeDocument(composeFileText: string) {
  const parseDocumentOptions = {
    keepSourceTokens: true,
    maxAliasCount: YAML_MAX_ALIAS_COUNT,
  };
  const composeDoc = yaml.parseDocument(composeFileText, {
    ...(parseDocumentOptions as unknown as { keepSourceTokens: true }),
  });
  if (composeDoc.errors?.length > 0) {
    throw composeDoc.errors[0];
  }
  return composeDoc;
}

type ComposeDocument = ReturnType<typeof parseComposeDocument>;

function buildComposeServiceImageTextEdit(
  composeFileText: string,
  composeDoc: ComposeDocument,
  serviceName: string,
  newImage: string,
): ComposeTextEdit {
  const newline = composeFileText.includes('\r\n') ? '\r\n' : '\n';
  const servicesNode = composeDoc.get('services', true);
  if (!yaml.isMap(servicesNode)) {
    throw new Error('Unable to locate services section in compose file');
  }

  const servicePair = getMapPairByKey(servicesNode, serviceName);
  if (!servicePair) {
    throw new Error(`Unable to locate compose service ${serviceName}`);
  }

  const serviceValueNode = servicePair.value;
  if (yaml.isMap(serviceValueNode)) {
    const imagePair = getMapPairByKey(serviceValueNode, 'image');
    if (imagePair) {
      const imageValueRange = imagePair.value!.range!;
      const imageValueStart = imageValueRange[0];
      const imageValueEnd = imageValueRange[1];
      const currentImageValueText = composeFileText.slice(imageValueStart, imageValueEnd);
      const formattedImage = formatReplacementImageValue(currentImageValueText, newImage);
      return {
        start: imageValueStart,
        end: imageValueEnd,
        text: formattedImage,
      };
    }

    if (serviceValueNode?.srcToken?.type === 'flow-collection') {
      throw new Error(
        `Unable to insert compose image for flow-style service ${serviceName} without image key`,
      );
    }
  } else if (!(yaml.isScalar(serviceValueNode) && serviceValueNode.value === null)) {
    throw new Error(`Unable to patch compose service ${serviceName} because it is not a map`);
  }

  const serviceKeyOffset = servicePair.key!.range![0];
  if (isExplicitKeyAtOffset(servicesNode, composeFileText, serviceKeyOffset)) {
    throw new Error(
      `Unable to insert compose image for explicit-key service ${serviceName} without image key`,
    );
  }
  const serviceIndentation = getLineIndentationAtOffset(composeFileText, serviceKeyOffset);
  const imageIndentation = getServiceChildIndentation(
    composeFileText,
    composeDoc,
    serviceValueNode,
    serviceIndentation,
  );
  const lineBreakOffset = composeFileText.indexOf('\n', serviceKeyOffset);

  if (lineBreakOffset >= 0) {
    const insertionOffset = lineBreakOffset + 1;
    return {
      start: insertionOffset,
      end: insertionOffset,
      text: `${imageIndentation}image: ${newImage}${newline}`,
    };
  }

  return {
    start: composeFileText.length,
    end: composeFileText.length,
    text: `${newline}${imageIndentation}image: ${newImage}`,
  };
}

function applyComposeTextEdits(composeFileText: string, composeTextEdits: ComposeTextEdit[]) {
  const sortedEdits = [...composeTextEdits].sort(
    (left, right) => right.start - left.start || right.end - left.end,
  );
  let lastAppliedStart = composeFileText.length;
  let updatedComposeText = composeFileText;
  for (const composeTextEdit of sortedEdits) {
    if (composeTextEdit.end > lastAppliedStart) {
      throw new Error('Unable to apply overlapping compose edits');
    }
    updatedComposeText = `${updatedComposeText.slice(0, composeTextEdit.start)}${composeTextEdit.text}${updatedComposeText.slice(composeTextEdit.end)}`;
    lastAppliedStart = composeTextEdit.start;
  }
  return updatedComposeText;
}

/**
 * Update only one compose service image line while preserving original
 * formatting, comments, and key ordering elsewhere in the file.
 */
export function updateComposeServiceImageInText(
  composeFileText: string,
  serviceName: string,
  newImage: string,
  composeDoc: ComposeDocument | null = null,
) {
  const doc = composeDoc || parseComposeDocument(composeFileText);
  const composeTextEdit = buildComposeServiceImageTextEdit(
    composeFileText,
    doc,
    serviceName,
    newImage,
  );
  return applyComposeTextEdits(composeFileText, [composeTextEdit]);
}

/**
 * The literal `image` value of one compose service, or undefined when the
 * service is missing, is not a map or has no scalar image.
 */
export function getComposeServiceImageFromText(
  composeFileText: string,
  serviceName: string,
  composeDoc: ComposeDocument | null = null,
): string | undefined {
  const doc = composeDoc || parseComposeDocument(composeFileText);
  const servicesNode = doc.get('services', true);
  if (!yaml.isMap(servicesNode)) {
    return undefined;
  }
  const serviceValueNode = getMapPairByKey(servicesNode, serviceName)?.value;
  if (!yaml.isMap(serviceValueNode)) {
    return undefined;
  }
  const imageValueNode = getMapPairByKey(serviceValueNode, 'image')?.value;
  if (!yaml.isScalar(imageValueNode) || typeof imageValueNode.value !== 'string') {
    return undefined;
  }
  return imageValueNode.value;
}

export function updateComposeServiceImagesInText(
  composeFileText: string,
  serviceImageUpdates: Map<string, string>,
  composeDoc: ComposeDocument | null = null,
) {
  if (serviceImageUpdates.size === 0) {
    return composeFileText;
  }
  const doc = composeDoc || parseComposeDocument(composeFileText);
  const composeTextEdits: ComposeTextEdit[] = [];
  for (const [serviceName, newImage] of serviceImageUpdates.entries()) {
    composeTextEdits.push(
      buildComposeServiceImageTextEdit(composeFileText, doc, serviceName, newImage),
    );
  }
  return applyComposeTextEdits(composeFileText, composeTextEdits);
}

type ImagePair = Pair<ParsedNode | null, ParsedNode | null>;

function imagePairs(doc: ComposeDocument) {
  const services = doc.get('services', true);
  const pairs = new Map<string, ImagePair>();
  if (yaml.isMap(services)) {
    for (const { key, value } of services.items) {
      if (yaml.isScalar(key) && typeof key.value === 'string' && yaml.isMap(value)) {
        const image = getMapPairByKey(value, 'image');
        if (image) pairs.set(key.value, image);
      }
    }
  }
  return pairs;
}

function imageValueText(text: string, pair: ImagePair | undefined) {
  if (!pair) return undefined;
  const range = pair.value?.range;
  return range ? text.slice(range[0], range[1]) : '';
}

function imageLine(text: string, pair: ImagePair) {
  const start = getLineStartOffset(text, pair.key!.range![0]);
  const newline = text.indexOf('\n', pair.key!.range![0]);
  const end = newline === -1 ? text.length : newline + 1;
  return { start, end, text: text.slice(start, end) };
}

function restoreImageEntry(
  service: string,
  texts: { original: string; updated: string; current: string },
  pairs: { before?: ImagePair; written: ImagePair; live?: ImagePair },
): ComposeTextEdit | string | undefined {
  const oldValue = imageValueText(texts.original, pairs.before);
  const writtenValue = imageValueText(texts.updated, pairs.written);
  const liveValue = imageValueText(texts.current, pairs.live);
  // A value already undone by the operator needs no further change.
  if (oldValue === writtenValue || liveValue === oldValue) {
    return undefined;
  }
  if (
    !pairs.live ||
    liveValue !== writtenValue ||
    pairs.live.value?.tag !== pairs.written.value?.tag
  ) {
    return `Cannot restore image for compose service ${service}: its image changed after Drydock wrote the file`;
  }
  if (oldValue !== undefined) {
    const [start, end] = pairs.live.value!.range!;
    return { start, end, text: oldValue };
  }
  const line = imageLine(texts.current, pairs.live);
  // Only delete a whole line when it is still the single entry Drydock inserted.
  if (line.text !== imageLine(texts.updated, pairs.written).text) {
    return `Cannot remove inserted image for compose service ${service}: its image entry changed after Drydock wrote the file`;
  }
  return { ...line, text: '' };
}

export function restoreComposeServiceImagesInText(
  original: string,
  updated: string,
  current: string,
  preserve: ReadonlySet<string>,
) {
  if (current === original) return { text: current, conflicts: [] };
  if (current === updated && preserve.size === 0) return { text: original, conflicts: [] };

  const before = imagePairs(parseComposeDocument(original));
  const written = imagePairs(parseComposeDocument(updated));
  const live = imagePairs(parseComposeDocument(current));
  const edits: ComposeTextEdit[] = [];
  const conflicts: string[] = [];
  for (const [service, writtenPair] of written) {
    if (preserve.has(service)) continue;
    const result = restoreImageEntry(
      service,
      { original, updated, current },
      {
        before: before.get(service),
        written: writtenPair,
        live: live.get(service),
      },
    );
    if (typeof result === 'string') conflicts.push(result);
    else if (result) edits.push(result);
  }
  return { text: applyComposeTextEdits(current, edits), conflicts };
}

class ComposeFileParser {
  _composeCacheMaxEntries = COMPOSE_CACHE_MAX_ENTRIES;
  _composeObjectCache = new Map<string, { mtimeMs: number; compose: unknown }>();
  _composeDocumentCache = new Map<string, { mtimeMs: number; composeDoc: ComposeDocument }>();

  private readonly resolveComposeFilePath: (file: string) => string;
  private readonly getDefaultComposeFilePath: () => string | null | undefined;
  private readonly getLog: () => ComposeParserLog | undefined;

  constructor(options: ComposeFileParserOptions) {
    if (typeof options?.resolveComposeFilePath !== 'function') {
      throw new TypeError('ComposeFileParser requires dependency "resolveComposeFilePath"');
    }

    this.resolveComposeFilePath = options.resolveComposeFilePath;
    this.getDefaultComposeFilePath = options.getDefaultComposeFilePath || (() => null);
    this.getLog = options.getLog || (() => undefined);

    if (typeof options.composeCacheMaxEntries === 'number') {
      this._composeCacheMaxEntries = options.composeCacheMaxEntries;
    }
  }

  setComposeCacheMaxEntries(maxEntries: number) {
    this._composeCacheMaxEntries = maxEntries;
    if (this._composeCacheMaxEntries < 1) {
      this._composeObjectCache.clear();
      this._composeDocumentCache.clear();
      return;
    }

    while (this._composeObjectCache.size > this._composeCacheMaxEntries) {
      const oldestCacheKey = this._composeObjectCache.keys().next().value;
      this._composeObjectCache.delete(oldestCacheKey);
    }
    while (this._composeDocumentCache.size > this._composeCacheMaxEntries) {
      const oldestCacheKey = this._composeDocumentCache.keys().next().value;
      this._composeDocumentCache.delete(oldestCacheKey);
    }
  }

  invalidateComposeCaches(filePath: string) {
    this._composeObjectCache.delete(filePath);
    this._composeDocumentCache.delete(filePath);
  }

  setComposeCacheEntry(
    cache: Map<
      string,
      { mtimeMs: number; compose: unknown } | { mtimeMs: number; composeDoc: unknown }
    >,
    filePath: string,
    value: { mtimeMs: number; compose: unknown } | { mtimeMs: number; composeDoc: unknown },
  ) {
    if (this._composeCacheMaxEntries < 1) {
      cache.clear();
      return;
    }
    if (cache.has(filePath)) {
      cache.delete(filePath);
    }
    cache.set(filePath, value);
    while (cache.size > this._composeCacheMaxEntries) {
      const oldestCacheKey = cache.keys().next().value;
      cache.delete(oldestCacheKey);
    }
  }

  getCachedComposeDocument(filePath: string, mtimeMs: number, composeFileText: string) {
    const cachedComposeDocument = this._composeDocumentCache.get(filePath);
    if (cachedComposeDocument && cachedComposeDocument.mtimeMs === mtimeMs) {
      this.setComposeCacheEntry(this._composeDocumentCache, filePath, cachedComposeDocument);
      return cachedComposeDocument.composeDoc;
    }
    const composeDoc = parseComposeDocument(composeFileText);
    this.setComposeCacheEntry(this._composeDocumentCache, filePath, {
      mtimeMs,
      composeDoc,
    });
    return composeDoc;
  }

  /**
   * Read docker-compose file as a buffer.
   * @param file - Optional file path, defaults to configuration file
   * @returns {Promise<Buffer>}
   */
  getComposeFile(file: string | null = null) {
    const configuredFilePath = file || this.getDefaultComposeFilePath();
    const filePath = this.resolveComposeFilePath(configuredFilePath as string);
    try {
      return fs.readFile(filePath);
    } catch (e: unknown) {
      this.getLog()?.error?.(
        `Error when reading the docker-compose yaml file ${filePath} (${getErrorMessage(e, String(e))})`,
      );
      throw e;
    }
  }

  /**
   * Read docker-compose file as an object.
   * @param file - Optional file path, defaults to configuration file
   * @returns {Promise<unknown>}
   */
  async getComposeFileAsObject(file: string | null = null) {
    const configuredFilePath = file || this.getDefaultComposeFilePath();
    try {
      const filePath = this.resolveComposeFilePath(configuredFilePath as string);
      const composeFileStat = await fs.stat(filePath);
      const cachedComposeObject = this._composeObjectCache.get(filePath);
      if (cachedComposeObject && cachedComposeObject.mtimeMs === composeFileStat.mtimeMs) {
        this.setComposeCacheEntry(this._composeObjectCache, filePath, cachedComposeObject);
        return cachedComposeObject.compose;
      }
      const compose = yaml.parse((await this.getComposeFile(filePath)).toString(), {
        maxAliasCount: YAML_MAX_ALIAS_COUNT,
      });
      this.setComposeCacheEntry(this._composeObjectCache, filePath, {
        mtimeMs: composeFileStat.mtimeMs,
        compose,
      });
      return compose;
    } catch (e: unknown) {
      this.getLog()?.error?.(
        `Error when parsing the docker-compose yaml file ${configuredFilePath} (${getErrorMessage(
          e,
          String(e),
        )})`,
      );
      throw e;
    }
  }
}

export default ComposeFileParser;
