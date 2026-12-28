import ApiOperationDetail from '@/components/ApiOperationDetail.vue';
import { type ApiOperation, listOperations } from '@/utils/openapi-explorer';
import { mountWithPlugins } from '../helpers/mount';
import { makeOpenApiFixture } from '../helpers/openapi-fixture';

const { mockCopy, clipboardState } = vi.hoisted(() => ({
  mockCopy: vi.fn(),
  clipboardState: { copied: '', failed: '' },
}));

vi.mock('@/composables/useClipboard', () => ({
  useClipboard: () => ({
    copyToClipboard: mockCopy,
    isCopied: (key: string) => clipboardState.copied === key,
    isFailed: (key: string) => clipboardState.failed === key,
  }),
}));

const doc = makeOpenApiFixture();

function operation(key: string): ApiOperation {
  const found = listOperations(doc).find((candidate) => candidate.key === key);
  if (!found) {
    throw new Error(`no operation ${key}`);
  }
  return found;
}

function mountDetail(key: string) {
  return mountWithPlugins(ApiOperationDetail, { props: { doc, operation: operation(key) } });
}

describe('ApiOperationDetail', () => {
  beforeEach(() => {
    mockCopy.mockReset();
    clipboardState.copied = '';
    clipboardState.failed = '';
  });

  it('shows the method, path, summary, operation id and the server annotations', () => {
    const wrapper = mountDetail('GET /api/v1/app');

    expect(wrapper.get('[data-testid="operation-method"]').text()).toBe('GET');
    expect(wrapper.get('[data-testid="operation-path"]').text()).toBe('/api/v1/app');
    expect(wrapper.text()).toContain('Get application information');
    expect(wrapper.text()).toContain('getAppInfo');
    expect(wrapper.get('[data-testid="operation-scope"]').text()).toBe('Scope: read');
    expect(wrapper.get('[data-testid="operation-min-role"]').text()).toBe('Minimum role: viewer');
  });

  it('renders the description as plain text with its whitespace, never as HTML', () => {
    const wrapper = mountDetail('GET /api/v1/app');
    const description = wrapper.get('[data-testid="operation-description"]');

    expect(description.classes()).toContain('whitespace-pre-wrap');
    expect(description.text()).toContain('<b>not html</b>');
    expect(description.find('b').exists()).toBe(false);
    expect(description.element.textContent).toContain('\n\n  Indented');
  });

  it('leaves out the sections an operation does not have', () => {
    const wrapper = mountDetail('DELETE /api/v1/containers/{id}');

    expect(wrapper.find('[data-testid="operation-parameters"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="operation-request-body"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="operation-scope"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="operation-min-role"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Deprecated');

    const bare = mountDetail('GET /api/v1/app');
    expect(bare.find('[data-testid="operation-parameters"]').exists()).toBe(false);
    expect(bare.text()).not.toContain('Deprecated');
  });

  it('lists the parameters with their location, type, required flag and values', () => {
    const rows = mountDetail('GET /api/v1/containers/{id}').findAll(
      '[data-testid="operation-parameters"] .dd-data-table-row',
    );
    expect(rows.map((row) => row.findAll('td').map((cell) => cell.text().split('\n')[0]))).toEqual([
      ['id', 'path', 'string', 'Yes', 'Container identifier'],
      ['include', 'query', 'array<string>', 'No', ''],
      ['X-Trace', 'header', 'string', 'Yes', ''],
    ]);

    const enumRow = mountDetail('GET /api/v1/containers').findAll(
      '[data-testid="operation-parameters"] .dd-data-table-row',
    )[0];
    expect(enumRow.text()).toContain('running');
    expect(enumRow.text()).toContain('exited');
  });

  it('shows the request body content type, whether it is required and its schema', () => {
    const body = mountDetail('POST /api/v1/containers').get(
      '[data-testid="operation-request-body"]',
    );

    expect(body.text()).toContain('application/json');
    expect(body.text()).toContain('The container to create');
    expect(body.text()).toContain('required');
    expect(body.findAll('[data-testid="schema-node"]')).toHaveLength(3);
    expect(body.text()).toContain('name');
    expect(body.text()).toContain('count');
  });

  it('shows a body that is optional and has no description or schema', () => {
    const custom = {
      ...doc,
      paths: {
        '/x': {
          post: { requestBody: { content: { 'application/json': {} } }, responses: {} },
        },
      },
    };
    const wrapper = mountWithPlugins(ApiOperationDetail, {
      props: {
        doc: custom,
        operation: listOperations(custom).find((o) => o.key === 'POST /x') as ApiOperation,
      },
    });

    const body = wrapper.get('[data-testid="operation-request-body"]');
    expect(body.text()).toContain('application/json');
    expect(body.text()).not.toContain('required');
    expect(body.find('[data-testid="schema-node"]').exists()).toBe(false);
  });

  it('lists responses by status with the ErrorResponse code values visible', () => {
    const wrapper = mountDetail('GET /api/v1/app');
    const responses = wrapper.findAll('[data-testid="operation-response"]');

    expect(
      responses.map((response) => response.get('[data-testid="response-status"]').text()),
    ).toEqual(['200', '401']);
    expect(responses[0].text()).toContain('Application metadata');
    expect(responses[0].text()).toContain('application/json');
    expect(responses[1].get('[data-testid="schema-enum"]').text()).toContain('bad-request');
    expect(responses[1].get('[data-testid="schema-enum"]').text()).toContain('rate-limited');
  });

  it('shows a response with no content as a status and description only', () => {
    const response = mountDetail('DELETE /api/v1/containers/{id}').get(
      '[data-testid="operation-response"]',
    );

    expect(response.text()).toContain('Deleted');
    expect(response.find('[data-testid="schema-node"]').exists()).toBe(false);
  });

  it('shows no responses section for an operation with none', () => {
    const custom = { ...doc, paths: { '/x': { get: {} } } };
    const wrapper = mountWithPlugins(ApiOperationDetail, {
      props: { doc: custom, operation: listOperations(custom)[0] },
    });

    expect(wrapper.find('[data-testid="operation-responses"]').exists()).toBe(false);
  });

  it('shows a curl example against the current origin with a placeholder key', () => {
    const curl = mountDetail('GET /api/v1/app').get('[data-testid="curl-command"]').text();

    expect(curl).toContain(`curl '${globalThis.location.origin}/api/v1/app'`);
    expect(curl).toContain('Authorization: Bearer ddk_<your-api-key>');
  });

  it('copies the curl command, and reports the outcome on the button', async () => {
    const wrapper = mountDetail('GET /api/v1/app');
    const button = wrapper.get('[data-testid="curl-copy"]');

    expect(button.text()).toBe('Copy');
    await button.trigger('click');
    expect(mockCopy).toHaveBeenCalledWith(
      wrapper.get('[data-testid="curl-command"]').text(),
      'api-explorer-curl',
    );

    clipboardState.copied = 'api-explorer-curl';
    expect(mountDetail('GET /api/v1/app').get('[data-testid="curl-copy"]').text()).toBe('Copied');

    clipboardState.copied = '';
    clipboardState.failed = 'api-explorer-curl';
    expect(mountDetail('GET /api/v1/app').get('[data-testid="curl-copy"]').text()).toBe(
      'Copy failed',
    );
  });

  it('offers try-it on a GET and never on a POST or DELETE', () => {
    expect(mountDetail('GET /api/v1/app').find('[data-testid="try-it-send"]').exists()).toBe(true);
    expect(
      mountDetail('POST /api/v1/containers').find('[data-testid="try-it-send"]').exists(),
    ).toBe(false);
    expect(mountDetail('POST /api/v1/containers').find('[data-testid="api-try-it"]').exists()).toBe(
      false,
    );
    expect(
      mountDetail('DELETE /api/v1/containers/{id}').find('[data-testid="api-try-it"]').exists(),
    ).toBe(false);
  });
});
