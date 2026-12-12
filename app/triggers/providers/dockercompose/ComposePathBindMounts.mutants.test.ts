import path from 'node:path';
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

describe('parseHostToContainerBindMount mutant killers', () => {
  test('trims whitespace around both source and destination', () => {
    expect(parseHostToContainerBindMount(' /host/src : /container/dst ')).toEqual({
      source: '/host/src',
      destination: '/container/dst',
    });
  });

  test('trims a destination padded with whitespace only', () => {
    expect(parseHostToContainerBindMount('/host/src:\t/container/dst\t')).toEqual({
      source: '/host/src',
      destination: '/container/dst',
    });
  });

  test('trims a source padded with whitespace only', () => {
    expect(parseHostToContainerBindMount('\t/host/src\t:/container/dst')).toEqual({
      source: '/host/src',
      destination: '/container/dst',
    });
  });

  test('ignores mount options after the destination', () => {
    expect(parseHostToContainerBindMount('/host/src:/container/dst:ro')).toEqual({
      source: '/host/src',
      destination: '/container/dst',
    });
  });

  test('rejects relative or missing halves', () => {
    expect(parseHostToContainerBindMount('relative:/container/dst')).toBeNull();
    expect(parseHostToContainerBindMount('/host/src:relative')).toBeNull();
    expect(parseHostToContainerBindMount('/host/src')).toBeNull();
    expect(parseHostToContainerBindMount('')).toBeNull();
  });
});

describe('getSelfContainerBindMounts mutant killers', () => {
  test('returns no mounts when the inspect result is missing entirely', async () => {
    await expect(
      getSelfContainerBindMounts(inspectorReturning(undefined), 'self'),
    ).resolves.toEqual([]);
  });

  test('returns no mounts when HostConfig is missing', async () => {
    await expect(getSelfContainerBindMounts(inspectorReturning({}), 'self')).resolves.toEqual([]);
  });

  test('returns no mounts when Binds is not an array', async () => {
    await expect(
      getSelfContainerBindMounts(inspectorReturning({ HostConfig: { Binds: '/a:/b' } }), 'self'),
    ).resolves.toEqual([]);
  });

  test('drops unparsable binds and sorts the longest source first', async () => {
    const mounts = await getSelfContainerBindMounts(
      inspectorReturning({
        HostConfig: { Binds: ['/a:/short', 'named-volume:/data', '/a/b/c:/long'] },
      }),
      'self',
    );

    expect(mounts.map((mount) => mount.source)).toEqual(['/a/b/c', '/a']);
  });
});

describe('mapComposePathToContainerBindMount mutant killers', () => {
  const mounts = [{ source: '/host/stacks', destination: '/mnt/stacks' }];

  test('never maps a relative compose path, even when it would resolve under a mount', () => {
    const relative = path.join('stacks-rel', 'compose.yml');
    const cwdMount = [{ source: path.resolve('stacks-rel'), destination: '/mnt/rel' }];

    expect(mapComposePathToContainerBindMount(relative, cwdMount)).toBe(relative);
  });

  test('returns the path unchanged with no mounts', () => {
    expect(mapComposePathToContainerBindMount('/host/stacks/a.yml', [])).toBe('/host/stacks/a.yml');
  });

  test('maps files under the source and the source itself', () => {
    expect(mapComposePathToContainerBindMount('/host/stacks/app/compose.yml', mounts)).toBe(
      '/mnt/stacks/app/compose.yml',
    );
    expect(mapComposePathToContainerBindMount('/host/stacks', mounts)).toBe('/mnt/stacks');
  });

  test('does not map a sibling whose name merely starts with the source name', () => {
    expect(mapComposePathToContainerBindMount('/host/stacks-evil/compose.yml', mounts)).toBe(
      '/host/stacks-evil/compose.yml',
    );
  });

  test('does not escape the source through dot segments', () => {
    expect(mapComposePathToContainerBindMount('/host/stacks/../secrets/compose.yml', mounts)).toBe(
      '/host/stacks/../secrets/compose.yml',
    );
  });

  test('a root source maps every absolute path', () => {
    expect(
      mapComposePathToContainerBindMount('/etc/app/compose.yml', [
        { source: '/', destination: '/hostfs' },
      ]),
    ).toBe('/hostfs/etc/app/compose.yml');
  });

  test('a source passed with a trailing separator still maps its children', () => {
    expect(
      mapComposePathToContainerBindMount('/host/stacks/a.yml', [
        { source: '/host/stacks/', destination: '/mnt/stacks' },
      ]),
    ).toBe('/mnt/stacks/a.yml');
  });

  test('a filesystem root source maps every absolute path under it', () => {
    expect(
      mapComposePathToContainerBindMount('/data/compose.yml', [
        { source: '/', destination: '/hostfs' },
      ]),
    ).toBe('/hostfs/data/compose.yml');
  });

  test('falls through to a later mount when an earlier one does not contain the path', () => {
    expect(
      mapComposePathToContainerBindMount('/data/x/compose.yml', [
        { source: '/host/stacks', destination: '/mnt/stacks' },
        { source: '/data', destination: '/mnt/data' },
      ]),
    ).toBe('/mnt/data/x/compose.yml');
  });
});
