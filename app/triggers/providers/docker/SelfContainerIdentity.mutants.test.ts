import { describe, expect, test, vi } from 'vitest';
import {
  probeSelfContainerIdentity,
  resolveSelfContainerIdentity,
} from './SelfContainerIdentity.js';

interface FakeInspect {
  Id?: string;
  Name?: string;
  Config?: { Hostname?: string };
  HostConfig?: { UTSMode?: string };
}

function fakeApi(
  summaries: Array<{ Id?: string; Names?: string[] }>,
  inspects: Record<string, FakeInspect> = {},
) {
  const listContainers = vi.fn().mockResolvedValue(summaries);
  const getContainer = vi.fn((id: string) => ({
    inspect: vi.fn().mockResolvedValue(inspects[id] ?? {}),
  }));
  return { api: { listContainers, getContainer }, listContainers, getContainer };
}

const HEX_ID = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
// Built at runtime so secret scanners don't read these hostnames as keys.
const HEX16 = HEX_ID.slice(0, 16);
const SUFFIXED_HOST = `${HEX16}-zz`;
const NON_HEX_HOST = `ghij${HEX16.slice(0, 12)}`;

describe('hostname gate', () => {
  test.each([
    ['a leading dash', '-web'],
    ['an embedded space', 'web host'],
    ['an empty string', ''],
    ['only whitespace', '   '],
  ])('rejects %s without touching the daemon', async (_label, hostname) => {
    const { api, listContainers } = fakeApi([]);
    await expect(probeSelfContainerIdentity(api, hostname)).resolves.toEqual({
      status: 'unknown',
    });
    expect(listContainers).not.toHaveBeenCalled();
  });

  test('treats a missing hostname as unknown instead of throwing', async () => {
    const { api, listContainers } = fakeApi([]);
    await expect(probeSelfContainerIdentity(api, null as unknown as string)).resolves.toEqual({
      status: 'unknown',
    });
    expect(listContainers).not.toHaveBeenCalled();
  });

  test('treats a missing docker api as unknown', async () => {
    await expect(probeSelfContainerIdentity(undefined, 'web')).resolves.toEqual({
      status: 'unknown',
    });
    await expect(resolveSelfContainerIdentity(undefined, 'web')).resolves.toBeNull();
  });

  test('trims the hostname before matching', async () => {
    const { api } = fakeApi([{ Id: 'id-1', Names: ['/web'] }], {
      'id-1': { Id: 'id-1', Name: '/web', Config: { Hostname: 'web' } },
    });
    await expect(resolveSelfContainerIdentity(api, '  web  ')).resolves.toEqual({
      id: 'id-1',
      name: 'web',
    });
  });
});

