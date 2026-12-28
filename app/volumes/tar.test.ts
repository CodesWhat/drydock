import { Readable } from 'node:stream';
import { VolumeBrowserError } from './errors.js';
import {
  assertUploadFilename,
  createByteLimit,
  createUploadTar,
  extractSingleFile,
} from './tar.js';

const BLOCK = 512;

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

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (`${length}${body}`.length !== length) {
    length = `${length}${body}`.length;
  }
  return `${length}${body}`;
}

const END = Buffer.alloc(BLOCK * 2);

function chunked(archive: Buffer, chunkSize: number): Readable {
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < archive.length; offset += chunkSize) {
    chunks.push(archive.subarray(offset, offset + chunkSize));
  }
  return Readable.from(chunks, { objectMode: false });
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function reason(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VolumeBrowserError);
    return (error as VolumeBrowserError).reason;
  }
  throw new Error('expected a rejection');
}

describe('extractSingleFile', () => {
  test('returns the size and the bytes of a regular file split across odd chunks', async () => {
    const content = Buffer.from('hello volume\n'.repeat(120));
    const archive = Buffer.concat([entry('data.txt', content), END]);

    const result = await extractSingleFile(chunked(archive, 97));

    expect(result.size).toBe(content.length);
    expect(await readAll(result.body)).toStrictEqual(content);
  });

  test('accepts a NUL typeflag and a contiguous file', async () => {
    for (const typeflag of ['\0', '7']) {
      const result = await extractSingleFile(
        chunked(Buffer.concat([entry('f', 'abc', typeflag), END]), 4096),
      );
      expect(result.size).toBe(3);
      expect(await readAll(result.body)).toStrictEqual(Buffer.from('abc'));
    }
  });

  test('handles an empty file', async () => {
    const result = await extractSingleFile(chunked(Buffer.concat([entry('empty', ''), END]), 700));
    expect(result.size).toBe(0);
    expect(await readAll(result.body)).toHaveLength(0);
  });

  test('skips PAX, global PAX and GNU long-name headers ahead of the file', async () => {
    const archive = Buffer.concat([
      entry('pax_global_header', paxRecord('comment', 'x'), 'g'),
      entry('PaxHeaders/long', paxRecord('path', `${'d/'.repeat(80)}file`), 'x'),
      entry('././@LongLink', 'long-name', 'L'),
      entry('././@LongLink', 'long-link', 'K'),
      entry('file', 'payload'),
      END,
    ]);

    const result = await extractSingleFile(chunked(archive, 300));

    expect(result.size).toBe(7);
    expect(await readAll(result.body)).toStrictEqual(Buffer.from('payload'));
  });

  test('takes the size from a PAX size record over the header field', async () => {
    const archive = Buffer.concat([
      entry('PaxHeaders/f', `${paxRecord('mtime', '1.5')}${paxRecord('size', '4')}`, 'x'),
      Buffer.concat([header('f', 0, '0'), Buffer.from('wxyz'), Buffer.alloc(BLOCK - 4)]),
      END,
    ]);

    const result = await extractSingleFile(chunked(archive, 4096));

    expect(result.size).toBe(4);
    expect(await readAll(result.body)).toStrictEqual(Buffer.from('wxyz'));
  });

  test('ignores malformed and unusable PAX records and falls back to the header size', async () => {
    const archive = Buffer.concat([
      entry('PaxHeaders/a', 'nospacehere', 'x'),
      entry('PaxHeaders/b', 'zz size=9\n', 'x'),
      entry('PaxHeaders/c', paxRecord('size', 'not-a-number'), 'x'),
      entry('f', 'abc'),
      END,
    ]);

    const result = await extractSingleFile(chunked(archive, 4096));

    expect(result.size).toBe(3);
    expect(await readAll(result.body)).toStrictEqual(Buffer.from('abc'));
  });

  test('stops at a PAX record whose declared length does not cover its own prefix', async () => {
    const archive = Buffer.concat([
      entry('PaxHeaders/a', '1 size=9\n', 'x'),
      entry('f', 'abc'),
      END,
    ]);

    const result = await extractSingleFile(chunked(archive, 4096));

    expect(result.size).toBe(3);
  });

  test('reads a base-256 size field', async () => {
    const block = header('big', 0, '0');
    block.fill(0, 124, 136);
    block[124] = 0x80;
    block.writeUInt32BE(5, 132);
    const archive = Buffer.concat([block, Buffer.from('12345'), Buffer.alloc(BLOCK - 5), END]);

    const result = await extractSingleFile(chunked(archive, 4096));

    expect(result.size).toBe(5);
    expect(await readAll(result.body)).toStrictEqual(Buffer.from('12345'));
  });

  test('rejects a base-256 size beyond the safe integer range', async () => {
    const block = header('huge', 0, '0');
    block.fill(0xff, 124, 136);
    block[124] = 0x80;

    expect(await reason(extractSingleFile(chunked(block, 4096)))).toBe('archive-invalid');
  });

  test('rejects an octal size field that is not octal', async () => {
    const block = header('bad', 0, '0');
    block.write('zzzz', 124, 'latin1');

    expect(await reason(extractSingleFile(chunked(block, 4096)))).toBe('archive-invalid');
  });

  test.each([
    ['a directory', '5'],
    ['a symlink', '2'],
    ['a hard link', '1'],
    ['a fifo', '6'],
  ])('refuses %s', async (_label, typeflag) => {
    const archive = Buffer.concat([entry('thing', '', typeflag), END]);

    expect(await reason(extractSingleFile(chunked(archive, 4096)))).toBe('not-a-file');
  });

  test('rejects an archive with no entry', async () => {
    expect(await reason(extractSingleFile(chunked(END, 4096)))).toBe('archive-empty');
    expect(await reason(extractSingleFile(Readable.from([], { objectMode: false })))).toBe(
      'archive-empty',
    );
  });

  test('rejects a header cut short', async () => {
    expect(await reason(extractSingleFile(chunked(Buffer.alloc(100, 1), 4096)))).toBe(
      'archive-empty',
    );
  });

  test('rejects an extension header larger than the cap', async () => {
    const archive = Buffer.concat([header('PaxHeaders/x', 2 * 1024 * 1024, 'x')]);

    expect(await reason(extractSingleFile(chunked(archive, 4096)))).toBe('archive-invalid');
  });

  test('rejects an extension header whose data is cut short', async () => {
    const archive = Buffer.concat([header('PaxHeaders/x', 100, 'x'), Buffer.alloc(50)]);

    expect(await reason(extractSingleFile(chunked(archive, 4096)))).toBe('archive-truncated');
  });

  test('fails the body stream when the archive ends before the file does', async () => {
    const archive = Buffer.concat([header('f', 2000, '0'), Buffer.alloc(300, 7)]);

    const result = await extractSingleFile(chunked(archive, 128));

    await expect(readAll(result.body)).rejects.toMatchObject({ reason: 'archive-truncated' });
  });

  test('fails the body stream when the source errors while the file is being read', async () => {
    const head = Buffer.concat([header('f', 2000, '0'), Buffer.alloc(100, 1)]);
    let sent = false;
    const source = new Readable({
      read() {
        if (!sent) {
          sent = true;
          this.push(head);
          return;
        }
        setImmediate(() => this.destroy(new Error('socket reset')));
      },
    });

    const result = await extractSingleFile(source);

    await expect(readAll(result.body)).rejects.toThrow('socket reset');
  });

  test('destroys the source once the file has been read', async () => {
    const source = chunked(Buffer.concat([entry('f', 'abc'), END]), 4096);

    const result = await extractSingleFile(source);
    await readAll(result.body);

    expect(source.destroyed).toBe(true);
  });

  test('destroys the source when the consumer gives up early', async () => {
    const source = chunked(Buffer.concat([entry('f', 'a'.repeat(5000)), END]), 512);

    const result = await extractSingleFile(source);
    result.body.destroy();
    await new Promise((resolve) => setImmediate(resolve));

    expect(source.destroyed).toBe(true);
  });

  test('propagates a source stream error', async () => {
    const source = new Readable({
      read() {
        this.destroy(new Error('socket reset'));
      },
    });

    await expect(extractSingleFile(source)).rejects.toThrow('socket reset');
  });
});

