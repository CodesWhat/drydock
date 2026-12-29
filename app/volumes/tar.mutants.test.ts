import { Readable } from 'node:stream';
import { VolumeBrowserError } from './errors.js';
import {
  assertUploadFilename,
  createByteLimit,
  createUploadTar,
  extractSingleFile,
} from './tar.js';

const BLOCK = 512;
const END = Buffer.alloc(BLOCK * 2);

function header(name: string, size: number, typeflag: string): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 'latin1');
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  block.write(typeflag, 156, 'latin1');
  return block;
}

function entry(name: string, content: Buffer | string, typeflag = '0'): Buffer {
  const data = Buffer.from(content);
  const padding = (BLOCK - (data.length % BLOCK)) % BLOCK;
  return Buffer.concat([header(name, data.length, typeflag), data, Buffer.alloc(padding)]);
}

/** A file whose size field holds exactly `field`, followed by `content`. */
function fileWithSizeField(field: string, content: string): Buffer {
  const block = header('f', 0, '0');
  block.fill(0, 124, 136);
  block.write(field, 124, 'latin1');
  const data = Buffer.from(content);
  return Buffer.concat([block, data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK), END]);
}

const source = (archive: Buffer) => Readable.from([archive], { objectMode: false });

async function failure(promise: Promise<unknown>): Promise<VolumeBrowserError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VolumeBrowserError);
    return error as VolumeBrowserError;
  }
  throw new Error('expected a rejection');
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

describe('tar size field parsing', () => {
  test('reads an octal size padded with spaces', async () => {
    const result = await extractSingleFile(source(fileWithSizeField('   12\0', 'abcdefghij')));

    expect(result.size).toBe(10);
    expect(await readAll(result.body)).toStrictEqual(Buffer.from('abcdefghij'));
  });

  test('reads an octal size followed by a space', async () => {
    const result = await extractSingleFile(source(fileWithSizeField('12 \0', 'abcdefghij')));

    expect(result.size).toBe(10);
  });

  test.each([
    ['trailing garbage', '12x\0'],
    ['a plus sign', '+12\0'],
    ['a minus sign', '-1\0'],
    ['a non-octal digit', '78\0'],
  ])('refuses a size field with %s', async (_label, field) => {
    const error = await failure(extractSingleFile(source(fileWithSizeField(field, 'abc'))));

    expect(error.status).toBe(502);
    expect(error.reason).toBe('archive-invalid');
    expect(error.message).toBe('The archive header is not readable');
  });
});

describe('tar PAX size records', () => {
  const pax = (records: string, typeflag = 'x') => entry('PaxHeaders/f', records, typeflag);
  const regular = Buffer.concat([entry('f', 'abc'), END]);

  test('stops at a record that is too short for its own prefix, even if a valid one follows', async () => {
    const result = await extractSingleFile(source(Buffer.concat([pax('2 9 size=7\n'), regular])));

    expect(result.size).toBe(3);
  });

  test('reads a size record that is followed by another record', async () => {
    const result = await extractSingleFile(
      source(Buffer.concat([pax('9 size=2\n11 mtime=1\n'), entry('f', 'abc'), END])),
    );

    expect(result.size).toBe(2);
    expect(await readAll(result.body)).toStrictEqual(Buffer.from('ab'));
  });

  test('ignores a record that is not a size record even when its tail is a number', async () => {
    const result = await extractSingleFile(source(Buffer.concat([pax('11 abcde12\n'), regular])));

    expect(result.size).toBe(3);
  });

  test('ignores a negative size record', async () => {
    const result = await extractSingleFile(source(Buffer.concat([pax('11 size=-5\n'), regular])));

    expect(result.size).toBe(3);
  });

  test('honours a size record of zero', async () => {
    const result = await extractSingleFile(
      source(Buffer.concat([pax('9 size=0\n'), entry('f', 'abc'), END])),
    );

    expect(result.size).toBe(0);
    expect(await readAll(result.body)).toHaveLength(0);
  });

  test('ignores a size record in a GNU long name header', async () => {
    const result = await extractSingleFile(
      source(Buffer.concat([pax('9 size=7\n', 'L'), regular])),
    );

    expect(result.size).toBe(3);
  });

  test('accepts an extension header exactly at the 1 MiB cap', async () => {
    const extension = Buffer.concat([
      header('PaxHeaders/f', 1024 * 1024, 'x'),
      Buffer.alloc(1024 * 1024),
    ]);

    const result = await extractSingleFile(source(Buffer.concat([extension, regular])));

    expect(result.size).toBe(3);
  });
});

