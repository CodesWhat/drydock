import { defineComponent, h } from 'vue';
import { useInstallPrompt } from '@/composables/useInstallPrompt';
import { mountWithPlugins } from '../helpers/mount';

describe('useInstallPrompt mutants', () => {
  it('stops listening for appinstalled after unmount', () => {
    let prompt!: ReturnType<typeof useInstallPrompt>;
    const Host = defineComponent({
      setup() {
        prompt = useInstallPrompt();
        return () => h('div');
      },
    });
    const wrapper = mountWithPlugins(Host);

    window.dispatchEvent(new Event('beforeinstallprompt', { cancelable: true }));
    expect(prompt.available.value).toBe(true);

    wrapper.unmount();
    window.dispatchEvent(new Event('appinstalled'));

    expect(prompt.available.value).toBe(true);
  });
});
