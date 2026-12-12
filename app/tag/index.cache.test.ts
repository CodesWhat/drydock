const { compile } = vi.hoisted(() => ({ compile: vi.fn() }));

vi.mock('re2js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('re2js')>();
  compile.mockImplementation((pattern: string) => actual.RE2JS.compile(pattern));
  return { ...actual, RE2JS: { compile } };
});

const formula = (i: number) => `^a${i}$ => x`;

// A fresh module instance per test gives each one an empty transform cache.
async function freshTransform() {
  vi.resetModules();
  const { transform } = await import('./index.js');
  compile.mockClear();
  return transform;
}

describe('transform pattern cache', () => {
  test('a formula is compiled once and then served from the cache', async () => {
    const transform = await freshTransform();
    expect(transform('^cached$ => hit', 'cached')).toBe('hit');
    expect(transform('^cached$ => hit', 'cached')).toBe('hit');
    expect(compile).toHaveBeenCalledTimes(1);
  });

  test('the cache is cleared only when it is full and a new formula arrives', async () => {
    const transform = await freshTransform();

    for (let i = 0; i < 256; i++) {
      transform(formula(i), 'zzz');
    }
    expect(compile).toHaveBeenCalledTimes(256);

    // Exactly full: every formula is still cached.
    transform(formula(0), 'zzz');
    transform(formula(255), 'zzz');
    expect(compile).toHaveBeenCalledTimes(256);

    // A new formula on a full cache clears it first.
    transform(formula(256), 'zzz');
    expect(compile).toHaveBeenCalledTimes(257);
    transform(formula(256), 'zzz');
    expect(compile).toHaveBeenCalledTimes(257);
    transform(formula(0), 'zzz');
    expect(compile).toHaveBeenCalledTimes(258);
  });
});
