import Quay from './Quay.js';

const IMAGE = { name: 'test/image', registry: { url: 'https://quay.io/v2' } };

function build(configuration: Record<string, unknown>) {
  const quay = new Quay();
  quay.configuration = configuration as never;
  return quay;
}

async function requestedUrl(link: string): Promise<string> {
  const quay = build({});
  quay.callRegistry = vi.fn().mockResolvedValue({ data: { tags: [] } });
  await quay.getTagsPage(IMAGE, 'sometag', link);
  return (quay.callRegistry as ReturnType<typeof vi.fn>).mock.calls[0][0].url;
}

describe('getTagsPage cursor encoding', () => {
  test('percent-encodes raw reserved characters and keeps existing escapes', async () => {
    await expect(requestedUrl('/v2/test/image/tags/list?next_page=a b%2Fc')).resolves.toBe(
      'https://quay.io/v2/test/image/tags/list?n=1000&next_page=a%20b%2Fc',
    );
  });

  test('encodes a multi-byte character as one UTF-8 sequence', async () => {
    await expect(requestedUrl('/v2/test/image/tags/list?next_page=a😀b')).resolves.toBe(
      'https://quay.io/v2/test/image/tags/list?n=1000&next_page=a%F0%9F%98%80b',
    );
  });

  test('applies the same encoding to the last cursor', async () => {
    await expect(requestedUrl('/v2/test/image/tags/list?last=x y😀%41')).resolves.toBe(
      'https://quay.io/v2/test/image/tags/list?n=1000&last=x%20y%F0%9F%98%80%41',
    );
  });

  test('encodes a percent sign that does not start an escape', async () => {
    await expect(requestedUrl('/v2/test/image/tags/list?next_page=100%zz')).resolves.toBe(
      'https://quay.io/v2/test/image/tags/list?n=1000&next_page=100%25zz',
    );
  });
});

describe('credentials need both a namespace and an account', () => {
  test.each([
    ['only a namespace', { namespace: 'namespace', token: 'secret' }],
    ['only an account', { account: 'account', token: 'secret' }],
  ])('%s yields no credentials', async (_label, configuration) => {
    const quay = build(configuration);

    expect(quay.getAuthCredentials()).toBeUndefined();
    await expect(quay.getAuthPull()).resolves.toBeUndefined();
  });
});
