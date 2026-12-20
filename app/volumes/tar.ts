import { Readable, Transform } from 'node:stream';
import { VolumeBrowserError } from './errors.js';

const BLOCK_SIZE = 512;
const MAX_EXTENSION_HEADER_BYTES = 1024 * 1024;
const SIZE_FIELD = { start: 124, end: 136 } as const;
const TYPEFLAG_OFFSET = 156;

const PAX_EXTENDED = 0x78; // x
const PAX_GLOBAL = 0x67; // g
const GNU_LONG_NAME = 0x4c; // L
const GNU_LONG_LINK = 0x4b; // K
const REGULAR_FILE_TYPES = new Set([0x00, 0x30, 0x37]); // NUL, 0, 7 (contiguous)

function archiveError(status: number, message: string, reason: string): VolumeBrowserError {
  return new VolumeBrowserError(status, message, reason);
}

/** Pulls exact or bounded byte counts out of a chunked stream. */
class ChunkReader {
  private pending: Buffer = Buffer.alloc(0);
  private readonly iterator: AsyncIterator<unknown>;

  constructor(source: AsyncIterable<unknown>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async fill(): Promise<boolean> {
    const next = await this.iterator.next();
    if (next.done) {
      return false;
    }
    const chunk = next.value as Buffer;
    // Stryker disable next-line ConditionalExpression: concatenating onto an empty buffer yields the same bytes; the branch only saves a copy
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    return true;
  }

  /** Exactly `length` bytes, or undefined when the stream ends first. */
  async read(length: number): Promise<Buffer | undefined> {
    while (this.pending.length < length) {
      if (!(await this.fill())) {
        return undefined;
      }
    }
    const bytes = this.pending.subarray(0, length);
    this.pending = this.pending.subarray(length);
    return bytes;
  }

  /** The next non-empty run of at most `max` bytes, or undefined at the end. */
  async readUpTo(max: number): Promise<Buffer | undefined> {
    while (this.pending.length === 0) {
      if (!(await this.fill())) {
        return undefined;
      }
    }
    const bytes = this.pending.subarray(0, max);
    this.pending = this.pending.subarray(max);
    return bytes;
  }
}

function parseSize(field: Buffer): number {
  let value: number;
  if ((field[0] as number) & 0x80) {
    // GNU base-256 for sizes the octal field cannot hold.
    value = (field[0] as number) & 0x7f;
    for (let index = 1; index < field.length; index += 1) {
      value = value * 256 + (field[index] as number);
    }
  } else {
    const text = (field.toString('latin1').split('\0')[0] as string).trim();
    value = /^[0-7]+$/.test(text) ? Number.parseInt(text, 8) : Number.NaN;
  }
  if (!Number.isSafeInteger(value)) {
    throw archiveError(502, 'The archive header is not readable', 'archive-invalid');
  }
  return value;
}

/** The `size` record of a PAX extended header, if it has a usable one. */
function parsePaxSize(data: Buffer): number | undefined {
  let size: number | undefined;
  let offset = 0;
  // Stryker disable next-line EqualityOperator: at offset === data.length the search below finds no space and breaks, the same as the loop ending
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    // Stryker disable ConditionalExpression,UnaryOperator,BlockStatement: without the break, `toString(offset, -1)` is empty, so the length is NaN and the check below breaks
    if (space === -1) {
      break;
    }
    // Stryker restore ConditionalExpression,UnaryOperator,BlockStatement
    const length = Number.parseInt(data.toString('latin1', offset, space), 10);
    if (!Number.isInteger(length) || length <= space - offset + 1) {
      break;
    }
    const record = data.toString('utf8', space + 1, offset + length - 1);
    if (record.startsWith('size=')) {
      const value = Number(record.slice('size='.length));
      if (Number.isSafeInteger(value) && value >= 0) {
        size = value;
      }
    }
    offset += length;
  }
  return size;
}

function paddedLength(size: number): number {
  return Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
}

function createBody(reader: ChunkReader, size: number, source: Readable): Readable {
  let remaining = size;
  return new Readable({
    read() {
      if (remaining === 0) {
        this.push(null);
        return;
      }
      reader.readUpTo(remaining).then(
        (chunk) => {
          if (!chunk) {
            this.destroy(
              archiveError(502, 'The archive ended before the file did', 'archive-truncated'),
            );
            return;
          }
          remaining -= chunk.length;
          this.push(chunk);
        },
        (error: unknown) => this.destroy(error as Error),
      );
    },
    destroy(error, callback) {
      source.destroy();
      callback(error);
    },
  });
}

