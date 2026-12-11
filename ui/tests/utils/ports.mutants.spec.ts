import { buildPortLink, parsePortEntry, parsePortLabelOverrides } from '@/utils/ports';

describe('ports mutation guards', () => {
  describe('parsePortEntry host mapping', () => {
    it('treats an entry without an arrow as unpublished even when it looks like a host port', () => {
      expect(parsePortEntry('8080/')).toEqual({
        raw: '8080/',
        containerPort: 8080,
        protocol: 'tcp',
        hostIp: undefined,
        hostPort: undefined,
        published: false,
      });
    });

    it('reads the host side when the arrow is at index one', () => {
      expect(parsePortEntry('8->80/tcp')).toEqual({
        raw: '8->80/tcp',
        containerPort: 80,
        protocol: 'tcp',
        hostIp: undefined,
        hostPort: 8,
        published: true,
      });
    });

    it('splits the host ip from the host port when the colon is at index one', () => {
      expect(parsePortEntry('a:80->80/tcp')).toEqual({
        raw: 'a:80->80/tcp',
        containerPort: 80,
        protocol: 'tcp',
        hostIp: 'a',
        hostPort: 80,
        published: true,
      });
    });
  });

  describe('buildPortLink', () => {
    it('returns undefined when the entry is flagged published but has no host port', () => {
      expect(
        buildPortLink(
          { raw: 'x', containerPort: 80, protocol: 'tcp', published: true, hostPort: undefined },
          'host.local',
        ),
      ).toBeUndefined();
    });

    it('returns undefined when the entry is unpublished even if a host port is present', () => {
      expect(
        buildPortLink(
          { raw: 'x', containerPort: 80, protocol: 'tcp', published: false, hostPort: 8080 },
          'host.local',
        ),
      ).toBeUndefined();
    });
  });

  describe('parsePortLabelOverrides', () => {
    it('skips an entry whose port part is only whitespace', () => {
      expect(parsePortLabelOverrides('  =web')).toEqual({});
    });
  });
});