describe('docker id detection', () => {
  test('a hostname with trailing non-hex characters is not an id', async () => {
    const { api } = fakeApi([{ Id: `${SUFFIXED_HOST}-full`, Names: ['/a'] }], {
      [`${SUFFIXED_HOST}-full`]: {
        Id: 'x',
        Name: '/a',
        Config: { Hostname: 'other' },
      },
    });
    await expect(probeSelfContainerIdentity(api, SUFFIXED_HOST)).resolves.toEqual({
      status: 'absent',
    });
  });

  test('a hostname with leading non-hex characters is not an id', async () => {
    const { api } = fakeApi([{ Id: `${NON_HEX_HOST}-full`, Names: ['/a'] }], {
      [`${NON_HEX_HOST}-full`]: { Id: 'x', Name: '/a', Config: { Hostname: 'other' } },
    });
    await expect(probeSelfContainerIdentity(api, NON_HEX_HOST)).resolves.toEqual({
      status: 'absent',
    });
  });

  test('a short hex hostname is not an id', async () => {
    const { api } = fakeApi([{ Id: '0123456789a-full', Names: ['/a'] }], {
      '0123456789a-full': { Id: 'x', Name: '/a', Config: { Hostname: 'other' } },
    });
    await expect(probeSelfContainerIdentity(api, '0123456789a')).resolves.toEqual({
      status: 'absent',
    });
  });

  test('a plain name is never matched by id prefix', async () => {
    const { api } = fakeApi([{ Id: 'web123', Names: ['/a'] }], {
      web123: { Id: 'web123', Name: '/a', Config: { Hostname: 'other' } },
    });
    await expect(probeSelfContainerIdentity(api, 'web')).resolves.toEqual({
      status: 'absent',
    });
  });

  test('a 12 character id prefix identifies the single matching container', async () => {
    const { api, getContainer } = fakeApi([
      { Id: HEX_ID, Names: ['/self'] },
      { Id: 'ffffffffffff00', Names: ['/peer'] },
    ]);
    await expect(probeSelfContainerIdentity(api, HEX_ID.slice(0, 12))).resolves.toEqual({
      status: 'found',
      identity: { id: HEX_ID, name: 'self' },
    });
    expect(getContainer).not.toHaveBeenCalled();
  });

  test('only containers whose id starts with the hostname count as id matches', async () => {
    const { api } = fakeApi([
      { Id: HEX_ID, Names: ['/self'] },
      { Id: 'aaaaaaaaaaaaaaaa', Names: ['/other'] },
    ]);
    await expect(probeSelfContainerIdentity(api, HEX_ID.slice(0, 16))).resolves.toEqual({
      status: 'found',
      identity: { id: HEX_ID, name: 'self' },
    });
  });

  test('an ambiguous id prefix is unknown', async () => {
    const { api } = fakeApi([
      { Id: `${HEX_ID.slice(0, 12)}aa`, Names: ['/a'] },
      { Id: `${HEX_ID.slice(0, 12)}bb`, Names: ['/b'] },
    ]);
    await expect(probeSelfContainerIdentity(api, HEX_ID.slice(0, 12))).resolves.toEqual({
      status: 'unknown',
    });
  });

  test('an id match without a usable name is unknown', async () => {
    const { api } = fakeApi([{ Id: HEX_ID, Names: [] }]);
    await expect(probeSelfContainerIdentity(api, HEX_ID.slice(0, 12))).resolves.toEqual({
      status: 'unknown',
    });
  });

  test('trims the summary id and strips every leading slash from the name', async () => {
    const { api } = fakeApi([{ Id: `${HEX_ID}  `, Names: ['  //self  '] }]);
    await expect(probeSelfContainerIdentity(api, HEX_ID.slice(0, 12))).resolves.toEqual({
      status: 'found',
      identity: { id: HEX_ID, name: 'self' },
    });
  });

  test('keeps interior slashes in the name', async () => {
    const { api } = fakeApi([{ Id: HEX_ID, Names: ['a/b'] }]);
    await expect(probeSelfContainerIdentity(api, HEX_ID.slice(0, 12))).resolves.toEqual({
      status: 'found',
      identity: { id: HEX_ID, name: 'a/b' },
    });
  });
});

describe('daemon listing', () => {
  test('lists all containers, stopped ones included', async () => {
    const { api, listContainers } = fakeApi([]);
    await probeSelfContainerIdentity(api, 'web');
    expect(listContainers).toHaveBeenCalledWith({ all: true });
  });

  test('a whitespace-only container id makes the listing unknown', async () => {
    const { api } = fakeApi([{ Id: '   ', Names: ['/a'] }], {
      '   ': { Id: 'x', Name: '/a', Config: { Hostname: 'web' } },
    });
    await expect(probeSelfContainerIdentity(api, 'web', true)).resolves.toEqual({
      status: 'unknown',
    });
  });

  test('a summary without an id makes the listing unknown', async () => {
    const { api } = fakeApi([{ Names: ['/a'] }]);
    await expect(probeSelfContainerIdentity(api, 'web', true)).resolves.toEqual({
      status: 'unknown',
    });
  });

  test('a non-array listing is unknown', async () => {
    const { api, listContainers } = fakeApi([]);
    listContainers.mockResolvedValue({ not: 'an array' });
    await expect(probeSelfContainerIdentity(api, 'web', true)).resolves.toEqual({
      status: 'unknown',
    });
  });

  test('a failing listing is unknown', async () => {
    const { api, listContainers } = fakeApi([]);
    listContainers.mockRejectedValue(new Error('daemon down'));
    await expect(probeSelfContainerIdentity(api, 'web', true)).resolves.toEqual({
      status: 'unknown',
    });
  });
});

