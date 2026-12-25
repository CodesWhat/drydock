import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { createDockerLogFrameDemuxer } from './log-stream.js';

type Frame = ReturnType<ReturnType<typeof createDockerLogFrameDemuxer>['push']>[number];

function frameOf({ type, text }: { type: number; text: string }): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function split(buffer: Buffer, cuts: number[]): Buffer[] {
  const points = [0, ...cuts.map((cut) => cut % (buffer.length + 1)), buffer.length].sort(
    (a, b) => a - b,
  );
  return points.slice(1).map((end, i) => buffer.subarray(points[i], end));
}

function decode(chunks: Buffer[]): Frame[] {
  const demuxer = createDockerLogFrameDemuxer();
  return [...chunks.flatMap((chunk) => demuxer.push(chunk)), ...demuxer.flush()];
}

const joined = (frames: Frame[]) => frames.map((frame) => frame.payload).join('');

const cuts = fc.oneof(
  fc.array(fc.nat({ max: 2000 }), { maxLength: 12 }),
  // One byte at a time.
  fc.constant(Array.from({ length: 2000 }, (_unused, i) => i)),
);

const framed = fc.array(
  fc.record({
    type: fc.constantFrom(0, 1, 2, 3),
    text: fc.string({ unit: 'grapheme', maxLength: 40 }),
  }),
  { maxLength: 8 },
);

// Anything that does not open like a frame header, which is what a TTY writes.
const rawBytes = fc.oneof(
  fc
    .string({ unit: 'grapheme', maxLength: 200 })
    .filter((value) => value === '' || value.charCodeAt(0) > 3)
    .map((value) => Buffer.from(value)),
  fc
    .uint8Array({ minLength: 1, maxLength: 200 })
    .filter((bytes) => bytes[0] > 3)
    .map((bytes) => Buffer.from(bytes)),
);

describe('live Docker log decoding fuzz tests', () => {
  it('keeps the documented example', () => {
    expect(decode([frameOf({ type: 2, text: 'oops\n' })])).toEqual([
      { type: 'stderr', payload: 'oops\n' },
    ]);
  });

  fcTest.prop([framed, cuts])(
    'framed output decodes the same however it is chunked',
    (list, points) => {
      const expected = list
        .filter((entry) => entry.type === 1 || entry.type === 2)
        .map((entry) => ({ type: entry.type === 1 ? 'stdout' : 'stderr', payload: entry.text }));
      expect(decode(split(Buffer.concat(list.map(frameOf)), points))).toEqual(expected);
    },
  );

  fcTest.prop([rawBytes, cuts])(
    'unframed output comes through as stdout text however it is chunked',
    (bytes, points) => {
      const frames = decode(split(bytes, points));
      expect(joined(frames)).toBe(bytes.toString('utf8'));
      expect(frames.every((frame) => frame.type === 'stdout' && frame.payload !== '')).toBe(true);
    },
  );

  fcTest.prop([fc.uint8Array({ maxLength: 300 }), cuts])(
    'any bytes in any chunks decode without throwing or growing',
    (bytes, points) => {
      const frames = decode(split(Buffer.from(bytes), points));
      expect(joined(frames).length).toBeLessThanOrEqual(bytes.length);
    },
  );
});
