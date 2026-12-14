import { mount } from '@vue/test-utils';
import ContainerComposeEnvTagPreview from '@/components/containers/ContainerComposeEnvTagPreview.vue';
import type { ContainerComposeEnvTagPreview as EnvTagPreview } from '@/services/preview';

function mountEnvTag(envTag: EnvTagPreview) {
  return mount(ContainerComposeEnvTagPreview, { props: { envTag } });
}

describe('ContainerComposeEnvTagPreview', () => {
  const resolved: EnvTagPreview = {
    ok: true,
    summary: 'TAG: 1.0.0 -> 1.1.0 in /stack/.env',
    variable: 'TAG',
    envFile: '/stack/.env',
    currentValue: '1.0.0',
    nextValue: '1.1.0',
    services: ['app', 'migrate'],
  };

  it('shows the change line, the affected services and the stage-only note', () => {
    const wrapper = mountEnvTag(resolved);

    expect(wrapper.get('[data-test="compose-env-tag-summary"]').text()).toBe(
      'TAG: 1.0.0 -> 1.1.0 in /stack/.env',
    );
    expect(wrapper.get('[data-test="compose-env-tag-services"]').text()).toBe('app, migrate');
    expect(wrapper.text()).toContain('Env file change:');
    expect(wrapper.text()).toContain('Services using it:');
    expect(wrapper.text()).toContain('Run docker compose up to apply.');
    expect(wrapper.find('[data-test="compose-env-tag-refusal"]').exists()).toBe(false);
  });

  it('leaves out the services line when none are listed', () => {
    const wrapper = mountEnvTag({ ...resolved, services: [] });

    expect(wrapper.find('[data-test="compose-env-tag-services"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="compose-env-tag-summary"]').exists()).toBe(true);
  });

  it('shows the reason when the env-file update is refused', () => {
    const wrapper = mountEnvTag({
      ok: false,
      code: 'env-file-outside-stack',
      reason: 'The env file /etc/x.env is outside the compose project directory /stack.',
    });

    const refusal = wrapper.get('[data-test="compose-env-tag-refusal"]');
    expect(refusal.text()).toBe(
      'The env file /etc/x.env is outside the compose project directory /stack.',
    );
    expect(refusal.attributes('data-code')).toBe('env-file-outside-stack');
    expect(wrapper.text()).toContain('Env file update refused:');
    expect(wrapper.find('[data-test="compose-env-tag-summary"]').exists()).toBe(false);
  });
});