const EXTENSION_TYPES = new Set([PAX_EXTENDED, PAX_GLOBAL, GNU_LONG_NAME, GNU_LONG_LINK]);

/**
 * Pull the one regular file out of the tar `getArchive` returns for a file
 * path. Extension headers (PAX, GNU long name) are read past; any other kind
 * of first entry is refused. Resolves once the file header is read, so the
 * caller knows the size before a byte of the body is sent.
 * @param source - the tar stream; destroyed when the file has been read or the body is dropped
 */
export async function extractSingleFile(
  source: Readable,
): Promise<{ size: number; body: Readable }> {
  const reader = new ChunkReader(source);
  let paxSize: number | undefined;

  for (;;) {
    const header = await reader.read(BLOCK_SIZE);
    if (!header || header.every((byte) => byte === 0)) {
      throw archiveError(502, 'The archive has no file entry', 'archive-empty');
    }
    const type = header[TYPEFLAG_OFFSET] as number;
    const headerSize = parseSize(header.subarray(SIZE_FIELD.start, SIZE_FIELD.end));

    if (EXTENSION_TYPES.has(type)) {
      const data = await readExtension(reader, headerSize);
      if (type === PAX_EXTENDED) {
        paxSize = parsePaxSize(data.subarray(0, headerSize)) ?? paxSize;
      }
      continue;
    }

    if (!REGULAR_FILE_TYPES.has(type)) {
      throw archiveError(400, 'The path is not a regular file', 'not-a-file');
    }
    const size = paxSize ?? headerSize;
    return { size, body: createBody(reader, size, source) };
  }
}

const USTAR_NAME_BYTES = 100;
const MAX_FILENAME_BYTES = 255;
const PAX_HEADER_NAME = 'PaxHeaders.0';

export interface UploadTarEntry {
  /** A plain file name: no slash, no NUL, not `.` or `..`, at most 255 bytes. */
  name: string;
  /** The exact byte length of the body. */
  size: number;
  uid: number;
  gid: number;
  mode: number;
  /** Seconds since the epoch; defaults to now. */
  mtime?: number;
}

/**
 * Refuse a file name that could place the entry anywhere but directly in the
 * directory it is extracted into.
 * @param name - the last segment of the upload path
 */
export function assertUploadFilename(name: string): void {
  if (
    name === '' ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\0') ||
    Buffer.byteLength(name, 'utf8') > MAX_FILENAME_BYTES
  ) {
    throw archiveError(
      400,
      'The file name must be a plain name of at most 255 bytes, with no slash or NUL',
      'invalid-filename',
    );
  }
}

/**
 * One PAX record: `<length> <key>=<value>\n`, where the length counts its own
 * digits.
 */
function paxRecord(key: string, value: string): Buffer {
  const rest = Buffer.from(` ${key}=${value}\n`, 'utf8');
  // Stryker disable next-line ArithmeticOperator: the loop below converges on the same fixed point from either starting guess
  let length = rest.length + 1;
  for (;;) {
    const next = rest.length + String(length).length;
    if (next === length) {
      break;
    }
    length = next;
  }
  return Buffer.concat([Buffer.from(String(length), 'ascii'), rest]);
}

/**
 * Write `value` as a NUL-terminated octal field. A value the field cannot hold
 * is zeroed and returned as a PAX record to carry the real number instead.
 */
function writeNumeric(
  header: Buffer,
  fields: BlockFields,
  key: 'mode' | 'uid' | 'gid' | 'size' | 'mtime',
  offset: number,
  records: Buffer[],
): void {
  const width = key === 'size' || key === 'mtime' ? 12 : 8;
  const value = fields[key];
  const digits = value.toString(8);
  if (digits.length > width - 1) {
    records.push(paxRecord(key, String(value)));
    header.write(`${'0'.repeat(width - 1)}\0`, offset, 'ascii');
    return;
  }
  header.write(`${digits.padStart(width - 1, '0')}\0`, offset, 'ascii');
}

