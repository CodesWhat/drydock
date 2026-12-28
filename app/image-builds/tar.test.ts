import { createTar } from './tar.js';

function readEntries(tar: Buffer) {
  const entries: { path: string; content: string; type: string }[] = [];
  let offset = 0;
  while (tar[offset] !== 0) {
    const header = tar.subarray(offset, offset + 512);
    const path = header.subarray(0, 100).toString('utf8').replace(/\0+$/, '');
    const size = Number.parseInt(header.subarray(124, 135).toString('ascii'), 8);
    const stored = Number.parseInt(header.subarray(148, 154).toString('ascii'), 8);
    const blanked = Buffer.from(header);
    blanked.fill(' ', 148, 156);
    expect(stored).toBe(blanked.reduce((total, byte) => total + byte, 0));
    expect(header.subarray(257, 262).toString('ascii')).toBe('ustar');
    entries.push({
      path,
      type: header.subarray(156, 157).toString('ascii'),
      content: tar.subarray(offset + 512, offset + 512 + size).toString('utf8'),
    });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return { entries, end: tar.length - offset };
}

describe('image build context tar', () => {
  test('writes each file as a regular ustar entry padded to 512 bytes', () => {
    const tar = createTar([
      { path: 'Dockerfile', content: 'FROM alpine\n' },
      { path: 'sub/dir/héllo.txt', content: 'é'.repeat(256) },
    ]);

    const { entries, end } = readEntries(tar);

    expect(entries).toEqual([
      { path: 'Dockerfile', type: '0', content: 'FROM alpine\n' },
      { path: 'sub/dir/héllo.txt', type: '0', content: 'é'.repeat(256) },
    ]);
    expect(end).toBe(1024);
    expect(tar.length % 512).toBe(0);
  });

  test('writes an empty file with no data blocks', () => {
    expect(createTar([{ path: 'empty', content: '' }])).toHaveLength(512 + 1024);
  });
});
