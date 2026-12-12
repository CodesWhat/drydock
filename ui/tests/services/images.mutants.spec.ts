import { getImages, getPrunePreview, pruneImages } from '@/services/images';

function brokenJson() {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => {
      throw new SyntaxError('bad json');
    },
  } as unknown as Response;
}

describe('images service mutant guards', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('names the images endpoint when a success body is not valid JSON', async () => {
    vi.mocked(fetch).mockResolvedValue(brokenJson());

    await expect(getImages()).rejects.toThrow('Images API returned invalid JSON.');
  });

  it('names the prune preview endpoint when a success body is not valid JSON', async () => {
    vi.mocked(fetch).mockResolvedValue(brokenJson());

    await expect(getPrunePreview({ host: 'h', mode: 'dangling' })).rejects.toThrow(
      'Image prune preview API returned invalid JSON.',
    );
  });

  it('names the prune endpoint when a success body is not valid JSON', async () => {
    vi.mocked(fetch).mockResolvedValue(brokenJson());

    await expect(pruneImages({ host: 'h', mode: 'dangling' })).rejects.toThrow(
      'Image prune API returned invalid JSON.',
    );
  });
});
