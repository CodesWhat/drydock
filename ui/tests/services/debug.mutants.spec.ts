import { downloadDebugDump } from '@/services/debug';

async function filenameFor(contentDisposition: string | null): Promise<string> {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    blob: vi.fn().mockResolvedValue(new Blob(['{}'])),
    headers: { get: vi.fn(() => contentDisposition) },
  });
  return (await downloadDebugDump()).filename;
}

const DEFAULT_NAME = 'drydock-debug-dump.json';

describe('debug service filename parsing mutant killers', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('filename* (RFC 5987)', () => {
    it('tolerates whitespace around the equals sign', async () => {
      expect(await filenameFor("attachment; filename* = UTF-8''a%20b.json")).toBe('a b.json');
    });

    it('ignores junk between filename* and =', async () => {
      expect(await filenameFor("attachment; filename*x=UTF-8''a.json")).toBe(DEFAULT_NAME);
    });

    it('ignores junk between = and the charset', async () => {
      expect(await filenameFor("attachment; filename*=xUTF-8''a.json")).toBe(DEFAULT_NAME);
    });

    it('does not treat an unsupported charset as a plain filename', async () => {
      expect(await filenameFor("attachment; filename*=iso-8859-1'en'a.txt")).toBe(DEFAULT_NAME);
    });

    it('strips only the outer quotes of the encoded name', async () => {
      expect(await filenameFor('attachment; filename*=UTF-8\'\'"a"b.json"')).toBe('a"b.json');
      expect(await filenameFor('attachment; filename*=UTF-8\'\'"a.json"')).toBe('a.json');
    });

    it('falls back to the raw value, stripping only outer quotes, when decoding fails', async () => {
      expect(await filenameFor('attachment; filename*=UTF-8\'\'"a"b%zz.json"')).toBe('a"b%zz.json');
      expect(await filenameFor('attachment; filename*=UTF-8\'\'"%zz.json"')).toBe('%zz.json');
    });
  });

  describe('quoted filename', () => {
    it('keeps a semicolon inside the quotes', async () => {
      expect(await filenameFor('attachment; filename="a;b.json"')).toBe('a;b.json');
    });

    it('accepts whitespace around the equals sign', async () => {
      expect(await filenameFor('attachment; filename  =  "a;b.json"')).toBe('a;b.json');
    });

    it('does not read filename*= as a quoted filename', async () => {
      expect(await filenameFor('attachment; filename*="a;b.json"')).toBe(DEFAULT_NAME);
    });

    it('does not accept text between = and the opening quote', async () => {
      expect(await filenameFor('attachment; filename=x"a;b"')).toBe('x"a');
    });
  });

  describe('plain filename', () => {
    it('trims trailing whitespace before the next parameter', async () => {
      expect(await filenameFor('attachment; filename=a.json ; size=1')).toBe('a.json');
    });

    it('strips an unterminated leading quote', async () => {
      expect(await filenameFor('attachment; filename="abc')).toBe('abc');
    });

    it('strips only the outer quotes', async () => {
      expect(await filenameFor('attachment; filename=x"a"b"')).toBe('x"a"b');
    });

    it('does not read filename*= as a plain filename', async () => {
      expect(await filenameFor('attachment; filename*=foo')).toBe(DEFAULT_NAME);
    });
  });
});
