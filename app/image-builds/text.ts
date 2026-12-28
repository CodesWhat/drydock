/**
 * Everything a build prints passes through here before it is stored or streamed:
 * terminal sequences and control characters come out, and values that must not be
 * logged are replaced.
 */
import { StringDecoder } from 'node:string_decoder';
import { LIMITS } from './types.js';

const REDACTED = '[redacted]';
const MIN_REDACTED_LENGTH = 4;
// Room to keep back from an unterminated line, so a split escape sequence stays whole.
const MIN_HOLDBACK = 64;

const SEQUENCES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes is the point
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|([PX^_])|[ -/]*[0-9:;<=>?@A-OQ-WYZ\\`-~])/g;
const CONTROLS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function stripSequences(text: string): string {
  const parts: string[] = [];
  let start = 0;
  let unterminated = false;
  SEQUENCES.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SEQUENCES.exec(text)) !== null) {
    if (match[1]) {
      // No later string can terminate either once the first search reaches the end.
      const end = unterminated ? -1 : text.indexOf('\u001b\\', SEQUENCES.lastIndex);
      if (end < 0) {
        unterminated = true;
        continue;
      }
      SEQUENCES.lastIndex = end + 2;
    }
    parts.push(text.slice(start, match.index));
    start = SEQUENCES.lastIndex;
  }
  parts.push(text.slice(start));
  return parts.join('');
}

export function stripControls(text: string): string {
  return text.replace(CONTROLS, '');
}

/** Replaces known values, including each line of a multi-line one and its encoded forms. */
export class Redactor {
  private readonly values = new Set<string>();

  private longestValue = 0;

  constructor(values: Iterable<string> = []) {
    for (const value of values) {
      this.add(value);
    }
  }

  add(value: string): void {
    const candidates = [value, ...value.split(/\r\n|\n|\r/)];
    for (const candidate of candidates) {
      const printable = stripControls(stripSequences(candidate));
      for (const form of [
        candidate,
        printable,
        // A lone surrogate would make encodeURIComponent throw.
        encodeURIComponent(Buffer.from(candidate).toString()),
        JSON.stringify(candidate).slice(1, -1),
      ]) {
        if (form.length >= MIN_REDACTED_LENGTH && candidate.length >= MIN_REDACTED_LENGTH) {
          this.values.add(form);
          this.longestValue = Math.max(this.longestValue, form.length);
        }
      }
    }
  }

  get longest(): number {
    return this.longestValue;
  }

  redact(text: string): string {
    const ranges: [number, number][] = [];
    for (const value of this.values) {
      for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
        ranges.push([at, at + value.length]);
      }
    }
    if (ranges.length === 0) {
      return text;
    }
    ranges.sort((first, second) => first[0] - second[0]);
    let result = '';
    let copied = 0;
    let [start, end] = ranges[0];
    for (const [nextStart, nextEnd] of ranges.slice(1)) {
      if (nextStart < end) {
        end = Math.max(end, nextEnd);
        continue;
      }
      result += `${text.slice(copied, start)}${REDACTED}`;
      copied = end;
      [start, end] = [nextStart, nextEnd];
    }
    return `${result}${text.slice(copied, start)}${REDACTED}${text.slice(end)}`;
  }

  /** Printable and redacted. */
  clean(text: string): string {
    return this.redact(stripControls(stripSequences(text)));
  }
}

/** Cuts text into pieces of at most `maxBytes` UTF-8 bytes without splitting a character. */
export function splitByBytes(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text) <= maxBytes) {
    return [text];
  }
  const pieces: string[] = [];
  let piece = '';
  let size = 0;
  for (const character of text) {
    const bytes = Buffer.byteLength(character);
    if (size + bytes > maxBytes) {
      pieces.push(piece);
      piece = '';
      size = 0;
    }
    piece += character;
    size += bytes;
  }
  pieces.push(piece);
  return pieces;
}

/**
 * Turns one output stream's chunks into clean lines. A value to redact can arrive
 * in pieces, so nothing is redacted until its line is whole, and a line too long to
 * wait for keeps back enough to finish a value that started in it.
 */
export class LineAssembler {
  private readonly decoder = new StringDecoder('utf8');

  private pending = '';

  private skipLineFeed = false;

  constructor(
    private readonly redactor: Redactor,
    private readonly maxBytes: number = LIMITS.lineBytes,
  ) {}

  push(chunk: Buffer | string): string[] {
    let text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (text === '') {
      return [];
    }
    if (this.skipLineFeed && text.startsWith('\n')) {
      text = text.slice(1);
    }
    this.skipLineFeed = text.endsWith('\r');
    const parts = (this.pending + text).split(/\r\n|\n|\r/);
    this.pending = parts.pop() as string;
    return [...parts.flatMap((part) => this.finish(part)), ...this.overflow()];
  }

  end(): string[] {
    const rest = this.pending + this.decoder.end();
    this.pending = '';
    return rest === '' ? [] : this.finish(rest);
  }

  private finish(line: string): string[] {
    return splitByBytes(this.redactor.clean(line), this.maxBytes);
  }

  private overflow(): string[] {
    const holdback = Math.max(this.redactor.longest, MIN_HOLDBACK);
    if (this.pending.length <= this.maxBytes + holdback) {
      return [];
    }
    const redacted = this.redactor.redact(stripSequences(this.pending));
    const cut = Math.max(0, redacted.length - holdback);
    this.pending = redacted.slice(cut);
    const head = redacted.slice(0, cut);
    return head === '' ? [] : this.finish(head);
  }
}
