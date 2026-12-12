import {
  getLabelOverrides,
  type LabelOverrideHttpError,
  patchLabelOverrides,
  resetLabelOverrides,
} from '@/services/label-override';

function failure(status: number, body: unknown) {
  return { ok: false, status, json: async () => body } as unknown as Response;
}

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

async function failedError(body: unknown): Promise<LabelOverrideHttpError> {
  vi.mocked(fetch).mockResolvedValue(failure(422, body));
  return (await getLabelOverrides('c1').catch((error: unknown) => error)) as LabelOverrideHttpError;
}

describe('label override service mutant guards', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps only well formed field errors', async () => {
    const error = await failedError({
      errors: [
        null,
        'text',
        ['array'],
        { field: 'a' },
        { code: 'x' },
        { field: 1, code: 'x' },
        { field: 'a', code: 2 },
        { field: 'ok', code: 'bad' },
        { field: 'list', code: 'dup', entries: ['x', 3, 'y'] },
      ],
    });

    expect(error.errors).toStrictEqual([
      { field: 'ok', code: 'bad' },
      { field: 'list', code: 'dup', entries: ['x', 'y'] },
    ]);
  });

  it('keeps only string members of a cycle and leaves it unset otherwise', async () => {
    const withCycle = await failedError({ cycle: ['a', 5, 'b', null] });
    expect(withCycle.cycle).toStrictEqual(['a', 'b']);

    const withoutCycle = await failedError({});
    expect(withoutCycle.cycle).toBeUndefined();
    expect(withoutCycle.errors).toStrictEqual([]);
  });

  it('names the label overrides endpoint when a success body is not valid JSON', async () => {
    vi.mocked(fetch).mockResolvedValue(brokenJson());
    await expect(getLabelOverrides('c1')).rejects.toThrow('Label overrides returned invalid JSON.');

    vi.mocked(fetch).mockResolvedValue(brokenJson());
    await expect(
      patchLabelOverrides('c1', { revision: 1, overrideId: null, changes: [] }),
    ).rejects.toThrow('Label overrides returned invalid JSON.');

    vi.mocked(fetch).mockResolvedValue(brokenJson());
    await expect(resetLabelOverrides('c1', 1, null)).rejects.toThrow(
      'Label overrides returned invalid JSON.',
    );
  });
});
