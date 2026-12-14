import { Readable } from 'node:stream';
import { VolumeBrowserError } from './errors.js';
import { createByteLimit, extractSingleFile } from './tar.js';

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
