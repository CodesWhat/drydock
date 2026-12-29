import { flushPromises } from '@vue/test-utils';
import ApiTryIt from '@/components/ApiTryIt.vue';
import { sendTryItRequest } from '@/services/openapi';
import { type ApiOperation, listOperations } from '@/utils/openapi-explorer';
import { mountWithPlugins } from '../helpers/mount';
import { makeOpenApiFixture } from '../helpers/openapi-fixture';

vi.mock('@/services/openapi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/openapi')>()),
  sendTryItRequest: vi.fn(),
}));

const mockSend = sendTryItRequest as ReturnType<typeof vi.fn>;

function operation(key: string): ApiOperation {
  const found = listOperations(makeOpenApiFixture()).find((candidate) => candidate.key === key);
  if (!found) {
    throw new Error(`no operation ${key}`);
  }
  return found;
}

function mountTryIt(key: string) {
  return mountWithPlugins(ApiTryIt, { props: { operation: operation(key) } });
}

describe('ApiTryIt', () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  it('renders no try-it for a POST, a DELETE or an event stream', () => {
    for (const key of [
      'POST /api/v1/containers',
      'DELETE /api/v1/containers/{id}',
      'GET /api/v1/events',
    ]) {
      const wrapper = mountTryIt(key);
      expect(wrapper.find('[data-testid="api-try-it"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="try-it-send"]').exists()).toBe(false);
    }
  });

  it('sends a GET with no parameters and shows the status and pretty body', async () => {
    mockSend.mockResolvedValue({
      status: 200,
      statusText: 'OK',
      ok: true,
      body: '{\n  "name": "drydock"\n}',
      truncated: false,
    });
    const wrapper = mountTryIt('GET /api/v1/app');

    expect(wrapper.get('[data-testid="try-it-request"]').text()).toBe('GET /api/v1/app');
    await wrapper.get('form').trigger('submit');
    await flushPromises();

    expect(mockSend).toHaveBeenCalledWith('/api/v1/app');
    expect(wrapper.get('[data-testid="try-it-status"]').text()).toBe('200 OK');
    expect(wrapper.get('[data-testid="try-it-body"]').text()).toContain('"name": "drydock"');
    expect(wrapper.text()).not.toContain('cut for display');
  });

  it('mentions a truncated body', async () => {
    mockSend.mockResolvedValue({
      status: 200,
      statusText: 'OK',
      ok: true,
      body: 'x',
      truncated: true,
    });
    const wrapper = mountTryIt('GET /api/v1/app');

    await wrapper.get('form').trigger('submit');
    await flushPromises();

    expect(wrapper.text()).toContain('Response cut for display.');
  });

  it('holds Send back until the required parameters are filled, and sends them', async () => {
    mockSend.mockResolvedValue({
      status: 404,
      statusText: 'Not Found',
      ok: false,
      body: '{}',
      truncated: false,
    });
    const wrapper = mountTryIt('GET /api/v1/containers/{id}');

    const send = wrapper.get('[data-testid="try-it-send"]');
    expect(send.attributes('disabled')).toBeDefined();
    expect(wrapper.findAll('input')).toHaveLength(2);

    await wrapper.get('[data-testid="try-it-input-path:id"]').setValue('web 1');
    await wrapper.get('[data-testid="try-it-input-query:include"]').setValue('stats');
    expect(send.attributes('disabled')).toBeUndefined();
    expect(wrapper.get('[data-testid="try-it-request"]').text()).toBe(
      'GET /api/v1/containers/web%201?include=stats',
    );

    await wrapper.get('form').trigger('submit');
    await flushPromises();

    expect(mockSend).toHaveBeenCalledWith('/api/v1/containers/web%201?include=stats');
    expect(wrapper.get('[data-testid="try-it-status"]').text()).toBe('404 Not Found');
  });

  it('does not send while a required parameter is missing', async () => {
    const wrapper = mountTryIt('GET /api/v1/containers');

    await wrapper.get('form').trigger('submit');

    expect(mockSend).not.toHaveBeenCalled();
  });

  it('shows the error when the request fails, and clears it on the next success', async () => {
    mockSend.mockRejectedValueOnce(new Error('Network down'));
    const wrapper = mountTryIt('GET /api/v1/app');

    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.get('[data-testid="try-it-error"]').text()).toBe('Network down');
    expect(wrapper.find('[data-testid="try-it-result"]').exists()).toBe(false);

    mockSend.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      ok: true,
      body: '{}',
      truncated: false,
    });
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.find('[data-testid="try-it-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="try-it-result"]').exists()).toBe(true);
  });

  it('falls back to a generic message for an error with no text', async () => {
    mockSend.mockRejectedValueOnce(undefined);
    const wrapper = mountTryIt('GET /api/v1/app');

    await wrapper.get('form').trigger('submit');
    await flushPromises();

    expect(wrapper.get('[data-testid="try-it-error"]').text()).toBe('The request failed');
  });

  it('ignores a second submit while a request is in flight', async () => {
    let finish!: (value: unknown) => void;
    mockSend.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const wrapper = mountTryIt('GET /api/v1/app');

    await wrapper.get('form').trigger('submit');
    expect(wrapper.get('[data-testid="try-it-send"]').text()).toBe('Sending…');
    await wrapper.get('form').trigger('submit');
    expect(mockSend).toHaveBeenCalledTimes(1);

    finish({ status: 200, statusText: 'OK', ok: true, body: '{}', truncated: false });
    await flushPromises();
    expect(wrapper.get('[data-testid="try-it-send"]').text()).toBe('Send request');
  });
});