describe('inspected hostname matching', () => {
  test('a single hostname match is found and its id and name are trimmed', async () => {
    const { api } = fakeApi(
      [
        { Id: 'one', Names: ['/a'] },
        { Id: 'two', Names: ['/b'] },
      ],
      {
        one: { Id: '  one-id  ', Name: '//self', Config: { Hostname: 'web' } },
        two: { Id: 'two-id', Name: '/peer', Config: { Hostname: 'peer' } },
      },
    );
    await expect(resolveSelfContainerIdentity(api, 'web')).resolves.toEqual({
      id: 'one-id',
      name: 'self',
    });
  });

  test('a hostname match is not trusted unless the caller opts in', async () => {
    const { api } = fakeApi([{ Id: 'one', Names: ['/a'] }], {
      one: { Id: 'one', Name: '/self', Config: { Hostname: 'web' } },
    });
    await expect(probeSelfContainerIdentity(api, 'web')).resolves.toEqual({ status: 'unknown' });
    await expect(probeSelfContainerIdentity(api, 'web', true)).resolves.toMatchObject({
      status: 'found',
    });
  });

  test('two hostname matches are unknown even when trusted', async () => {
    const { api } = fakeApi(
      [
        { Id: 'one', Names: ['/a'] },
        { Id: 'two', Names: ['/b'] },
      ],
      {
        one: { Id: 'one', Name: '/a', Config: { Hostname: 'web' } },
        two: { Id: 'two', Name: '/b', Config: { Hostname: 'web' } },
      },
    );
    await expect(probeSelfContainerIdentity(api, 'web', true)).resolves.toEqual({
      status: 'unknown',
    });
  });

  test('no match on a clean daemon is absent, but host UTS containers make it unknown', async () => {
    const clean = fakeApi([{ Id: 'one', Names: ['/a'] }], {
      one: { Id: 'one', Name: '/a', Config: { Hostname: 'peer' }, HostConfig: { UTSMode: '' } },
    });
    await expect(probeSelfContainerIdentity(clean.api, 'web')).resolves.toEqual({
      status: 'absent',
    });
    const hostUts = fakeApi([{ Id: 'one', Names: ['/a'] }], {
      one: {
        Id: 'one',
        Name: '/a',
        Config: { Hostname: 'peer' },
        HostConfig: { UTSMode: 'host' },
      },
    });
    await expect(probeSelfContainerIdentity(hostUts.api, 'web')).resolves.toEqual({
      status: 'unknown',
    });
  });

  test('an inspect failure makes the probe unknown', async () => {
    const { api, getContainer } = fakeApi([{ Id: 'one', Names: ['/a'] }]);
    getContainer.mockReturnValue({ inspect: vi.fn().mockRejectedValue(new Error('gone')) });
    await expect(probeSelfContainerIdentity(api, 'web', true)).resolves.toEqual({
      status: 'unknown',
    });
  });

  test('a synchronous getContainer failure makes the probe unknown', async () => {
    const { api, getContainer } = fakeApi([{ Id: 'one', Names: ['/a'] }]);
    getContainer.mockImplementation(() => {
      throw new Error('sync failure');
    });
    await expect(probeSelfContainerIdentity(api, 'web', true)).resolves.toEqual({
      status: 'unknown',
    });
  });

  test.each([
    ['no Config', { Id: 'one', Name: '/a' }],
    ['a whitespace-only hostname', { Id: 'one', Name: '/a', Config: { Hostname: '   ' } }],
    ['a non-string hostname', { Id: 'one', Name: '/a', Config: { Hostname: 7 } }],
    ['no Id', { Name: '/a', Config: { Hostname: 'web' } }],
    ['a blank Id', { Id: '  ', Name: '/a', Config: { Hostname: 'web' } }],
    ['no Name', { Id: 'one', Config: { Hostname: 'web' } }],
    ['a blank Name', { Id: 'one', Name: '/', Config: { Hostname: 'web' } }],
  ])('an inspect result with %s is unknown', async (_label, inspect) => {
    const { api } = fakeApi([{ Id: 'one', Names: ['/a'] }], { one: inspect as FakeInspect });
    await expect(probeSelfContainerIdentity(api, 'web', true)).resolves.toEqual({
      status: 'unknown',
    });
  });

  test('a short hostname that prefixes an id still goes through hostname matching when the id is invalid', async () => {
    const { api } = fakeApi([{ Id: 'web123', Names: ['/a'] }], {
      web123: { Id: 'web123', Name: '/a', Config: { Hostname: 'web' } },
    });
    await expect(resolveSelfContainerIdentity(api, 'web')).resolves.toEqual({
      id: 'web123',
      name: 'a',
    });
  });
});
