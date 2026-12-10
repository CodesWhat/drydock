import { useLabelOverrideCandidates } from '@/composables/useLabelOverrideCandidates';
import { getAllContainers } from '@/services/container';
import { getAllTriggers } from '@/services/trigger';

vi.mock('@/services/container', () => ({ getAllContainers: vi.fn() }));
vi.mock('@/services/trigger', () => ({ getAllTriggers: vi.fn() }));

describe('useLabelOverrideCandidates mutants', () => {
  beforeEach(() => {
    vi.mocked(getAllTriggers).mockResolvedValue([]);
  });

  it('treats a container without a watcher or agent string as the empty watcher and agent', async () => {
    vi.mocked(getAllContainers).mockResolvedValue([
      { name: 'bare' },
      { name: 'with-watcher', watcher: 'local' },
    ] as never);
    const candidates = useLabelOverrideCandidates();

    await candidates.load();

    expect(
      candidates.containerNames({ agent: undefined, watcher: '', appliesTo: [] } as never),
    ).toEqual(['bare']);
    expect(
      candidates.containerNames({ agent: undefined, watcher: 'local', appliesTo: [] } as never),
    ).toEqual(['with-watcher']);
  });
});
