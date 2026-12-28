import path from 'node:path';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import {
  type HostToContainerBindMount,
  isWindowsDrivePath,
  mapComposePathToContainerBindMount,
  normalizeWindowsDrivePath,
  parseHostToContainerBindMount,
} from './ComposePathBindMounts.js';

const pathSegment = fc.constantFrom(
  'stacks',
  'Stacks',
  'STACKS',
  'app',
  'a b',
  '..',
  '.',
  '...',
  '....',
  '',
  'x',
  '\u0130',
  '\u0130stacks',
  'caf\u00e9',
  '\u212a',
  '%2e%2e',
);
const separator = fc.constantFrom('/', '\\', '//', '\\\\', '/\\');
const driveLetter = fc.constantFrom('C', 'c', 'D', 'z', 'Z');

const windowsPath = fc
  .tuple(driveLetter, fc.array(fc.tuple(separator, pathSegment), { maxLength: 6 }))
  .map(
    ([drive, parts]) => `${drive}:${parts.map(([sep, segment]) => `${sep}${segment}`).join('')}`,
  );

const posixPath = fc
  .array(fc.tuple(fc.constantFrom('/', '//'), pathSegment), { minLength: 1, maxLength: 6 })
  .map((parts) => parts.map(([sep, segment]) => `${sep}${segment}`).join(''));

const destination = fc.constantFrom('/srv/stacks', '/data', '/', '/srv/a/b', '/srv/stacks/');

const bindDefinition = fc.oneof(
  fc.tuple(windowsPath, destination).map(([source, dest]) => `${source}:${dest}`),
  fc.tuple(windowsPath, destination).map(([source, dest]) => `${source}:${dest}:rw`),
  fc.tuple(posixPath, destination).map(([source, dest]) => `${source}:${dest}`),
  fc.string({ maxLength: 40 }),
);

const bindMounts = fc.array(bindDefinition, { maxLength: 4 }).map((definitions) =>
  definitions
    .map((definition) => parseHostToContainerBindMount(definition))
    .filter((mount): mount is HostToContainerBindMount => mount !== null)
    .sort((left, right) => right.source.length - left.source.length),
);

const composePath = fc.oneof(windowsPath, posixPath, fc.string({ maxLength: 60 }));

function isUnder(candidate: string, root: string): boolean {
  if (candidate === root) {
    return true;
  }
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(prefix);
}

describe('ComposePathBindMounts fuzz tests', () => {
  it('maps a Windows compose path under its bind source', () => {
    expect(
      mapComposePathToContainerBindMount('C:\\stacks\\app\\compose.yml', [
        { source: 'C:/stacks', destination: '/srv/stacks' },
      ]),
    ).toBe('/srv/stacks/app/compose.yml');
  });

  fcTest.prop([fc.string({ maxLength: 120 })])(
    'parseHostToContainerBindMount, isWindowsDrivePath and normalizeWindowsDrivePath never throw',
    (value) => {
      const mount = parseHostToContainerBindMount(value);
      if (mount !== null) {
        expect(path.isAbsolute(mount.destination) || isWindowsDrivePath(mount.source)).toBe(true);
        expect(mount.source.length).toBeGreaterThan(0);
      }
      expect(typeof isWindowsDrivePath(value)).toBe('boolean');
      expect(typeof normalizeWindowsDrivePath(value)).toBe('string');
    },
  );

  fcTest.prop([windowsPath])(
    'a normalized Windows path keeps its drive, uses forward slashes and has no dot segments',
    (value) => {
      const normalized = normalizeWindowsDrivePath(value);
      expect(normalized).toMatch(/^[A-Z]:\//);
      expect(normalized).not.toContain('\\');
      expect(normalized.slice(2).split('/')).not.toContain('..');
      expect(normalized.slice(2).split('/')).not.toContain('.');
      expect(normalizeWindowsDrivePath(normalized)).toBe(normalized);
    },
  );

  fcTest.prop([composePath, bindMounts], { numRuns: 300 })(
    'mapping never throws on arbitrary strings and returns a string',
    (composeFilePath, mounts) => {
      expect(typeof mapComposePathToContainerBindMount(composeFilePath, mounts)).toBe('string');
    },
  );

  fcTest.prop([fc.string({ maxLength: 80 }), bindMounts])(
    'mapping never throws on arbitrary compose path text',
    (composeFilePath, mounts) => {
      expect(typeof mapComposePathToContainerBindMount(composeFilePath, mounts)).toBe('string');
    },
  );

  fcTest.prop([composePath, bindMounts], { numRuns: 500 })(
    'a mapped path stays under a container destination and never climbs out through ..',
    (composeFilePath, mounts) => {
      const mapped = mapComposePathToContainerBindMount(composeFilePath, mounts);
      if (mapped === composeFilePath) {
        return;
      }
      expect(mounts.some((mount) => isUnder(mapped, mount.destination))).toBe(true);
      expect(mapped.split(/[\\/]/)).not.toContain('..');
    },
  );

  fcTest.prop([
    windowsPath,
    destination,
    fc.array(fc.tuple(separator, pathSegment), { maxLength: 5 }),
  ])(
    'a Windows path under the bind source lands under the destination, whatever its case or dot segments',
    (source, dest, suffix) => {
      const mount = parseHostToContainerBindMount(`${source}:${dest}`);
      fc.pre(mount !== null);
      const candidate = `${source.toUpperCase()}${suffix.map(([sep, segment]) => `${sep}${segment}`).join('')}`;
      const mapped = mapComposePathToContainerBindMount(candidate, [
        mount as HostToContainerBindMount,
      ]);
      if (mapped !== candidate) {
        expect(isUnder(mapped, (mount as HostToContainerBindMount).destination)).toBe(true);
        expect(mapped.split(/[\\/]/)).not.toContain('..');
      }
    },
  );

  fcTest.prop([windowsPath, bindMounts])(
    'a Windows path that resolves above every bind source stays unmapped',
    (composeFilePath, mounts) => {
      const climbing = `${composeFilePath}\\..\\..\\..\\..\\..\\..\\..\\..\\..`;
      const mapped = mapComposePathToContainerBindMount(climbing, mounts);
      const drive = `${climbing.charAt(0).toUpperCase()}:/`;
      const mountsAtRoot = mounts.filter(
        (mount) => mount.source.toLowerCase() === drive.toLowerCase(),
      );
      if (mountsAtRoot.length === 0) {
        expect(mapped).toBe(climbing);
      }
    },
  );
});
