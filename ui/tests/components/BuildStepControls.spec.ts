import { enableAutoUnmount } from '@vue/test-utils';
import BuildSteps from '@/components/builds/BuildSteps.vue';
import type { StepSection } from '@/utils/build-rows';
import { makeStep } from '../helpers/builds';
import { mountWithPlugins } from '../helpers/mount';

enableAutoUnmount(afterEach);

const now = Date.parse('2026-01-01T00:00:11.000Z');

function stepSections(): StepSection[] {
  return [
    {
      title: null,
      key: 'setup',
      count: 2,
      cached: 0,
      state: 'done',
      rows: [
        {
          key: 'git-setup',
          kind: 'setup',
          repository: true,
          steps: [makeStep({ id: 'git-setup' })],
        },
        {
          key: 'file-setup',
          kind: 'setup',
          repository: false,
          steps: [makeStep({ id: 'file-setup' })],
        },
      ],
    },
    {
      title: 'Compile',
      key: 'compile',
      count: 3,
      cached: 2,
      state: 'done',
      rows: [
        {
          key: 'cached-fold',
          kind: 'step',
          steps: [
            makeStep({ id: 'cached-a', name: '[compile 1/3] RUN cache-a', state: 'cached' }),
            makeStep({ id: 'cached-b', name: '[compile 2/3] RUN cache-b', state: 'cached' }),
          ],
        },
        {
          key: 'done',
          kind: 'step',
          steps: [makeStep({ id: 'done', name: '[compile 3/3] RUN compile' })],
        },
      ],
    },
    {
      title: 'Package',
      key: 'package',
      count: 2,
      cached: 0,
      state: 'running',
      rows: [
        {
          key: 'running',
          kind: 'step',
          steps: [
            makeStep({
              id: 'running',
              name: '[1/2] RUN package',
              state: 'running',
              finishedAt: null,
            }),
          ],
        },
        {
          key: 'failed',
          kind: 'step',
          steps: [
            makeStep({
              id: 'failed',
              name: '[2/2] RUN failed',
              state: 'failed',
              startedAt: null,
              finishedAt: null,
            }),
          ],
        },
      ],
    },
    {
      title: 'Deploy',
      key: 'deploy',
      count: 1,
      cached: 0,
      state: 'pending',
      rows: [
        {
          key: 'pending',
          kind: 'step',
          steps: [
            makeStep({
              id: 'pending',
              name: '[1/1] COPY artifact',
              state: 'pending',
              startedAt: null,
              finishedAt: null,
            }),
          ],
        },
      ],
    },
    {
      title: null,
      key: 'save',
      count: 1,
      cached: 0,
      state: 'cached',
      rows: [
        {
          key: 'save-image',
          kind: 'save',
          state: 'cached',
          steps: [makeStep({ id: 'save-image', state: 'cached' })],
        },
      ],
    },
  ];
}

describe('BuildSteps', () => {
  it('opens the active stage, unfolds cached runs, and selects steps with the keyboard', async () => {
    const wrapper = mountWithPlugins(BuildSteps, {
      attachTo: document.body,
      props: {
        sections: stepSections(),
        selected: 'running',
        now,
        finished: false,
        matches: { 'cached-a': 2, 'cached-b': 1 },
      },
    });
    const stages = wrapper.findAll('[data-test="step-section"]');
    expect(stages.map((element) => element.attributes('aria-expanded'))).toEqual([
      'false',
      'true',
      'true',
    ]);
    expect(stages[0]?.text()).toContain('cached: 2');
    expect(stages[2]?.text()).toContain('Steps: 1');
    expect(wrapper.text()).toContain('Get the repository');
    expect(wrapper.text()).toContain('Load files');
    expect(wrapper.text()).toContain('Save image');
    expect(wrapper.get('[aria-current="step"]').text()).toContain('RUN package');
    expect(wrapper.get('[aria-current="step"]').text()).toContain('11 s');

    await stages[0]?.trigger('click');
    const fold = wrapper
      .findAll('[data-step]')
      .find((element) => element.text().includes('Cached steps: 2'));
    expect(fold?.text()).toContain('Matches: 3');
    await fold?.trigger('click');
    expect(wrapper.emitted('select')).toBeUndefined();
    const first = wrapper
      .findAll('[data-step]')
      .find((element) => element.text().includes('RUN cache-a'));
    const second = wrapper
      .findAll('[data-step]')
      .find((element) => element.text().includes('RUN cache-b'));
    expect(first?.text()).toContain('Matches: 2');
    await first?.trigger('keydown', { key: 'ArrowDown' });
    expect(document.activeElement).toBe(second?.element);
    expect(wrapper.emitted('select')).toEqual([['cached-b']]);
    await second?.trigger('keydown', { key: 'ArrowUp' });
    expect(document.activeElement).toBe(first?.element);
    expect(wrapper.emitted('select')).toEqual([['cached-b'], ['cached-a']]);
    await stages[0]?.trigger('click');
    expect(stages[0]?.attributes('aria-expanded')).toBe('false');
  });

  it('opens a completed stage for a selected folded step and renders its inline output', async () => {
    const wrapper = mountWithPlugins(BuildSteps, {
      props: {
        sections: stepSections(),
        selected: 'cached-b',
        now,
        finished: true,
        accordion: true,
      },
      slots: { output: '<p data-test="slot-output">{{ params.row.key }}</p>' },
    });
    const stages = wrapper.findAll('[data-test="step-section"]');
    expect(stages[0]?.attributes('aria-expanded')).toBe('true');
    expect(stages[2]?.text()).toContain('not run');
    expect(wrapper.get('[aria-current="step"]').text()).toContain('RUN cache-b');
    expect(wrapper.get('[data-test="slot-output"]').text()).toBe('cached-b');
    await wrapper.setProps({ selected: 'done' });
    expect(wrapper.get('[aria-current="step"]').text()).toContain('RUN compile');
    expect(wrapper.get('[data-test="slot-output"]').text()).toBe('done');

    await wrapper.setProps({ selected: 'save-image', accordion: false });
    expect(wrapper.find('[data-test="slot-output"]').exists()).toBe(false);
    const allSteps = wrapper.findAll('[data-step]');
    await allSteps[0]?.trigger('keydown', { key: 'ArrowUp' });
    await allSteps.at(-1)?.trigger('keydown', { key: 'ArrowDown' });
    expect(wrapper.emitted('select')).toBeUndefined();
  });
});
