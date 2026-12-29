import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Every JSON error reply carries a machine-readable `code`. `sendErrorResponse`
 * adds one itself. A handler that writes `res.status(4xx|5xx).json({ ... })` by
 * hand has to put a `code` key in the object literal, or sit on the allowlist
 * below with the reason it can't. The scan reads the source text, so a new
 * hand-written error reply fails here until someone gives it a code.
 *
 * Not covered by the text scan, on purpose:
 * - `sendPreviewError` sends a variable payload that already holds its own code.
 * - `sendErrorResponse` itself, which adds the code.
 * - Replies with no JSON object (`.end()`, an empty `.send()`, plain-text
 *   rate-limit messages) and WebSocket close frames.
 */

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCANNED_DIRECTORIES = ['api', 'authentications', 'agent/api'];

/** Source files (relative to app/) allowed to send an error object without a code. */
const ALLOWLIST: Record<string, string> = {};

const ERROR_REPLY = /\.status\(\s*([45]\d\d)\s*\)\s*\.(?:json|send)\(\s*\{/g;

/** The text of the object literal opening at `open`, with nested brackets removed. */
function topLevelOfObject(source: string, open: number): string {
  let depth = 0;
  let top = '';
  let quote: string | undefined;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === '\\') {
        index += 1;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{' || char === '[' || char === '(') {
      depth += 1;
      continue;
    }
    if (char === '}' || char === ']' || char === ')') {
      depth -= 1;
      if (depth === 0) {
        return top;
      }
      continue;
    }
    if (depth === 1) {
      top += char;
    }
  }
  return top;
}

const HAS_CODE_KEY = /(?:^|[\s,])code\s*(?::|,|$)/;

function findErrorRepliesWithoutCode(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(ERROR_REPLY)) {
    const open = match.index + match[0].length - 1;
    if (!HAS_CODE_KEY.test(topLevelOfObject(source, open))) {
      lines.push(source.slice(0, match.index).split('\n').length);
    }
  }
  return lines;
}

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(entryPath);
    }
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [entryPath] : [];
  });
}

const files = SCANNED_DIRECTORIES.flatMap((directory) =>
  sourceFiles(path.join(appRoot, directory)),
).map((file) => ({ file, relative: path.relative(appRoot, file).split(path.sep).join('/') }));

describe('error reply code coverage', () => {
  test('scans the API, authentication and agent API sources', () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.some(({ relative }) => relative === 'api/label-override.ts')).toBe(true);
    expect(
      files.some(({ relative }) => relative === 'authentications/providers/oidc/Oidc.ts'),
    ).toBe(true);
  });

  test('every hand-written JSON error reply carries a code', () => {
    const missing = files.flatMap(({ file, relative }) =>
      relative in ALLOWLIST
        ? []
        : findErrorRepliesWithoutCode(fs.readFileSync(file, 'utf8')).map(
            (line) => `${relative}:${line}`,
          ),
    );

    expect(missing).toStrictEqual([]);
  });

  test('every allowlist entry still needs its place on the list', () => {
    for (const relative of Object.keys(ALLOWLIST)) {
      const entry = files.find((candidate) => candidate.relative === relative);
      expect(entry, `${relative} is gone, drop it from the allowlist`).toBeDefined();
      expect(
        findErrorRepliesWithoutCode(fs.readFileSync(entry?.file ?? '', 'utf8')).length,
        `${relative} now sends a code everywhere, drop it from the allowlist`,
      ).toBeGreaterThan(0);
    }
  });

  describe('the scanner', () => {
    test('flags an error object with no code', () => {
      expect(findErrorRepliesWithoutCode("res.status(400).json({ error: 'bad' });")).toEqual([1]);
      expect(findErrorRepliesWithoutCode("res.status(503).send({ error: 'down' });")).toEqual([1]);
    });

    test('accepts an error object with a code, plain or shorthand', () => {
      expect(
        findErrorRepliesWithoutCode("res.status(409).json({ error: 'x', code: 'conflict' });"),
      ).toEqual([]);
      expect(findErrorRepliesWithoutCode("res.status(409).json({ error: 'x', code });")).toEqual(
        [],
      );
      expect(findErrorRepliesWithoutCode("res.status(409).json({ error: 'x',\n code\n});")).toEqual(
        [],
      );
    });

    test('follows a chain that wraps across lines and reports the line of the call', () => {
      expect(
        findErrorRepliesWithoutCode("const a = 1;\nres\n  .status(409)\n  .json({ error: 'x' });"),
      ).toEqual([3]);
    });

    test('ignores a code that only sits in a nested object or array', () => {
      expect(
        findErrorRepliesWithoutCode(
          "res.status(400).json({ error: 'x', errors: [{ field: 'a', code: 'b' }] });",
        ),
      ).toEqual([1]);
      expect(
        findErrorRepliesWithoutCode(
          "res.status(400).json({ error: 'x', details: { code: 'b' } });",
        ),
      ).toEqual([1]);
    });

    test('ignores a code that only appears inside a string', () => {
      expect(
        findErrorRepliesWithoutCode("res.status(400).json({ error: 'send code: 123' });"),
      ).toEqual([1]);
    });

    test('ignores success replies and replies that are not an object literal', () => {
      expect(findErrorRepliesWithoutCode('res.status(200).json({ ok: true });')).toEqual([]);
      expect(findErrorRepliesWithoutCode('res.status(status).json(payload);')).toEqual([]);
      expect(findErrorRepliesWithoutCode('res.status(404).end();')).toEqual([]);
      expect(findErrorRepliesWithoutCode('res.status(401).send();')).toEqual([]);
    });

    test('handles escaped quotes and template literals in the object', () => {
      expect(
        findErrorRepliesWithoutCode("res.status(400).json({ error: 'it\\'s bad', code: 'x' });"),
      ).toEqual([]);
      expect(
        findErrorRepliesWithoutCode('res.status(400).json({ error: `bad ${value}`, code: "x" });'),
      ).toEqual([]);
    });
  });
});
