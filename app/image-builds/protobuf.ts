/**
 * Just enough protobuf wire format for the BuildKit status stream and the session
 * services Drydock answers. protobufjs is not a direct dependency of the app.
 */

export interface ProtoField {
  field: number;
  /** A varint or fixed-width value, or the bytes of a length-delimited one. */
  value: bigint | Buffer;
}

const MAX_VARINT_BYTES = 10;

function readVarint(buffer: Buffer, offset: number): [bigint, number] {
  let value = 0n;
  for (let index = 0; index < MAX_VARINT_BYTES; index += 1) {
    const position = offset + index;
    if (position >= buffer.length) {
      break;
    }
    const byte = buffer[position];
    value |= BigInt(byte & 0x7f) << BigInt(index * 7);
    if ((byte & 0x80) === 0) {
      return [value, position + 1];
    }
  }
  throw new Error('Malformed protobuf message: truncated varint');
}

export function decodeFields(buffer: Buffer): ProtoField[] {
  const fields: ProtoField[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    const [key, afterKey] = readVarint(buffer, offset);
    const field = Number(key >> 3n);
    const wireType = Number(key & 7n);
    offset = afterKey;
    if (wireType === 0) {
      const [value, next] = readVarint(buffer, offset);
      fields.push({ field, value });
      offset = next;
      continue;
    }
    let length: number;
    if (wireType === 2) {
      const [declared, start] = readVarint(buffer, offset);
      length = Number(declared);
      offset = start;
    } else if (wireType === 1) {
      length = 8;
    } else if (wireType === 5) {
      length = 4;
    } else {
      throw new Error(`Malformed protobuf message: unsupported wire type ${wireType}`);
    }
    if (offset + length > buffer.length) {
      throw new Error('Malformed protobuf message: truncated field');
    }
    fields.push({ field, value: buffer.subarray(offset, offset + length) });
    offset += length;
  }
  return fields;
}

export function getBytes(fields: ProtoField[], field: number): Buffer | undefined {
  const found = fields.find((entry) => entry.field === field && Buffer.isBuffer(entry.value));
  return found?.value as Buffer | undefined;
}

export function getAllBytes(fields: ProtoField[], field: number): Buffer[] {
  return fields
    .filter((entry) => entry.field === field && Buffer.isBuffer(entry.value))
    .map((entry) => entry.value as Buffer);
}

export function getString(fields: ProtoField[], field: number): string {
  return getBytes(fields, field)?.toString('utf8') ?? '';
}

export function getNumber(fields: ProtoField[], field: number): number {
  const found = fields.find((entry) => entry.field === field && typeof entry.value === 'bigint');
  return found ? Number(found.value) : 0;
}

export function encodeVarint(value: number | bigint): Buffer {
  let rest = BigInt(value);
  const bytes: number[] = [];
  do {
    const byte = Number(rest & 0x7fn);
    rest >>= 7n;
    bytes.push(rest > 0n ? byte | 0x80 : byte);
  } while (rest > 0n);
  return Buffer.from(bytes);
}

export function encodeVarintField(field: number, value: number | bigint): Buffer {
  return Buffer.concat([encodeVarint(field << 3), encodeVarint(value)]);
}

export function encodeBytesField(field: number, value: Buffer | string): Buffer {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(bytes.length), bytes]);
}
