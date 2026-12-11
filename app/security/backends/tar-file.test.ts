import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createSingleFileTar } from './tar-file.js';

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('createSingleFileTar', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-tar-test-'));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test('wraps a file in a one-entry ustar archive padded to block size', async () => {
    const source = path.join(directory, 'source.bin');
    const content = Buffer.from('x'.repeat(700));
    fs.writeFileSync(source, content);

    const archive = await collect(createSingleFileTar(source, 'local-image.tar', content.length));

    // header block + two data blocks (700 bytes padded) + two zero blocks.
    expect(archive.length).toBe(512 + 1024 + 1024);
    expect(archive.subarray(0, 15).toString('utf8')).toBe('local-image.tar');
    expect(archive.subarray(124, 135).toString('ascii')).toBe('00000001274');
    expect(archive.subarray(257, 262).toString('ascii')).toBe('ustar');
    expect(archive.subarray(512, 512 + 700).equals(content)).toBe(true);
    expect(archive.subarray(512 + 700, 512 + 1024).every((byte) => byte === 0)).toBe(true);
    expect(archive.subarray(512 + 1024).every((byte) => byte === 0)).toBe(true);
  });

  test('writes a header checksum that matches its own bytes', async () => {
    const source = path.join(directory, 'source.bin');
    fs.writeFileSync(source, 'abc');

    const archive = await collect(createSingleFileTar(source, 'a.tar', 3));
    const header = Buffer.from(archive.subarray(0, 512));
    const recorded = Number.parseInt(header.subarray(148, 154).toString('ascii'), 8);
    header.fill(0x20, 148, 156);
    const computed = header.reduce((sum, byte) => sum + byte, 0);

    expect(recorded).toBe(computed);
  });

  test('pads nothing extra when the size is a whole number of blocks', async () => {
    const source = path.join(directory, 'source.bin');
    fs.writeFileSync(source, Buffer.alloc(512, 1));

    const archive = await collect(createSingleFileTar(source, 'a.tar', 512));

    expect(archive.length).toBe(512 + 512 + 1024);
  });

  test('uses base-256 size encoding past the 8 GiB octal limit', async () => {
    const source = path.join(directory, 'source.bin');
    fs.writeFileSync(source, '');
    const size = 8 * 1024 ** 3;

    const stream = createSingleFileTar(source, 'big.tar', size);
    const iterator = stream[Symbol.asyncIterator]();
    const first = Buffer.from((await iterator.next()).value as Buffer);
    stream.destroy();

    expect(first[124]).toBe(0x80);
    expect(first.readBigUInt64BE(128)).toBe(BigInt(size));
  });

  test('rejects a name that does not fit the header', () => {
    expect(() => createSingleFileTar('/unused', 'n'.repeat(101), 1)).toThrow(/at most 100/);
  });

  async function readHeader(name: string, size: number): Promise<Buffer> {
    const stream = createSingleFileTar('/unused-drydock-test-source', name, size);
    const first = Buffer.from((await stream[Symbol.asyncIterator]().next()).value as Buffer);
    stream.destroy();
    return first;
  }

  test('keeps the octal size encoding up to its largest value and switches one past it', async () => {
    const largestOctal = 8 ** 11 - 1;

    const octal = await readHeader('a.tar', largestOctal);
    const binary = await readHeader('a.tar', largestOctal + 1);

    expect(octal.subarray(124, 136).toString('ascii')).toBe('77777777777\0');
    expect(binary[124]).toBe(0x80);
    expect(binary.readBigUInt64BE(128)).toBe(BigInt(largestOctal + 1));
  });

  test('marks the entry as a regular ustar file with its version and a padded checksum', async () => {
    const header = await readHeader('a.tar', 3);

    expect(header.subarray(156, 157).toString('ascii')).toBe('0');
    expect(header.subarray(257, 263).toString('ascii')).toBe('ustar\0');
    expect(header.subarray(263, 265).toString('ascii')).toBe('00');
    const unsigned = Buffer.from(header);
    unsigned.fill(0x20, 148, 156);
    const expected = unsigned.reduce((sum, byte) => sum + byte, 0);
    expect(header.subarray(148, 156).toString('ascii')).toBe(
      `${expected.toString(8).padStart(6, '0')}\0 `,
    );
    expect(header.subarray(100, 108).toString('ascii')).toBe('0000644\0');
    expect(header.subarray(108, 116).toString('ascii')).toBe('0000000\0');
    expect(header.subarray(116, 124).toString('ascii')).toBe('0000000\0');
    expect(header.subarray(136, 148).toString('ascii')).toBe('00000000000\0');
  });

  test('accepts a name of exactly 100 bytes and counts bytes rather than characters', () => {
    expect(() => createSingleFileTar('/unused', 'n'.repeat(100), 1)).not.toThrow();
    expect(() => createSingleFileTar('/unused', 'é'.repeat(50), 1)).not.toThrow();
    expect(() => createSingleFileTar('/unused', 'é'.repeat(51), 1)).toThrow(/at most 100/);
  });

  test('fails the stream when the source file is missing', async () => {
    const stream = createSingleFileTar(path.join(directory, 'missing.bin'), 'a.tar', 3);

    await expect(collect(stream)).rejects.toThrow(/ENOENT/);
  });
});