function field(block: Buffer, start: number, end: number): string {
  return (block.toString('latin1', start, end).split('\0')[0] as string).trim();
}

function checksumOk(block: Buffer): boolean {
  const copy = Buffer.from(block);
  copy.fill(0x20, 148, 156);
  const sum = copy.reduce((total, byte) => total + byte, 0);
  return Number.parseInt(field(block, 148, 154), 8) === sum;
}

function bodyOf(parts: Buffer[]): Readable {
  return Readable.from(parts, { objectMode: false });
}

const uploadEntry = { name: 'notes.txt', size: 5, uid: 1000, gid: 1001, mode: 0o644, mtime: 1700 };

describe('assertUploadFilename', () => {
  test('accepts plain names, including a 255 byte one', () => {
    expect(() => assertUploadFilename('notes.txt')).not.toThrow();
    expect(() => assertUploadFilename('.env')).not.toThrow();
    expect(() => assertUploadFilename('é'.repeat(127))).not.toThrow();
    expect(() => assertUploadFilename('a'.repeat(255))).not.toThrow();
  });

  test.each([
    ['empty', ''],
    ['a dot', '.'],
    ['dot dot', '..'],
    ['a slash', 'a/b'],
    ['a NUL', 'a\0b'],
    ['more than 255 bytes', 'a'.repeat(256)],
    ['more than 255 bytes of multibyte text', 'é'.repeat(128)],
  ])('refuses %s', (_label, name) => {
    try {
      assertUploadFilename(name);
    } catch (error) {
      expect(error).toBeInstanceOf(VolumeBrowserError);
      expect(error).toMatchObject({ status: 400, reason: 'invalid-filename' });
      return;
    }
    throw new Error('expected a rejection');
  });
});

