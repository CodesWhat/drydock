import {
  decodeFields,
  encodeBytesField,
  encodeVarint,
  encodeVarintField,
  getAllBytes,
  getBytes,
  getNumber,
  getString,
} from './protobuf.js';

describe('image build protobuf', () => {
  test('round trips varint and length-delimited fields', () => {
    const message = Buffer.concat([
      encodeBytesField(1, 'alpine'),
      encodeVarintField(2, 300),
      encodeBytesField(3, Buffer.from([1, 2])),
      encodeBytesField(3, Buffer.from([3])),
    ]);

    const fields = decodeFields(message);

    expect(getString(fields, 1)).toBe('alpine');
    expect(getNumber(fields, 2)).toBe(300);
    expect(getBytes(fields, 3)).toEqual(Buffer.from([1, 2]));
    expect(getAllBytes(fields, 3)).toEqual([Buffer.from([1, 2]), Buffer.from([3])]);
  });

  test('answers empty values for missing fields and mismatched types', () => {
    const fields = decodeFields(encodeVarintField(1, 5));

    expect(getString(fields, 1)).toBe('');
    expect(getBytes(fields, 9)).toBeUndefined();
    expect(getNumber(fields, 9)).toBe(0);
    expect(getAllBytes(fields, 1)).toEqual([]);
  });

  test('skips fixed-width fields', () => {
    const fixed64 = Buffer.concat([encodeVarint((1 << 3) | 1), Buffer.alloc(8, 1)]);
    const fixed32 = Buffer.concat([encodeVarint((2 << 3) | 5), Buffer.alloc(4, 2)]);

    const fields = decodeFields(Buffer.concat([fixed64, fixed32, encodeBytesField(3, 'x')]));

    expect(fields.map((entry) => entry.field)).toEqual([1, 2, 3]);
    expect(getString(fields, 3)).toBe('x');
  });

  test.each([
    ['a truncated varint', Buffer.from([0x80])],
    ['a varint that never ends', Buffer.alloc(11, 0xff)],
    ['a truncated field', Buffer.from([0x0a, 0x05, 0x61])],
    ['a group wire type', Buffer.from([0x0b])],
  ])('refuses %s', (_name, message) => {
    expect(() => decodeFields(message)).toThrow('Malformed protobuf message');
  });
});
