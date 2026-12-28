import { Readable } from 'node:stream';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { VolumeBrowserError } from './errors.js';
import { assertUploadFilename, createUploadTar, extractSingleFile } from './tar.js';

const BLOCK = 512;

interface ParsedEntry {
  name: string;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  size: number;
  content: Buffer;
}

function chunked(data: Buffer, chunkSize: number): Readable {
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    chunks.push(data.subarray(offset, offset + chunkSize));
  }
  return Readable.from(chunks, { objectMode: false });
}

async function readAll(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function field(block: Buffer, start: number, end: number): string {
  return (block.toString('latin1', start, end).split('\0')[0] as string).trim();
}

function checksumOk(block: Buffer): boolean {
  const copy = Buffer.from(block);
  copy.fill(0x20, 148, 156);
  const sum = copy.reduce((total, byte) => total + byte, 0);
  return Number.parseInt(field(block, 148, 154), 8) === sum;
}

function parsePaxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = Number.parseInt(data.toString('latin1', offset, space), 10);
    const record = data.toString('utf8', space + 1, offset + length - 1);
    const equals = record.indexOf('=');
    records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

/** An independent reading of the writer's archive: every header, PAX overrides applied. */
function parseArchive(archive: Buffer): { entry: ParsedEntry; headers: Buffer[] } {
  const headers: Buffer[] = [];
  let pax = new Map<string, string>();
  let offset = 0;
  for (;;) {
    const block = archive.subarray(offset, offset + BLOCK);
    headers.push(block);
    const size = Number.parseInt(field(block, 124, 136), 8);
    offset += BLOCK;
    if (String.fromCharCode(block[156] as number) === 'x') {
      pax = parsePaxRecords(archive.subarray(offset, offset + size));
      offset += Math.ceil(size / BLOCK) * BLOCK;
      continue;
    }
    const octal = (start: number, end: number, key: string) =>
      Number(pax.get(key) ?? Number.parseInt(field(block, start, end), 8));
    const nameField = block.subarray(0, 100);
    const nul = nameField.indexOf(0);
    const name = pax.get('path') ?? nameField.toString('utf8', 0, nul === -1 ? 100 : nul);
    const fileSize = octal(124, 136, 'size');
    const content = archive.subarray(offset, offset + fileSize);
    offset += Math.ceil(fileSize / BLOCK) * BLOCK;
    // Padding, then two zero blocks end the archive.
    expect(archive.length - offset).toBe(BLOCK * 2);
    expect(archive.subarray(offset).every((byte) => byte === 0)).toBe(true);
    return {
      headers,
      entry: {
        name,
        mode: octal(100, 108, 'mode'),
        uid: octal(108, 116, 'uid'),
        gid: octal(116, 124, 'gid'),
        mtime: octal(136, 148, 'mtime'),
        size: fileSize,
        content: Buffer.from(content),
      },
    };
  }
}

function validName(name: string): boolean {
  try {
    assertUploadFilename(name);
    return true;
  } catch {
    return false;
  }
}

// Short names, names that spill into a PAX header (101 to 255 bytes) and
// multibyte names.
const fileName = fc
  .oneof(
    fc.string({ unit: 'grapheme', minLength: 1, maxLength: 40 }),
    fc.string({ unit: 'grapheme-ascii', minLength: 1, maxLength: 255 }),
    fc.string({ unit: 'grapheme', minLength: 30, maxLength: 120 }),
    fc.integer({ min: 95, max: 110 }).map((length) => 'n'.repeat(length)),
  )
  .filter(validName);

const body = fc.uint8Array({ maxLength: 1500 }).map((bytes) => Buffer.from(bytes));

const entryFields = fc.record({
  name: fileName,
  uid: fc.oneof(fc.integer({ min: 0, max: 0o7777777 }), fc.integer({ min: 0, max: 2 ** 32 })),
  gid: fc.oneof(fc.integer({ min: 0, max: 0o7777777 }), fc.integer({ min: 0, max: 2 ** 32 })),
  mode: fc.oneof(fc.integer({ min: 0, max: 0o7777 }), fc.integer({ min: 0, max: 2 ** 32 })),
  mtime: fc.oneof(fc.integer({ min: 0, max: 2 ** 33 - 1 }), fc.integer({ min: 0, max: 2 ** 40 })),
});

async function writeArchive(
  fields: { name: string; uid: number; gid: number; mode: number; mtime: number },
  content: Buffer,
  bodyChunk: number,
): Promise<Buffer> {
  return readAll(createUploadTar({ ...fields, size: content.length }, chunked(content, bodyChunk)));
}

const chunkSize = fc.integer({ min: 1, max: 1100 });

function typedFailure(error: unknown): void {
  expect(error).toBeInstanceOf(VolumeBrowserError);
  expect((error as VolumeBrowserError).status).toBeGreaterThanOrEqual(400);
}

/** Runs the reader to the end of the body; every failure has to be the typed one. */
async function drive(archive: Buffer, size: number): Promise<void> {
  let extracted: { size: number; body: Readable };
  try {
    extracted = await extractSingleFile(chunked(archive, size));
  } catch (error) {
    typedFailure(error);
    return;
  }
  let bytes: Buffer;
  try {
    bytes = await readAll(extracted.body);
  } catch (error) {
    typedFailure(error);
    return;
  }
  expect(bytes.length).toBe(extracted.size);
  expect(extracted.size).toBeLessThanOrEqual(archive.length);
}

const typeflag = fc.constantFrom('0', '\0', '7', 'x', 'g', 'L', 'K', '5', '2', '1', 'A');
const sizeField = fc.oneof(
  fc
    .integer({ min: 0, max: 3000 })
    .map((size) => Buffer.from(`${size.toString(8).padStart(11, '0')}\0`)),
  fc.uint8Array({ minLength: 12, maxLength: 12 }).map((bytes) => Buffer.from(bytes)),
  fc
    .uint8Array({ minLength: 11, maxLength: 11 })
    .map((bytes) => Buffer.concat([Buffer.from([0x80]), Buffer.from(bytes)])),
  fc.constant(Buffer.from('77777777777\0')),
  fc.constant(Buffer.alloc(12, 0xff)),
);
const headerBlock = fc.tuple(typeflag, sizeField).map(([flag, size]) => {
  const block = Buffer.alloc(BLOCK);
  size.copy(block, 124);
  block.write(flag, 156, 'latin1');
  return block;
});

const forgedArchive = fc
  .tuple(fc.array(headerBlock, { minLength: 1, maxLength: 3 }), fc.uint8Array({ maxLength: 4000 }))
  .map(([blocks, tail]) => Buffer.concat([...blocks, Buffer.from(tail)]));

describe('volume tar fuzz tests', () => {
  it('reads back a one-entry archive', async () => {
    const archive = await writeArchive(
      { name: 'a.txt', uid: 1, gid: 2, mode: 0o644, mtime: 3 },
      Buffer.from('hello'),
      2,
    );
    const extracted = await extractSingleFile(chunked(archive, 7));
    expect(await readAll(extracted.body)).toEqual(Buffer.from('hello'));
  });

  fcTest.prop([entryFields, body, chunkSize])(
    'the writer round-trips name, mode, owner, mtime and bytes',
    async (fields, content, bodyChunk) => {
      const archive = await writeArchive(fields, content, bodyChunk);
      expect(archive.length % BLOCK).toBe(0);
      const { entry } = parseArchive(archive);
      expect(entry).toEqual({ ...fields, size: content.length, content });
    },
  );

  fcTest.prop([entryFields, body, chunkSize, chunkSize])(
    'the reader returns the size and bytes the writer wrote, however the chunks fall',
    async (fields, content, bodyChunk, readChunk) => {
      const archive = await writeArchive(fields, content, bodyChunk);
      const extracted = await extractSingleFile(chunked(archive, readChunk));
      expect(extracted.size).toBe(content.length);
      expect(await readAll(extracted.body)).toEqual(content);
    },
  );

  fcTest.prop([entryFields, body])(
    'every header block the writer emits carries a valid checksum',
    async (fields, content) => {
      const { headers } = parseArchive(await writeArchive(fields, content, 512));
      expect(headers.length).toBeGreaterThanOrEqual(1);
      expect(headers.every(checksumOk)).toBe(true);
    },
  );

  fcTest.prop([entryFields, body, fc.nat(), fc.integer({ min: 1, max: 255 })])(
    'changing any byte of a header breaks its checksum',
    async (fields, content, position, delta) => {
      const { headers } = parseArchive(await writeArchive(fields, content, 512));
      const header = Buffer.from(headers[position % headers.length] as Buffer);
      // The checksum field itself is the one place a change can be neutral.
      const index = (position * 7919) % BLOCK;
      fc.pre(index < 148 || index >= 156);
      header[index] = ((header[index] as number) + delta) % 256;
      expect(checksumOk(header)).toBe(false);
    },
  );

  fcTest.prop([
    // Filter characters, not whole names: nearly every name this long holds a NUL or a slash.
    fc.string({
      unit: fc
        .integer({ min: 0x01, max: 0x7f })
        .filter((code) => code !== 0x2f)
        .map((code) => String.fromCharCode(code)),
      minLength: 256,
      maxLength: 400,
    }),
    fc.integer({ min: 0, max: 200 }),
  ])('a name over 255 bytes is rejected, never truncated', async (name, extra) => {
    const longName = `${name}${'x'.repeat(extra)}`;
    expect(() => assertUploadFilename(longName)).toThrow(VolumeBrowserError);
    try {
      createUploadTar(
        { name: longName, size: 0, uid: 0, gid: 0, mode: 0o644 },
        chunked(Buffer.alloc(0), 1),
      );
      expect.unreachable('the writer accepted a name over the limit');
    } catch (error) {
      typedFailure(error);
      expect((error as VolumeBrowserError).reason).toBe('invalid-filename');
    }
  });

  fcTest.prop([fc.string({ unit: 'grapheme', minLength: 86, maxLength: 120 })])(
    'a multibyte name is bounded by its UTF-8 bytes, not its length',
    (name) => {
      const bytes = Buffer.byteLength(name, 'utf8');
      fc.pre(!name.includes('\0') && !name.includes('/') && name !== '.' && name !== '..');
      if (bytes > 255) {
        expect(() => assertUploadFilename(name)).toThrow(VolumeBrowserError);
      } else {
        expect(() => assertUploadFilename(name)).not.toThrow();
      }
    },
  );

  fcTest.prop([entryFields, body, fc.integer({ min: 1, max: 600 }), fc.boolean()])(
    'a body that does not match the declared size fails the stream with the typed error',
    async (fields, content, skew, longer) => {
      const declared = longer
        ? content.length - Math.min(skew, content.length)
        : content.length + skew;
      fc.pre(declared !== content.length);
      const stream = createUploadTar({ ...fields, size: declared }, chunked(content, 64));
      await expect(readAll(stream)).rejects.toMatchObject({
        reason: 'length-mismatch',
        status: 400,
      });
    },
  );

  fcTest.prop([fc.uint8Array({ maxLength: 3000 }).map((bytes) => Buffer.from(bytes)), chunkSize])(
    'the reader rejects or returns a body that fits the buffer, whatever the bytes',
    async (archive, size) => {
      await drive(archive, size);
    },
  );

  fcTest.prop([forgedArchive, chunkSize])(
    'the reader copes with forged headers: any type flag, size field and length',
    async (archive, size) => {
      await drive(archive, size);
    },
  );

  fcTest.prop([
    entryFields,
    body,
    fc.array(fc.tuple(fc.nat(), fc.integer({ min: 0, max: 255 })), { maxLength: 6 }),
    fc.option(fc.nat(), { nil: undefined }),
    chunkSize,
  ])(
    'the reader copes with a valid archive that has bytes flipped or the end cut off',
    async (fields, content, flips, cut, size) => {
      const valid = Buffer.from(await writeArchive(fields, content, 512));
      for (const [position, value] of flips) {
        valid[position % valid.length] = value;
      }
      const archive = cut === undefined ? valid : valid.subarray(0, cut % (valid.length + 1));
      await drive(archive, size);
    },
  );
});