interface BlockFields {
  typeflag: string;
  name: Buffer;
  size: number;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
}

/** One ustar header block. Numbers too large for their field are pushed to `records`. */
function buildBlock(fields: BlockFields, records: Buffer[]): Buffer {
  const header = Buffer.alloc(BLOCK_SIZE);
  fields.name.copy(header, 0, 0, Math.min(fields.name.length, USTAR_NAME_BYTES));
  writeNumeric(header, fields, 'mode', 100, records);
  writeNumeric(header, fields, 'uid', 108, records);
  writeNumeric(header, fields, 'gid', 116, records);
  writeNumeric(header, fields, 'size', 124, records);
  writeNumeric(header, fields, 'mtime', 136, records);
  header.fill(0x20, 148, 156);
  header.write(fields.typeflag, TYPEFLAG_OFFSET, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

/**
 * The header blocks of a one-entry ustar archive, preceded by a PAX extended
 * header when the name is longer than the ustar field holds (100 bytes) or a
 * number does not fit its octal field.
 */
function buildUploadHeaders(entry: UploadTarEntry): Buffer {
  const name = Buffer.from(entry.name, 'utf8');
  const records: Buffer[] = [];
  if (name.length > USTAR_NAME_BYTES) {
    records.push(paxRecord('path', entry.name));
  }
  const fileHeader = buildBlock(
    {
      typeflag: '0',
      name,
      size: entry.size,
      mode: entry.mode,
      uid: entry.uid,
      gid: entry.gid,
      mtime: entry.mtime ?? Math.floor(Date.now() / 1000),
    },
    records,
  );
  if (records.length === 0) {
    return fileHeader;
  }
  const data = Buffer.concat(records);
  const paxHeader = buildBlock(
    {
      typeflag: 'x',
      name: Buffer.from(PAX_HEADER_NAME, 'ascii'),
      size: data.length,
      mode: 0o644,
      uid: 0,
      gid: 0,
      mtime: 0,
    },
    [],
  );
  return Buffer.concat([
    paxHeader,
    data,
    Buffer.alloc(paddedLength(data.length) - data.length),
    fileHeader,
  ]);
}

function lengthMismatch(): VolumeBrowserError {
  return archiveError(400, 'The request body does not match its Content-Length', 'length-mismatch');
}

/**
 * Wrap a body in a one-entry ustar archive as a stream, so Docker's archive
 * upload can take it without the file ever being held in memory. A tar entry
 * needs its size up front, so `entry.size` must be the body's exact length: a
 * body that is longer or shorter fails the stream instead of producing a
 * malformed archive.
 * @param entry - the one file in the archive
 * @param body - the file's bytes; destroyed with the archive stream
 */
export function createUploadTar(entry: UploadTarEntry, body: AsyncIterable<unknown>): Readable {
  assertUploadFilename(entry.name);
  if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
    throw archiveError(400, 'The file size is not valid', 'invalid-size');
  }
  const headers = buildUploadHeaders(entry);
  return Readable.from(
    (async function* () {
      yield headers;
      let seen = 0;
      for await (const chunk of body) {
        seen += (chunk as Buffer).length;
        if (seen > entry.size) {
          throw lengthMismatch();
        }
        yield chunk as Buffer;
      }
      if (seen !== entry.size) {
        throw lengthMismatch();
      }
      // Pad the last block, then two zero blocks end the archive.
      yield Buffer.alloc(paddedLength(entry.size) - entry.size + BLOCK_SIZE * 2);
    })(),
    { objectMode: false },
  );
}

/** Fails the stream with a 413 once more than `maxBytes` have passed through. */
export function createByteLimit(maxBytes: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > maxBytes) {
        callback(
          archiveError(413, `The download is larger than the ${maxBytes} byte limit`, 'too-large'),
        );
        return;
      }
      callback(null, chunk);
    },
  });
}

async function readExtension(reader: ChunkReader, headerSize: number) {
  if (headerSize > MAX_EXTENSION_HEADER_BYTES) {
    throw archiveError(502, 'The archive header is not readable', 'archive-invalid');
  }
  const data = await reader.read(paddedLength(headerSize));
  if (!data) {
    throw archiveError(502, 'The archive ended inside a header', 'archive-truncated');
  }
  return data;
}
