import { describe, expect, test } from 'vitest';
import { buildGrypeInvocation, parseGrypeOutput } from './grype.js';

const MIB = 1024 * 1024;

function parseOne(match: unknown) {
  return parseGrypeOutput(JSON.stringify({ matches: [match] }), MIB)[0];
}

describe('parseGrypeOutput field shapes', () => {
  test('ignores fix versions and urls that are not arrays', () => {
    const result = parseOne({
      artifact: { name: 'pkg' },
      vulnerability: { id: 'CVE-1', fix: { versions: '1.2.3' }, urls: 'https://example.test/a' },
    });

    expect(result.fixedVersion).toBeUndefined();
    expect(result.primaryUrl).toBeUndefined();
  });

  test('reports no fixed version when the version list is empty or blank', () => {
    expect(
      parseOne({ artifact: {}, vulnerability: { id: 'CVE-1', fix: { versions: [] } } })
        .fixedVersion,
    ).toBeUndefined();
    expect(
      parseOne({ artifact: {}, vulnerability: { id: 'CVE-1', fix: { versions: ['  ', 3] } } })
        .fixedVersion,
    ).toBeUndefined();
  });

  test('joins several fix versions sorted and de-duplicated', () => {
    const result = parseOne({
      artifact: {},
      vulnerability: { id: 'CVE-1', fix: { versions: ['2.0', ' 1.0 ', '2.0'] } },
    });

    expect(result.fixedVersion).toBe('1.0, 2.0');
  });

  test('has no target when no location carries a usable path', () => {
    expect(
      parseOne({ artifact: { locations: [null, 'text', 7] }, vulnerability: { id: 'CVE-1' } })
        .target,
    ).toBeUndefined();
    expect(
      parseOne({ artifact: { locations: [{ path: '' }, {}, { path: 4 }] }, vulnerability: {} })
        .target,
    ).toBeUndefined();
  });

  test('has no target when locations is not an array', () => {
    expect(
      parseOne({ artifact: { locations: { path: '/a' } }, vulnerability: { id: 'CVE-1' } }).target,
    ).toBeUndefined();
  });

  test('has no fallback url when urls only hold blanks', () => {
    expect(
      parseOne({ artifact: {}, vulnerability: { id: 'CVE-1', urls: ['', '  '] } }).primaryUrl,
    ).toBeUndefined();
  });
});

describe('parseGrypeOutput size limit', () => {
  test('accepts output of exactly the limit and rejects one byte more', () => {
    const body = JSON.stringify({ matches: [] });
    const size = Buffer.byteLength(body, 'utf8');

    expect(parseGrypeOutput(body, size)).toEqual([]);
    expect(() => parseGrypeOutput(body, size - 1)).toThrow(
      `Grype output is too large to parse (${size} bytes); max supported is ${size - 1} bytes; raise DD_SECURITY_GRYPE_MAXOUTPUTBYTES to scan this image`,
    );
  });
});

describe('buildGrypeInvocation extra arguments', () => {
  const configuration = { command: 'grype', timeout: 1000, maxOutputBytes: MIB };
  const build = (extraArgs: unknown, platform?: string) =>
    buildGrypeInvocation({ image: 'img:1', platform }, { ...configuration, extraArgs });

  test.each([5, null, '   ', '', `a${String.fromCharCode(0)}b`])(
    'rejects the unusable extra argument %j with the NUL-byte message',
    (item) => {
      expect(() => build([item])).toThrow(
        'Grype extra arguments must be an array of non-empty strings without NUL bytes',
      );
    },
  );

  test('rejects extra arguments that are not an array', () => {
    expect(() => build('--foo')).toThrow(
      'Grype extra arguments must be an array of non-empty strings',
    );
  });

  test('trims each extra argument', () => {
    expect(build(['  --scope  ']).args).toEqual(['--output', 'json', '--scope', 'registry:img:1']);
  });

  test.each([
    '--output',
    '--output=table',
    '-o',
    '-o=table',
    '--file',
    '--file=/tmp/out',
    '-f',
    '-f=/tmp/out',
    '  --output  ',
    ' -o ',
  ])('blocks the output override %j', (argument) => {
    expect(() => build([argument])).toThrow(
      'Grype extra arguments cannot override JSON or file output',
    );
  });

  test.each(['x--output=', 'x-f='])('does not treat %j as an output override', (argument) => {
    expect(build([argument]).args).toContain(argument);
  });
});

describe('buildGrypeInvocation platform', () => {
  const configuration = { command: 'grype', timeout: 1000, maxOutputBytes: MIB };

  test('adds the platform when the operator gave none', () => {
    const invocation = buildGrypeInvocation(
      { image: 'img:1', platform: 'linux/amd64' },
      { ...configuration, extraArgs: ['--scope', 'all-layers'] },
    );

    expect(invocation.args).toEqual([
      '--output',
      'json',
      '--platform',
      'linux/amd64',
      '--scope',
      'all-layers',
      'registry:img:1',
    ]);
  });

  test.each([[['--platform', 'linux/arm64']], [['--platform=linux/arm64']]])(
    'keeps the operator platform %j and adds no second one',
    (extraArgs) => {
      const invocation = buildGrypeInvocation(
        { image: 'img:1', platform: 'linux/amd64' },
        { ...configuration, extraArgs },
      );

      expect(invocation.args).toEqual(['--output', 'json', ...extraArgs, 'registry:img:1']);
    },
  );

  test('a longer flag that only starts like platform does not count as one', () => {
    const invocation = buildGrypeInvocation(
      { image: 'img:1', platform: 'linux/amd64' },
      { ...configuration, extraArgs: ['--platformx'] },
    );

    expect(invocation.args).toContain('--platform');
    expect(invocation.args).toContain('linux/amd64');
  });
});
