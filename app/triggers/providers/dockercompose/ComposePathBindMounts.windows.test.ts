import { describe, expect, test, vi } from 'vitest';
import {
  getSelfContainerBindMounts,
  mapComposePathToContainerBindMount,
  parseHostToContainerBindMount,
} from './ComposePathBindMounts.js';

function inspectorReturning(inspected: unknown) {
  return {
    getContainer: vi.fn(() => ({ inspect: vi.fn(async () => inspected) })),
  } as never;
}

describe('Windows host paths (WUD 8323616e)', () => {
  const mounts = [{ source: 'C:/stacks', destination: '/srv/stacks' }];

  test('parses a Docker Desktop bind whose source is a drive path', () => {
    expect(parseHostToContainerBindMount('C:\\stacks:/srv/stacks')).toEqual({
      source: 'C:/stacks',
      destination: '/srv/stacks',
    });
    expect(parseHostToContainerBindMount('c:/Stacks/:/srv/stacks:rw')).toEqual({
      source: 'C:/Stacks',
      destination: '/srv/stacks',
    });
  });

  test('still rejects a drive path bind with a relative destination', () => {
    expect(parseHostToContainerBindMount('C:\\stacks:relative')).toBeNull();
  });

  test('keeps drive binds when reading the self container, longest source first', async () => {
    const parsed = await getSelfContainerBindMounts(
      inspectorReturning({
        HostConfig: { Binds: ['C:\\stacks:/srv/stacks', 'C:\\stacks\\app:/srv/app:ro'] },
      }),
      'self',
    );

    expect(parsed.map((mount) => mount.source)).toEqual(['C:/stacks/app', 'C:/stacks']);
  });

  test('maps a backslash compose path under a drive bind source', () => {
    expect(mapComposePathToContainerBindMount('C:\\stacks\\app\\docker-compose.yml', mounts)).toBe(
      '/srv/stacks/app/docker-compose.yml',
    );
  });

  test('maps a forward-slash drive path and ignores drive letter and folder case', () => {
    expect(mapComposePathToContainerBindMount('c:/STACKS/app/compose.yml', mounts)).toBe(
      '/srv/stacks/app/compose.yml',
    );
  });

  test('maps the drive source itself', () => {
    expect(mapComposePathToContainerBindMount('C:\\stacks', mounts)).toBe('/srv/stacks');
  });

  test('does not map a sibling that only shares the source prefix', () => {
    expect(mapComposePathToContainerBindMount('C:\\stacks-evil\\compose.yml', mounts)).toBe(
      'C:\\stacks-evil\\compose.yml',
    );
  });

  test('does not escape the drive source through dot segments', () => {
    expect(mapComposePathToContainerBindMount('C:\\stacks\\..\\secrets\\compose.yml', mounts)).toBe(
      'C:\\stacks\\..\\secrets\\compose.yml',
    );
  });

  test('does not let a case fold that changes string length shift the match into a dot segment', () => {
    const turkishMounts = [{ source: 'C:/\u0130stacks', destination: '/srv/stacks' }];

    expect(mapComposePathToContainerBindMount('C:\\\u0130STACKS\\...', turkishMounts)).toBe(
      '/srv/stacks/...',
    );
    expect(mapComposePathToContainerBindMount('C:\\\u0130STACKS\\...\\x', turkishMounts)).toBe(
      '/srv/stacks/.../x',
    );
  });

  test('leaves a drive path alone when no mount covers its drive', () => {
    expect(mapComposePathToContainerBindMount('D:\\stacks\\compose.yml', mounts)).toBe(
      'D:\\stacks\\compose.yml',
    );
  });

  test('skips posix mounts when mapping a drive path', () => {
    expect(
      mapComposePathToContainerBindMount('C:\\stacks\\compose.yml', [
        { source: '/mnt/c/stacks', destination: '/srv/wsl' },
        ...mounts,
      ]),
    ).toBe('/srv/stacks/compose.yml');
  });

  test('maps a WSL style /mnt/c path through a posix bind unchanged in behavior', () => {
    expect(
      mapComposePathToContainerBindMount('/mnt/c/stacks/app/compose.yml', [
        { source: '/mnt/c/stacks', destination: '/srv/stacks' },
      ]),
    ).toBe('/srv/stacks/app/compose.yml');
  });
});
