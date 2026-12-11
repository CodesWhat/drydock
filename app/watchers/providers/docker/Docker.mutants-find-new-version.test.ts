import { createContainerFixture } from '../../../test/helpers.js';

// Same doubles as Docker.find-new-version.line-skip.test.ts: only the store and the registry are
// replaced, so findNewVersion runs the real policy and comparison code.
const storeMocks = vi.hoisted(() => ({ getContainer: vi.fn() }));
const registryMocks = vi.hoisted(() => ({ getState: vi.fn() }));

vi.mock('../../../store/container.js', () => storeMocks);
vi.mock('../../../registry/index.js', () => registryMocks);

import Docker from './Docker.js';

describe('Docker.findNewVersion with a stored row that has no update policy', () => {
  test('still resolves the candidate tag', async () => {
    storeMocks.getContainer.mockReturnValue({ id: 'stored-without-policy' });
    registryMocks.getState.mockReturnValue({
      registry: {
        registry: {
          match: () => true,
          normalizeImage: (image: unknown) => image,
          getTags: vi.fn().mockResolvedValue(['2.0.0', '2.1.0']),
        },
      },
    });
    const docker = new Docker();
    (docker as any).configuration = { tag: {}, imgset: {} };
    const container = createContainerFixture({
      image: {
        ...createContainerFixture().image,
        tag: { value: '2.0.0', semver: true },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const result = await docker.findNewVersion(container as any, log);

    expect(result.tag).toBe('2.1.0');
  });
});
