import { EventEmitter } from 'node:events';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));

import { demuxDockerStream, getBoundedLocalDockerLogs } from './logs.js';

function header(type: number, size: number): Buffer {
  const head = Buffer.alloc(8);
  head[0] = type;
  head.writeUInt32BE(size, 4);
  return head;
}

function frameOf({ type, payload }: { type: number; payload: Buffer }): Buffer {
  return Buffer.concat([header(type, payload.length), payload]);
}

const payload = fc.oneof(
  fc.string({ unit: 'grapheme', maxLength: 60 }).map((value) => Buffer.from(value)),
  fc.uint8Array({ maxLength: 60 }).map((bytes) => Buffer.from(bytes)),
  // Long enough that the length needs more than its low byte.
  fc.integer({ min: 250, max: 2000 }).map((size) => Buffer.alloc(size, 'x')),
);

const frame = fc.record({ type: fc.constantFrom(0, 1, 2), payload });
const frames = fc.array(frame, { maxLength: 8 });

// What a TTY container writes: anything that does not open like a frame header.
const rawText = fc
  .string({ unit: 'grapheme', maxLength: 200 })
  .filter((value) => value === '' || value.charCodeAt(0) > 3);

const textOf = (list: { payload: Buffer }[]) =>
  list.map((entry) => entry.payload.toString('utf-8')).join('');

describe('Docker log stream decoding fuzz tests', () => {
  it('keeps the documented example', () => {
    expect(demuxDockerStream(frameOf({ type: 1, payload: Buffer.from('line a\n') }))).toBe(
      'line a\n',
    );
  });

  fcTest.prop([frames])('encoded frames round-trip, as a Buffer or a Uint8Array', (list) => {
    const buffer = Buffer.concat(list.map(frameOf));
    expect(demuxDockerStream(buffer)).toBe(textOf(list));
    expect(demuxDockerStream(new Uint8Array(buffer))).toBe(textOf(list));
  });

  fcTest.prop([rawText])('unframed text comes back whole', (text) => {
    expect(demuxDockerStream(Buffer.from(text))).toBe(text);
    expect(demuxDockerStream(new Uint8Array(Buffer.from(text)))).toBe(text);
  });

  fcTest.prop([frames, fc.nat()])(
    'a truncated stream gives exactly the frames that arrived whole',
    (list, cut) => {
      const encoded = list.map(frameOf);
      const buffer = Buffer.concat(encoded);
      const length = cut % (buffer.length + 1);
      let used = 0;
      const whole = list.filter((_entry, i) => {
        used += encoded[i].length;
        return used <= length;
      });
      expect(demuxDockerStream(buffer.subarray(0, length))).toBe(textOf(whole));
    },
  );

  fcTest.prop([
    frames,
    fc.uint8Array({ maxLength: 40 }),
    fc.oneof(fc.integer({ min: 1, max: 0xffff }), fc.constant(0xffffffff)),
  ])(
    'a length past the end of the buffer ends decoding at the last whole frame',
    (list, rest, excess) => {
      const claimed = Math.min(0xffffffff, rest.length + excess);
      const buffer = Buffer.concat([...list.map(frameOf), header(1, claimed), Buffer.from(rest)]);
      expect(demuxDockerStream(buffer)).toBe(textOf(list));
    },
  );

  fcTest.prop([
    fc.oneof(
      fc.uint8Array({ maxLength: 2000 }),
      // Zero-length and tiny frames, the shapes that could stall the offset.
      fc
        .array(fc.constantFrom(0, 0, 0, 1, 7, 8, 0xff), { maxLength: 400 })
        .map((bytes) => Uint8Array.from(bytes)),
    ),
  ])('any bytes decode to a string no longer than the input', (bytes) => {
    const text = demuxDockerStream(bytes);
    expect(typeof text).toBe('string');
    expect(text.length).toBeLessThanOrEqual(bytes.length);
  });

  fcTest.prop([frames, fc.array(fc.nat({ max: 700 }), { maxLength: 12 })])(
    'the decoded text does not depend on how the daemon split the stream into chunks',
    async (list, cuts) => {
      const buffer = Buffer.concat(list.map(frameOf));
      const points = [0, ...cuts.map((cut) => Math.min(cut, buffer.length)), buffer.length].sort(
        (a, b) => a - b,
      );
      const stream = new EventEmitter();
      const collected = await getBoundedLocalDockerLogs(
        {
          logs: vi.fn(),
          modem: {
            dial: (_options, callback) => {
              callback(null, stream);
              for (let i = 1; i < points.length; i += 1) {
                stream.emit('data', buffer.subarray(points[i - 1], points[i]));
              }
              stream.emit('end');
            },
          },
        },
        'fuzz',
        { stdout: true, stderr: true, tail: 100, since: 0, timestamps: false, follow: false },
      );
      expect(demuxDockerStream(collected)).toBe(textOf(list));
    },
  );
});
