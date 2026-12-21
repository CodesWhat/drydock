import { mount } from '@vue/test-utils';
import { parse } from 'yaml';
import ComposeTemplates from '@/components/ComposeTemplates.vue';

function preview(wrapper: ReturnType<typeof mount>) {
  return parse(wrapper.get('[data-test="preview"]').text());
}

describe('ComposeTemplates', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('mounts without props with a local catalog and safe defaults', () => {
    const wrapper = mount(ComposeTemplates);
    expect(wrapper.findAll('option').map((option) => option.text())).toEqual([
      'Nginx',
      'Redis',
      'PostgreSQL',
    ]);
    expect(wrapper.text()).toContain('Nothing is executed or deployed.');
    expect(preview(wrapper)).toEqual({
      services: {
        nginx: {
          image: 'nginx:stable-alpine',
          restart: 'unless-stopped',
          environment: { TZ: 'UTC' },
          ports: [{ target: 80, published: '8080', host_ip: '127.0.0.1', protocol: 'tcp' }],
          volumes: [
            {
              type: 'bind',
              source: './html',
              target: '/usr/share/nginx/html',
              read_only: true,
              bind: { create_host_path: false },
            },
          ],
        },
      },
    });
    expect(wrapper.findAll('button').map((button) => button.attributes('type'))).toEqual([
      'button',
      'button',
    ]);
  });

  it('serializes edited values as data and escapes Compose interpolation', async () => {
    const wrapper = mount(ComposeTemplates);
    const value = 'false: # "quoted" ${HOME} $USER $$ <script>alert(1)</script>';
    await wrapper.get('[data-test="env-TZ"]').setValue(value);
    await wrapper.get('[data-test="host-port"]').setValue('9000');
    await wrapper.get('[data-test="container-port"]').setValue('8081');
    await wrapper.get('[data-test="volume-source"]').setValue('./data: # ${HOME}');
    await wrapper.get('[data-test="volume-target"]').setValue('/srv/$DATA');
    await wrapper.get('[data-test="read-only"]').setValue(false);
    const service = preview(wrapper).services.nginx;
    expect(service.environment.TZ).toBe(value.split('$').join('$$'));
    expect(service.ports[0]).toEqual({
      target: 8081,
      published: '9000',
      host_ip: '127.0.0.1',
      protocol: 'tcp',
    });
    expect(service.volumes[0]).toMatchObject({
      source: './data: # $${HOME}',
      target: '/srv/$$DATA',
      read_only: false,
    });
    expect(wrapper.find('script').exists()).toBe(false);
  });

  it.each(['true', 'false', 'null', '123', '', 'first\nservices:\n  injected: yes'])(
    'keeps environment value %j a string',
    async (value) => {
      const wrapper = mount(ComposeTemplates);
      await wrapper.get('[data-test="env-TZ"]').setValue(value);
      expect(preview(wrapper).services.nginx.environment.TZ).toBe(value);
      expect(Object.keys(preview(wrapper).services)).toEqual(['nginx']);
    },
  );

  it('blocks a null character in an environment value and recovers after correction', async () => {
    const wrapper = mount(ComposeTemplates);
    const field = wrapper.get('[data-test="env-TZ"]');
    const download = wrapper.get<HTMLButtonElement>('[data-test="download"]');
    expect(preview(wrapper).services.nginx.environment.TZ).toBe('UTC');

    await field.setValue('Europe\0/Paris');
    expect(wrapper.get('[role="alert"]').text()).toContain(
      'Environment values cannot contain a null character.',
    );
    expect(wrapper.find('[data-test="preview"]').exists()).toBe(false);
    expect(download.element.disabled).toBe(true);

    await field.setValue('Europe/Paris');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(preview(wrapper).services.nginx.environment.TZ).toBe('Europe/Paris');
    expect(download.element.disabled).toBe(false);
  });

  it.each(['0', '65536', '-1', '1.5', '80:90', '', ' 80', '1e3'])(
    'blocks invalid host port %j and removes stale output',
    async (value) => {
      const wrapper = mount(ComposeTemplates);
      await wrapper.get('[data-test="host-port"]').setValue(value);
      expect(wrapper.find('[data-test="preview"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="download"]').attributes('disabled')).toBeDefined();
      expect(wrapper.get('[role="alert"]').text()).toContain('Ports must');
    },
  );

  it('validates container ports and accepts boundary ports', async () => {
    const wrapper = mount(ComposeTemplates);
    await wrapper.get('[data-test="container-port"]').setValue('65536');
    expect(wrapper.find('[data-test="preview"]').exists()).toBe(false);
    await wrapper.get('[data-test="container-port"]').setValue('65535');
    await wrapper.get('[data-test="host-port"]').setValue('1');
    expect(preview(wrapper).services.nginx.ports[0]).toMatchObject({
      target: 65535,
      published: '1',
    });
  });

  it.each([
    ['volume-source', 'named-volume'],
    ['volume-source', ''],
    ['volume-source', './data\x01other'],
    ['volume-source', './data '],
    ['volume-target', 'relative'],
    ['volume-target', '/'],
  ])('blocks invalid %s path %j', async (field, value) => {
    const wrapper = mount(ComposeTemplates);
    await wrapper.get(`[data-test="${field}"]`).setValue(value);
    expect(wrapper.find('[data-test="preview"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="download"]').attributes('disabled')).toBeDefined();
  });

  it('requires a PostgreSQL password and resets edits on catalog selection', async () => {
    const wrapper = mount(ComposeTemplates);
    await wrapper.get('[data-test="catalog"]').setValue('postgres');
    expect(wrapper.find('[data-test="preview"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="env-POSTGRES_PASSWORD"]').attributes('type')).toBe('password');
    await wrapper.get('[data-test="env-POSTGRES_PASSWORD"]').setValue('   ');
    expect(wrapper.find('[data-test="preview"]').exists()).toBe(false);
    await wrapper.get('[data-test="env-POSTGRES_PASSWORD"]').setValue('a strong local password');
    expect(preview(wrapper).services.postgres.environment.POSTGRES_PASSWORD).toBe(
      'a strong local password',
    );
    await wrapper.get('[data-test="catalog"]').setValue('redis');
    expect(preview(wrapper).services.redis.volumes[0].read_only).toBe(false);
    await wrapper.get('[data-test="catalog"]').setValue('postgres');
    expect(wrapper.get<HTMLInputElement>('[data-test="env-POSTGRES_PASSWORD"]').element.value).toBe(
      '',
    );
    expect(wrapper.find('[data-test="preview"]').exists()).toBe(false);
  });

  it('resets the selected template without modifying catalog defaults', async () => {
    const wrapper = mount(ComposeTemplates);
    await wrapper.get('[data-test="env-TZ"]').setValue('Europe/Paris');
    await wrapper.get('[data-test="reset"]').trigger('click');
    expect(preview(wrapper).services.nginx.environment.TZ).toBe('UTC');
    expect(preview(mount(ComposeTemplates)).services.nginx.environment.TZ).toBe('UTC');
  });

  it('downloads exactly the preview and cleans up the URL and anchor', async () => {
    const wrapper = mount(ComposeTemplates);
    const create = vi.fn((_blob: Blob) => 'blob:compose-example');
    const revoke = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      expect(this.download).toBe('compose-nginx.yaml');
      expect(this.href).toBe('blob:compose-example');
      expect(document.body.contains(this)).toBe(true);
    });
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke });
    await wrapper.get('[data-test="download"]').trigger('click');
    const blob = create.mock.calls[0][0];
    const contents = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsText(blob);
    });
    expect(contents).toBe(`${wrapper.get('[data-test="preview"]').text()}\n`);
    expect(blob.type).toBe('application/yaml;charset=utf-8');
    expect(click).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledWith('blob:compose-example');
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('reports URL creation failure and allows a successful download retry', async () => {
    const wrapper = mount(ComposeTemplates);
    const create = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('unavailable');
      })
      .mockReturnValueOnce('blob:compose-retry');
    const revoke = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke });
    const download = wrapper.get('[data-test="download"]');

    await download.trigger('click');
    expect(wrapper.get('[role="alert"]').text()).toContain('could not be downloaded');
    expect(click).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
    expect(document.querySelector('a[download]')).toBeNull();

    await download.trigger('click');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(click).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:compose-retry');
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('reports download failures and cleans up after a failed click', async () => {
    const wrapper = mount(ComposeTemplates);
    const revoke = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:failed'), revokeObjectURL: revoke });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      throw new Error('unavailable');
    });
    await wrapper.get('[data-test="download"]').trigger('click');
    expect(wrapper.get('[role="alert"]').text()).toContain('could not be downloaded');
    expect(revoke).toHaveBeenCalledWith('blob:failed');
    expect(document.querySelector('a[download]')).toBeNull();
    await wrapper.get('[data-test="reset"]').trigger('click');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });
});
