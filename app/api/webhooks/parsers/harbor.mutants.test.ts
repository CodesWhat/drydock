import { parseHarborWebhookPayload } from './harbor.js';

describe('parseHarborWebhookPayload acceptance rules', () => {
  test.each([
    ['null', null],
    ['a string', 'x'],
    ['an array', [{ event_data: { resources: [{ tag: '1', repository: 'a/b' }] } }]],
    ['no event_data', { type: 'PUSH_ARTIFACT' }],
    ['array event_data', { event_data: [] }],
  ])('rejects %s', (_label, payload) => {
    expect(parseHarborWebhookPayload(payload)).toStrictEqual([]);
  });

  test('returns nothing when resources is missing or not an array', () => {
    expect(
      parseHarborWebhookPayload({ event_data: { repository: { repo_full_name: 'p/a' } } }),
    ).toStrictEqual([]);
    expect(
      parseHarborWebhookPayload({
        event_data: {
          repository: { repo_full_name: 'p/a' },
          resources: { tag: '1' },
        },
      }),
    ).toStrictEqual([]);
  });

  test('skips null, primitive and tagless resources but keeps tagged ones in order', () => {
    expect(
      parseHarborWebhookPayload({
        event_data: {
          repository: { repo_full_name: 'p/a' },
          resources: [
            null,
            0,
            'x',
            true,
            {},
            { tag: '   ' },
            { tag: 5 },
            { tag: '1' },
            { tag: '2' },
          ],
        },
      }),
    ).toStrictEqual([
      { image: 'p/a', tag: '1' },
      { image: 'p/a', tag: '2' },
    ]);
  });

  test('keeps array resource entries out', () => {
    expect(
      parseHarborWebhookPayload({
        event_data: { repository: { repo_full_name: 'p/a' }, resources: [[{ tag: '1' }]] },
      }),
    ).toStrictEqual([]);
  });

  test('trims the tag and the repo_full_name', () => {
    expect(
      parseHarborWebhookPayload({
        event_data: {
          repository: { repo_full_name: '  p/a  ' },
          resources: [{ tag: ' 1.0 ' }],
        },
      }),
    ).toStrictEqual([{ image: 'p/a', tag: '1.0' }]);
  });

  test('repo_full_name wins over resource_url and resource.repository', () => {
    expect(
      parseHarborWebhookPayload({
        event_data: {
          repository: { repo_full_name: 'p/a' },
          resources: [{ tag: '1', resource_url: 'h.example/x/y:1', repository: 'z' }],
        },
      }),
    ).toStrictEqual([{ image: 'p/a', tag: '1' }]);
  });

  test('without repo_full_name, resource_url wins over resource.repository', () => {
    expect(
      parseHarborWebhookPayload({
        event_data: {
          resources: [{ tag: '1', resource_url: 'h.example/x/y:1', repository: 'z' }],
        },
      }),
    ).toStrictEqual([{ image: 'x/y', tag: '1' }]);
  });

  test('falls back to resource.repository when there is no usable url', () => {
    expect(
      parseHarborWebhookPayload({
        event_data: {
          repository: 'not-a-record',
          resources: [
            { tag: '1', repository: ' team/svc ' },
            { tag: '2', resource_url: 'https://host.example/', repository: 'other/svc' },
          ],
        },
      }),
    ).toStrictEqual([
      { image: 'team/svc', tag: '1' },
      { image: 'other/svc', tag: '2' },
    ]);
  });

  test('a blank repo_full_name does not count as an image', () => {
    expect(
      parseHarborWebhookPayload({
        event_data: {
          repository: { repo_full_name: '   ' },
          resources: [{ tag: '1' }],
        },
      }),
    ).toStrictEqual([]);
  });
});
