/**
 * A small parser for the Prometheus text exposition format, enough to read a GPU
 * exporter. The input is untrusted: it is scanned once, character by character, with
 * no backtracking expression over it, and every dimension of it is capped.
 */

export interface ExpositionSample {
  name: string;
  /** Null prototype, so a label called `__proto__` is just a label. */
  labels: Record<string, string>;
  value: number;
}

export interface ExpositionLimits {
  lines: number;
  lineLength: number;
  labels: number;
  /** Samples kept, so a name filter keeps unrelated series out of the count. */
  series: number;
}

export const EXPOSITION_LIMITS: Readonly<ExpositionLimits> = {
  lines: 100_000,
  lineLength: 16_384,
  labels: 64,
  series: 20_000,
};

export class ExpositionLimitError extends Error {
  constructor(what: string) {
    super(`The exposition is over the ${what} limit`);
    this.name = 'ExpositionLimitError';
  }
}

const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const INFINITY_PATTERN = /^([+-]?)inf(?:inity)?$/i;

function isNameStart(char: string): boolean {
  const lower = char >= 'a' && char <= 'z';
  const upper = char >= 'A' && char <= 'Z';
  return lower || upper || char === '_' || char === ':';
}

function isNameChar(char: string): boolean {
  return isNameStart(char) || (char >= '0' && char <= '9');
}

interface Cursor {
  readonly line: string;
  position: number;
}

function peek(cursor: Cursor): string {
  return cursor.line.charAt(cursor.position);
}

function skipSpaces(cursor: Cursor): boolean {
  const start = cursor.position;
  while (peek(cursor) === ' ' || peek(cursor) === '\t') {
    cursor.position += 1;
  }
  return cursor.position > start;
}

function consume(cursor: Cursor, char: string): boolean {
  if (peek(cursor) !== char) {
    return false;
  }
  cursor.position += 1;
  return true;
}

function readName(cursor: Cursor): string | undefined {
  if (!isNameStart(peek(cursor))) {
    return undefined;
  }
  const start = cursor.position;
  while (isNameChar(peek(cursor))) {
    cursor.position += 1;
  }
  return cursor.line.slice(start, cursor.position);
}

const ESCAPES: Record<string, string> = { '\\': '\\', '"': '"', n: '\n' };

/** The value of a quoted label, starting after its opening quote. */
function readQuoted(cursor: Cursor): string | undefined {
  let value = '';
  while (cursor.position < cursor.line.length) {
    const char = cursor.line.charAt(cursor.position);
    cursor.position += 1;
    if (char === '"') {
      return value;
    }
    if (char !== '\\') {
      value += char;
      continue;
    }
    const escaped = cursor.line.charAt(cursor.position);
    cursor.position += 1;
    value += ESCAPES[escaped] ?? `\\${escaped}`;
  }
  return undefined;
}

function readLabel(cursor: Cursor): [string, string] | undefined {
  const name = readName(cursor);
  skipSpaces(cursor);
  if (name === undefined || !consume(cursor, '=')) {
    return undefined;
  }
  skipSpaces(cursor);
  if (!consume(cursor, '"')) {
    return undefined;
  }
  const value = readQuoted(cursor);
  return value === undefined ? undefined : [name, value];
}

function readLabels(cursor: Cursor, limit: number): Record<string, string> | undefined {
  const labels: Record<string, string> = Object.create(null);
  let count = 0;
  for (;;) {
    skipSpaces(cursor);
    if (consume(cursor, '}')) {
      return labels;
    }
    const label = readLabel(cursor);
    if (!label) {
      return undefined;
    }
    count += 1;
    if (count > limit) {
      throw new ExpositionLimitError('label');
    }
    labels[label[0]] = label[1];
    skipSpaces(cursor);
    if (!consume(cursor, ',') && peek(cursor) !== '}') {
      return undefined;
    }
  }
}

function parseValue(text: string): number | undefined {
  if (NUMBER_PATTERN.test(text)) {
    return Number(text);
  }
  if (text.toLowerCase() === 'nan') {
    return Number.NaN;
  }
  const infinity = INFINITY_PATTERN.exec(text);
  if (!infinity) {
    return undefined;
  }
  return infinity[1] === '-' ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
}

function readWord(cursor: Cursor): string {
  const start = cursor.position;
  while (cursor.position < cursor.line.length && peek(cursor) !== ' ' && peek(cursor) !== '\t') {
    cursor.position += 1;
  }
  return cursor.line.slice(start, cursor.position);
}

/** The value, then an optional timestamp and an optional OpenMetrics exemplar. */
function readSampleTail(cursor: Cursor): number | undefined {
  const value = parseValue(readWord(cursor));
  skipSpaces(cursor);
  if (value === undefined || cursor.position >= cursor.line.length || peek(cursor) === '#') {
    return value;
  }
  if (!NUMBER_PATTERN.test(readWord(cursor))) {
    return undefined;
  }
  skipSpaces(cursor);
  return cursor.position >= cursor.line.length || peek(cursor) === '#' ? value : undefined;
}

function parseLine(
  line: string,
  accepts: (name: string) => boolean,
  labelLimit: number,
): ExpositionSample | undefined {
  const cursor: Cursor = { line, position: 0 };
  skipSpaces(cursor);
  const name = readName(cursor);
  if (name === undefined || !accepts(name)) {
    return undefined;
  }
  let separated = skipSpaces(cursor);
  let labels: Record<string, string> | undefined = Object.create(null);
  if (consume(cursor, '{')) {
    labels = readLabels(cursor, labelLimit);
    separated = skipSpaces(cursor);
  }
  if (!labels || !separated) {
    return undefined;
  }
  const value = readSampleTail(cursor);
  return value === undefined ? undefined : { name, labels, value };
}

function readLine(text: string, start: number, limit: number): { line: string; next: number } {
  const newline = text.indexOf('\n', start);
  const end = newline === -1 ? text.length : newline;
  if (end - start > limit) {
    throw new ExpositionLimitError('line length');
  }
  const contentEnd = text.charAt(end - 1) === '\r' ? end - 1 : end;
  return { line: text.slice(start, contentEnd), next: end + 1 };
}

/**
 * Every well-formed sample of the metrics `accepts` names. A malformed line is skipped;
 * input over a limit is refused as a whole, so a truncated read is never shown.
 */
export function parseExposition(
  text: string,
  accepts: (name: string) => boolean = () => true,
  limits: ExpositionLimits = EXPOSITION_LIMITS,
): ExpositionSample[] {
  const samples: ExpositionSample[] = [];
  let lineCount = 0;
  let start = 0;
  while (start < text.length) {
    lineCount += 1;
    if (lineCount > limits.lines) {
      throw new ExpositionLimitError('line count');
    }
    const { line, next } = readLine(text, start, limits.lineLength);
    start = next;
    if (line === '# EOF') {
      break;
    }
    const sample = parseLine(line, accepts, limits.labels);
    if (sample) {
      if (samples.length >= limits.series) {
        throw new ExpositionLimitError('series');
      }
      samples.push(sample);
    }
  }
  return samples;
}
