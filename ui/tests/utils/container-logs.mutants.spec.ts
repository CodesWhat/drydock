import {
  extractJsonLogLevel,
  parseAnsiSegments,
  parseJsonLogLine,
  parseLogTimestampToUnixSeconds,
} from '@/utils/container-logs';

const ESC = String.fromCharCode(27);

describe('container-logs mutant killers', () => {
  describe('parseAnsiSegments', () => {
    it('treats an empty escape sequence as a full reset', () => {
      expect(parseAnsiSegments(`${ESC}[31;1mA${ESC}[mB`)).toEqual([
        { text: 'A', color: 'red', bold: true, dim: false },
        { text: 'B', color: null, bold: false, dim: false },
      ]);
    });

    it('applies every code of a multi-code sequence', () => {
      expect(parseAnsiSegments(`${ESC}[1;32mok`)).toEqual([
        { text: 'ok', color: 'green', bold: true, dim: false },
      ]);
    });
  });

  describe('parseAnsiSegments empty text', () => {
    it('emits no segment for back-to-back escape sequences or empty input', () => {
      expect(parseAnsiSegments('')).toEqual([]);
      expect(parseAnsiSegments(`${ESC}[1m${ESC}[31m`)).toEqual([]);
      expect(parseAnsiSegments(`A${ESC}[1m${ESC}[31mB`)).toEqual([
        { text: 'A', color: null, bold: false, dim: false },
        { text: 'B', color: 'red', bold: true, dim: false },
      ]);
    });

    it('emits no trailing segment after a final escape sequence', () => {
      expect(parseAnsiSegments(`A${ESC}[0m`)).toEqual([
        { text: 'A', color: null, bold: false, dim: false },
      ]);
    });
  });

  describe('extractJsonLogLevel', () => {
    it('returns null for non-object input without throwing', () => {
      expect(extractJsonLogLevel(null)).toBeNull();
      expect(extractJsonLogLevel(undefined)).toBeNull();
      expect(extractJsonLogLevel('info')).toBeNull();
      expect(extractJsonLogLevel(30)).toBeNull();
    });

    it('trims and lowercases string levels', () => {
      expect(extractJsonLogLevel({ level: '  WARN ' })).toBe('warn');
    });

    it('rejects a non-finite numeric level', () => {
      expect(extractJsonLogLevel({ level: Number.NaN })).toBeNull();
      expect(extractJsonLogLevel({ level: Number.NaN, severity: 'ERROR' })).toBe('error');
    });

    it('keeps looking at later keys when an earlier key normalizes to null', () => {
      expect(extractJsonLogLevel({ level: '   ', severity: 'Error' })).toBe('error');
      expect(extractJsonLogLevel({ level: {}, lvl: 40 })).toBe('warn');
    });

    it('stringifies unknown numeric levels', () => {
      expect(extractJsonLogLevel({ level: 35 })).toBe('35');
    });
  });

  describe('parseJsonLogLine', () => {
    it('returns null for blank and ANSI-only input', () => {
      expect(parseJsonLogLine('')).toBeNull();
      expect(parseJsonLogLine(`   ${ESC}[0m  `)).toBeNull();
    });

    it('strips ANSI codes before parsing', () => {
      expect(parseJsonLogLine(`${ESC}[32m{"level":"INFO"}${ESC}[0m`)?.level).toBe('info');
    });
  });

  describe('parseLogTimestampToUnixSeconds', () => {
    it('rejects non-string, non-number input even when it stringifies to a date', () => {
      expect(parseLogTimestampToUnixSeconds(new Date('2026-01-01T00:00:00Z'))).toBeUndefined();
      expect(parseLogTimestampToUnixSeconds(['2026-01-01T00:00:00Z'])).toBeUndefined();
    });

    it('parses ISO strings and floors numbers', () => {
      expect(parseLogTimestampToUnixSeconds('2026-01-01T00:00:00Z')).toBe(1767225600);
      expect(parseLogTimestampToUnixSeconds(1.9)).toBe(1);
      expect(parseLogTimestampToUnixSeconds('   ')).toBeUndefined();
      expect(parseLogTimestampToUnixSeconds('nope')).toBeUndefined();
    });
  });
});
