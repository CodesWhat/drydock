import { describe, expect, test, vi } from 'vitest';
import log from '../../../log/index.js';
import {
  applyDerivedLabelFieldsToContainer,
  mergeConfigWithImgset,
  resolveLabelsFromContainer,
} from './container-init.js';

vi.mock('../../../log/index.js', () => ({
  default: {
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  },
}));

vi.mock('../../../store/container.js', () => ({
  deleteContainer: vi.fn(),
  getContainer: vi.fn(),
  getContainers: vi.fn(),
  getContainersRaw: vi.fn(),
  insertContainer: vi.fn(),
  updateContainer: vi.fn(),
}));

vi.mock('../../../prometheus/compatibility.js', () => ({
  recordLegacyInput: vi.fn(),
}));

vi.mock('../../../registry/index.js', () => ({
  getState: vi.fn(() => ({ trigger: {} })),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('link label parsing', () => {
  test('reads dd.link.doc, dd.link.changelog and dd.link.upstream', () => {
    const resolved = resolveLabelsFromContainer({
      'dd.link.doc': 'https://docs.test/${major}',
      'dd.link.changelog': 'http://changes.test/${major}.${minor:2}',
      'dd.link.upstream': 'https://github.test/org/repo',
    });

    expect(resolved.linkDocTemplate).toBe('https://docs.test/${major}');
    expect(resolved.linkChangelogTemplate).toBe('http://changes.test/${major}.${minor:2}');
    expect(resolved.linkUpstreamTemplate).toBe('https://github.test/org/repo');
    expect(log.debug).not.toHaveBeenCalled();
  });

  test('trims the value', () => {
    const resolved = resolveLabelsFromContainer({ 'dd.link.doc': '  https://docs.test  ' });

    expect(resolved.linkDocTemplate).toBe('https://docs.test');
  });

  test.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    'ftp://files.test',
    '//docs.test',
    '${original}://docs.test',
    'docs.test/page',
  ])('drops %s and logs the label name at debug', (value) => {
    const resolved = resolveLabelsFromContainer({ 'dd.link.upstream': value });

    expect(resolved.linkUpstreamTemplate).toBeUndefined();
    expect(log.debug).toHaveBeenCalledTimes(1);
    const message = vi.mocked(log.debug).mock.calls[0][0] as string;
    expect(message).toContain('dd.link.upstream');
    expect(message).not.toContain(value);
  });

  test('ignores an absent or blank label without logging', () => {
    const resolved = resolveLabelsFromContainer({ 'dd.link.doc': '   ' });

    expect(resolved.linkDocTemplate).toBeUndefined();
    expect(resolved.linkChangelogTemplate).toBeUndefined();
    expect(resolved.linkUpstreamTemplate).toBeUndefined();
    expect(log.debug).not.toHaveBeenCalled();
  });

  test('passes the templates through the imgset merge', () => {
    const merged = mergeConfigWithImgset(
      {
        linkDocTemplate: 'https://docs.test',
        linkChangelogTemplate: 'https://changes.test',
        linkUpstreamTemplate: 'https://github.test/org/repo',
      },
      undefined,
      {},
    );

    expect(merged.linkDocTemplate).toBe('https://docs.test');
    expect(merged.linkChangelogTemplate).toBe('https://changes.test');
    expect(merged.linkUpstreamTemplate).toBe('https://github.test/org/repo');
  });

  test('refreshes the templates when the labels change on a stored container', () => {
    const container = {
      id: 'ctr1',
      name: 'my-app',
      watcher: 'local',
      image: { name: 'library/nginx', tag: { value: '1.0', semver: true } },
      labels: {},
      linkDocTemplate: 'https://old.test',
    } as any;

    applyDerivedLabelFieldsToContainer(container, {
      'dd.link.changelog': 'https://changes.test',
      'dd.link.upstream': 'https://github.test/org/repo',
    });

    expect(container.linkDocTemplate).toBeUndefined();
    expect(container.linkChangelogTemplate).toBe('https://changes.test');
    expect(container.linkUpstreamTemplate).toBe('https://github.test/org/repo');
  });
});