describe('createUploadTar', () => {
  test('writes one ustar entry with the name, size, owner and mode, a valid checksum and the end blocks', async () => {
    const archive = await readAll(
      createUploadTar(uploadEntry, bodyOf([Buffer.from('hel'), Buffer.from('lo')])),
    );

    expect(archive.length).toBe(BLOCK * 4);
    const head = archive.subarray(0, BLOCK);
    expect(field(head, 0, 100)).toBe('notes.txt');
    expect(field(head, 100, 108)).toBe('0000644');
    expect(Number.parseInt(field(head, 108, 116), 8)).toBe(1000);
    expect(Number.parseInt(field(head, 116, 124), 8)).toBe(1001);
    expect(Number.parseInt(field(head, 124, 136), 8)).toBe(5);
    expect(Number.parseInt(field(head, 136, 148), 8)).toBe(1700);
    expect(String.fromCharCode(head[156] as number)).toBe('0');
    expect(field(head, 257, 263)).toBe('ustar');
    expect(field(head, 263, 265)).toBe('00');
    expect(checksumOk(head)).toBe(true);
    expect(archive.subarray(BLOCK, BLOCK + 5).toString()).toBe('hello');
    expect(archive.subarray(BLOCK + 5).every((byte) => byte === 0)).toBe(true);
  });

  test('round-trips through the single-file reader', async () => {
    const content = Buffer.from('x'.repeat(1300));
    const archive = createUploadTar({ ...uploadEntry, size: content.length }, bodyOf([content]));

    const result = await extractSingleFile(archive);

    expect(result.size).toBe(1300);
    expect(await readAll(result.body)).toStrictEqual(content);
  });

  test('stamps the current time when no mtime is given', async () => {
    const before = Math.floor(Date.now() / 1000);
    const { mtime: _mtime, ...entryWithoutTime } = uploadEntry;

    const archive = await readAll(
      createUploadTar(entryWithoutTime, bodyOf([Buffer.from('hello')])),
    );

    expect(Number.parseInt(field(archive, 136, 148), 8)).toBeGreaterThanOrEqual(before);
  });

  test('writes an empty file as a header and the end blocks', async () => {
    const archive = await readAll(createUploadTar({ ...uploadEntry, size: 0 }, bodyOf([])));

    expect(archive.length).toBe(BLOCK * 3);
    expect(Number.parseInt(field(archive, 124, 136), 8)).toBe(0);
  });

  test('puts a name longer than 100 bytes in a PAX header and keeps the checksums valid', async () => {
    const name = `${'long-name-'.repeat(15)}é.txt`;
    expect(Buffer.byteLength(name)).toBeGreaterThan(100);

    const archive = await readAll(
      createUploadTar({ ...uploadEntry, name }, bodyOf([Buffer.from('hello')])),
    );

    const pax = archive.subarray(0, BLOCK);
    expect(String.fromCharCode(pax[156] as number)).toBe('x');
    expect(field(pax, 0, 100)).toBe('PaxHeaders.0');
    expect(checksumOk(pax)).toBe(true);
    const paxSize = Number.parseInt(field(pax, 124, 136), 8);
    const records = archive.subarray(BLOCK, BLOCK + paxSize).toString('utf8');
    expect(records.endsWith(` path=${name}\n`)).toBe(true);
    // The length prefix counts its own digits.
    expect(Buffer.byteLength(records)).toBe(Number.parseInt(records, 10));

    const file = archive.subarray(BLOCK * 2, BLOCK * 3);
    expect(String.fromCharCode(file[156] as number)).toBe('0');
    expect(field(file, 0, 100)).toBe(Buffer.from(name).subarray(0, 100).toString('latin1'));
    expect(checksumOk(file)).toBe(true);
    expect(archive.subarray(BLOCK * 3, BLOCK * 3 + 5).toString()).toBe('hello');
  });

  test('keeps a PAX name that is exactly 101 bytes readable by the single-file reader', async () => {
    const name = 'n'.repeat(101);

    const result = await extractSingleFile(
      createUploadTar({ ...uploadEntry, name }, bodyOf([Buffer.from('hello')])),
    );

    expect(await readAll(result.body)).toStrictEqual(Buffer.from('hello'));
  });

  test('carries numbers that do not fit an octal field in PAX records', async () => {
    const size = 8 ** 11;
    const uid = 8 ** 7 + 5;
    // Only the headers are read; the body never produces the 8 GiB it declares.
    async function* body() {
      yield Buffer.alloc(1);
      await new Promise(() => undefined);
    }
    const stream = createUploadTar({ ...uploadEntry, size, uid }, body());
    const first = (await stream[Symbol.asyncIterator]().next()).value as Buffer;
    stream.destroy();

    const pax = first.subarray(0, BLOCK);
    expect(String.fromCharCode(pax[156] as number)).toBe('x');
    const paxSize = Number.parseInt(field(pax, 124, 136), 8);
    const records = first.subarray(BLOCK, BLOCK + paxSize).toString('utf8');
    expect(records).toContain(` uid=${uid}\n`);
    expect(records).toContain(` size=${size}\n`);
    expect(records).not.toContain('gid=');
    const file = first.subarray(BLOCK * 2, BLOCK * 3);
    expect(field(file, 124, 136)).toBe('00000000000');
    expect(field(file, 108, 116)).toBe('0000000');
    expect(checksumOk(file)).toBe(true);
  });

  test('refuses a bad name or size before reading the body', () => {
    const body = bodyOf([]);

    expect(() => createUploadTar({ ...uploadEntry, name: '../x' }, body)).toThrow(
      VolumeBrowserError,
    );
    expect(() => createUploadTar({ ...uploadEntry, size: -1 }, body)).toThrow(VolumeBrowserError);
    expect(() => createUploadTar({ ...uploadEntry, size: 1.5 }, body)).toThrow(VolumeBrowserError);
  });

  test('fails the stream when the body is longer than its size', async () => {
    const archive = createUploadTar(uploadEntry, bodyOf([Buffer.from('hello world')]));

    await expect(readAll(archive)).rejects.toMatchObject({
      status: 400,
      reason: 'length-mismatch',
    });
  });

  test('fails the stream when the body is shorter than its size', async () => {
    const archive = createUploadTar(uploadEntry, bodyOf([Buffer.from('hi')]));

    await expect(readAll(archive)).rejects.toMatchObject({
      status: 400,
      reason: 'length-mismatch',
    });
  });

  test('fails the stream when the body fails', async () => {
    const broken = new Readable({
      read() {
        this.destroy(new Error('client went away'));
      },
    });

    await expect(readAll(createUploadTar(uploadEntry, broken))).rejects.toThrow('client went away');
  });
});

describe('createByteLimit', () => {
  test('passes bytes through up to the limit', async () => {
    const limited = Readable.from([Buffer.from('abcd'), Buffer.from('efgh')]).pipe(
      createByteLimit(8),
    );

    expect((await readAll(limited)).toString()).toBe('abcdefgh');
  });

  test('fails with a 413 once the limit is passed', async () => {
    const source = Readable.from([Buffer.from('abcd'), Buffer.from('efgh')]);
    const limited = source.pipe(createByteLimit(7));

    await expect(readAll(limited)).rejects.toMatchObject({ status: 413, reason: 'too-large' });
  });
});
