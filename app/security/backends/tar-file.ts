import fs from 'node:fs';
import { Readable } from 'node:stream';

const BLOCK_SIZE = 512;
const MAX_NAME_BYTES = 100;
const MAX_OCTAL_SIZE = 8 ** 11 - 1;

function writeOctal(header: Buffer, value: number, offset: number, length: number): void {
  header.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, 'ascii');
}

function buildHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(BLOCK_SIZE);
  header.write(name, 0, 'utf8');
  writeOctal(header, 0o644, 100, 8);
  writeOctal(header, 0, 108, 8);
  writeOctal(header, 0, 116, 8);
  if (size <= MAX_OCTAL_SIZE) {
    writeOctal(header, size, 124, 12);
  } else {
    // GNU base-256 size: high bit set on the first byte, big-endian value after it.
    header[124] = 0x80;
    header.writeBigUInt64BE(BigInt(size), 128);
  }
  writeOctal(header, 0, 136, 12);
  header.fill(0x20, 148, 156);
  header.write('0', 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

/**
 * Wraps one file on disk in a ustar archive as a stream, without reading it into memory.
 * Docker's archive upload takes a tar, and a tar entry needs its size up front, so the file
 * has to exist on disk first. `size` must be the file's exact byte length.
 */
export function createSingleFileTar(filePath: string, name: string, size: number): Readable {
  if (Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) {
    throw new Error(`Archive entry name must be at most ${MAX_NAME_BYTES} bytes`);
  }
  return Readable.from(
    (async function* () {
      yield buildHeader(name, size);
      for await (const chunk of fs.createReadStream(filePath)) {
        yield chunk as Buffer;
      }
      const padding = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE;
      // Two zero blocks end the archive.
      yield Buffer.alloc(padding + BLOCK_SIZE * 2);
    })(),
  );
}
