import path from 'node:path';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { expandComposeFilesWithIncludes, extractComposeIncludePaths } from './ComposeIncludes.js';

const ROOT = '/srv/compose';
const MAX_INCLUDED_FILES = 64;

// Same rule Dockercompose.ts applies per allowed root: normalized relative path stays inside.
function isInsideRoot(candidate: string): boolean {
  const relative = path.relative(ROOT, candidate);
  if (relative === '') {
    return true;
  }
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) {
    return false;
  }
  return !path.isAbsolute(relative);
}

const NAMES = ['a.yaml', 'b.yaml', 'c.yaml', 'sub/d.yaml', 'sub/e.yaml', 'sub/deep/f.yaml'];
const POOL = [
  ...NAMES.flatMap((name) => [`${ROOT}/${name}`, `/etc/${name}`, `/outside/${name}`]),
  '/etc/passwd',
  '/etc/shadow',
];

const includeTextArb = fc.oneof(
  fc.constantFrom(...NAMES),
  fc.constantFrom(...POOL),
  fc.constantFrom(...NAMES).map((name) => `../${name}`),
  fc.constantFrom(...NAMES).map((name) => `sub/../../../${name}`),
  fc.constantFrom(...NAMES).map((name) => `${ROOT}/../${name}`),
  fc.constantFrom(...NAMES).map((name) => `${ROOT}/sub/../../etc/${name}`),
  fc.constantFrom(...NAMES).map((name) => `./${name}`),
  fc.constantFrom(
    '..',
    '../..',
    '/',
    '.',
    '',
    '   ',
    '$HOME/x.yaml',
    '${DIR}/a.yaml',
    '..\\..\\etc\\passwd',
  ),
  fc.string(),
);

const includeEntryArb = fc.oneof(
  includeTextArb,
  includeTextArb.map((p) => ({ path: p })),
  fc.array(includeTextArb, { maxLength: 3 }).map((paths) => ({ path: paths })),
  fc.anything(),
);

const composeDocArb = fc.oneof(
  fc.record({ include: fc.array(includeEntryArb, { maxLength: 5 }) }),
  fc.record({ include: includeEntryArb }),
  fc.anything(),
);

describe('ComposeIncludes fuzz tests', () => {
  it('reads the short, long and list forms', () => {
    expect(
      extractComposeIncludePaths({ include: ['a.yaml', { path: ['b.yaml', ' c.yaml '] }] }),
    ).toEqual(['a.yaml', 'b.yaml', 'c.yaml']);
  });

  fcTest.prop([fc.anything()])(
    'extractComposeIncludePaths never throws on arbitrary documents',
    (compose) => {
      const paths = extractComposeIncludePaths(compose);
      expect(Array.isArray(paths)).toBe(true);
      for (const entry of paths) {
        expect(typeof entry).toBe('string');
        expect(entry).toBe(entry.trim());
        expect(entry.length).toBeGreaterThan(0);
      }
    },
  );

  fcTest.prop([composeDocArb])(
    'extractComposeIncludePaths returns only trimmed non-empty strings',
    (compose) => {
      for (const entry of extractComposeIncludePaths(compose)) {
        expect(entry).toBe(entry.trim());
        expect(entry.length).toBeGreaterThan(0);
      }
    },
  );

  fcTest.prop([
    fc.dictionary(fc.constantFrom(...POOL), composeDocArb),
    fc.array(fc.constantFrom(...POOL.filter((p) => p.startsWith(ROOT))), {
      minLength: 1,
      maxLength: 3,
    }),
    fc.boolean(),
  ])(
    'expand terminates on arbitrary include graphs and never reads or returns a path outside the root',
    async (graph, composeFiles, throwOnMissing) => {
      const reads: string[] = [];
      const warnings: string[] = [];
      const expanded = await expandComposeFilesWithIncludes({
        composeFiles,
        readCompose: async (file) => {
          reads.push(file);
          if (file in graph) {
            return graph[file];
          }
          if (throwOnMissing) {
            throw new Error('ENOENT');
          }
          return null;
        },
        mapPath: (p) => p,
        isAllowed: isInsideRoot,
        warn: (message) => warnings.push(message),
      });
      const inputs = new Set(composeFiles);
      const extras = expanded.filter((file) => !inputs.has(file));
      // Termination bounds: the cap on followed includes holds even on cycles.
      expect(extras.length).toBeLessThanOrEqual(MAX_INCLUDED_FILES);
      expect(new Set(extras).size).toBe(extras.length);
      // Confinement: everything the module chose to follow is inside the allowed root.
      for (const file of [...extras, ...reads.filter((read) => !inputs.has(read))]) {
        expect(isInsideRoot(file)).toBe(true);
        expect(file).not.toContain('$');
        expect(file).not.toContain('\0');
      }
      // Input order is preserved: the first labelled file stays first.
      expect(expanded[0]).toBe(composeFiles[0]);
      // Every input file appears in the result.
      for (const file of composeFiles) {
        expect(expanded).toContain(file);
      }
    },
  );

  it('terminates on a direct include cycle', async () => {
    const graph: Record<string, unknown> = {
      [`${ROOT}/a.yaml`]: { include: ['b.yaml'] },
      [`${ROOT}/b.yaml`]: { include: ['a.yaml', 'b.yaml'] },
    };
    const expanded = await expandComposeFilesWithIncludes({
      composeFiles: [`${ROOT}/a.yaml`],
      readCompose: async (file) => graph[file],
      mapPath: (p) => p,
      isAllowed: isInsideRoot,
      warn: () => {},
    });
    expect(expanded).toEqual([`${ROOT}/a.yaml`, `${ROOT}/b.yaml`]);
  });

  fcTest.prop([fc.integer({ min: 1, max: 200 })])(
    'a chain or fan-out of includes stops at the file cap',
    async (width) => {
      const files = Array.from({ length: width }, (_, index) => `${ROOT}/f${index}.yaml`);
      const expanded = await expandComposeFilesWithIncludes({
        composeFiles: [`${ROOT}/root.yaml`],
        readCompose: async (file) =>
          file === `${ROOT}/root.yaml`
            ? { include: files.map((f) => path.basename(f)) }
            : { include: [] },
        mapPath: (p) => p,
        isAllowed: isInsideRoot,
        warn: () => {},
      });
      expect(expanded.length).toBeLessThanOrEqual(1 + MAX_INCLUDED_FILES);
    },
  );
});