describe('tar extraction messages', () => {
  test('words the empty archive refusal', async () => {
    const error = await failure(extractSingleFile(source(END)));

    expect(error.reason).toBe('archive-empty');
    expect(error.message).toBe('The archive has no file entry');
  });

  test('words the oversized extension header refusal', async () => {
    const error = await failure(
      extractSingleFile(source(header('PaxHeaders/f', 1024 * 1024 + 1, 'x'))),
    );

    expect(error.reason).toBe('archive-invalid');
    expect(error.message).toBe('The archive header is not readable');
  });

  test('words the cut-short extension header refusal', async () => {
    const error = await failure(
      extractSingleFile(
        source(Buffer.concat([header('PaxHeaders/f', 100, 'x'), Buffer.alloc(10)])),
      ),
    );

    expect(error.reason).toBe('archive-truncated');
    expect(error.message).toBe('The archive ended inside a header');
  });

  test('words the not-a-file refusal', async () => {
    const error = await failure(
      extractSingleFile(source(Buffer.concat([entry('d', '', '5'), END]))),
    );

    expect(error.status).toBe(400);
    expect(error.reason).toBe('not-a-file');
    expect(error.message).toBe('The path is not a regular file');
  });

  test('words the truncated body failure', async () => {
    const archive = Buffer.concat([header('f', 100, '0'), Buffer.from('short')]);
    const result = await extractSingleFile(source(archive));

    const error = await failure(readAll(result.body));

    expect(error.reason).toBe('archive-truncated');
    expect(error.message).toBe('The archive ended before the file did');
  });
});

describe('tar upload headers', () => {
  const uploadEntry = {
    name: 'a.txt',
    size: 5,
    uid: 1000,
    gid: 1000,
    mode: 0o644,
    mtime: 1700000000,
  };
  const body = (...chunks: string[]) =>
    (async function* () {
      for (const chunk of chunks) {
        yield Buffer.from(chunk);
      }
    })();
  const field = (block: Buffer, start: number, end: number) =>
    block.subarray(start, end).toString('latin1').split('\0')[0];

  test('words the filename refusal', () => {
    let caught: unknown;
    try {
      assertUploadFilename('a/b');
    } catch (error) {
      caught = error;
    }

    expect((caught as VolumeBrowserError).message).toBe(
      'The file name must be a plain name of at most 255 bytes, with no slash or NUL',
    );
  });

  test.each([
    ['a negative size', -1],
    ['a fractional size', 1.5],
  ])('words the size refusal for %s', (_label, size) => {
    let caught: unknown;
    try {
      createUploadTar({ ...uploadEntry, size }, body());
    } catch (error) {
      caught = error;
    }

    expect((caught as VolumeBrowserError).reason).toBe('invalid-size');
    expect((caught as VolumeBrowserError).message).toBe('The file size is not valid');
  });

  test('pads the checksum field to six octal digits', async () => {
    const archive = await readAll(createUploadTar(uploadEntry, body('hello')));

    expect(archive.subarray(148, 154).toString('ascii')).toMatch(/^[0-7]{6}$/);
    expect(archive[154]).toBe(0);
    expect(archive[155]).toBe(0x20);
  });

  test('keeps a 100 byte name in the ustar field without a PAX header', async () => {
    const name = 'n'.repeat(100);

    const archive = await readAll(createUploadTar({ ...uploadEntry, name }, body('hello')));

    expect(String.fromCharCode(archive[156] as number)).toBe('0');
    expect(field(archive, 0, 100)).toBe(name);
  });

  test('leaves the link name empty for the longest allowed name', async () => {
    const name = 'n'.repeat(255);

    const archive = await readAll(createUploadTar({ ...uploadEntry, name }, body('hello')));

    const file = archive.subarray(BLOCK * 2, BLOCK * 3);
    expect(file.subarray(157, 257).every((byte) => byte === 0)).toBe(true);
    expect(field(file, 0, 100)).toBe('n'.repeat(100));
  });

  test('carries mode, gid and mtime that do not fit their fields in PAX records', async () => {
    const mode = 8 ** 7 + 1;
    const gid = 8 ** 7 + 2;
    const mtime = 8 ** 11 + 3;
    const stream = createUploadTar({ ...uploadEntry, mode, gid, mtime }, body('hello'));
    const archive = await readAll(stream);

    const paxSize = Number.parseInt(field(archive, 124, 136) as string, 8);
    const records = archive.subarray(BLOCK, BLOCK + paxSize).toString('utf8');
    expect(records).toContain(` mode=${mode}\n`);
    expect(records).toContain(` gid=${gid}\n`);
    expect(records).toContain(` mtime=${mtime}\n`);
  });

  test('words the body length mismatch', async () => {
    const error = await failure(readAll(createUploadTar(uploadEntry, body('hi'))));

    expect(error.status).toBe(400);
    expect(error.reason).toBe('length-mismatch');
    expect(error.message).toBe('The request body does not match its Content-Length');
  });

  test('fails at the chunk that passes the declared size, without passing it on', async () => {
    const stream = createUploadTar({ ...uploadEntry, size: 3 }, body('abc', 'defgh'));
    const yielded: Buffer[] = [];

    const error = await failure(
      (async () => {
        for await (const chunk of stream) {
          yielded.push(chunk as Buffer);
        }
      })(),
    );

    expect(error.reason).toBe('length-mismatch');
    expect(Buffer.concat(yielded).toString('latin1')).not.toContain('defgh');
  });

  test('is a byte stream, not an object stream', () => {
    const stream = createUploadTar(uploadEntry, body('hello'));

    expect(stream.readableObjectMode).toBe(false);
    stream.destroy();
  });
});

describe('tar byte limit', () => {
  test('words the 413', async () => {
    const limit = createByteLimit(4);
    const failing = failure(readAll(Readable.from([Buffer.from('12345')]).pipe(limit)));

    const error = await failing;

    expect(error.status).toBe(413);
    expect(error.message).toBe('The download is larger than the 4 byte limit');
  });
});
