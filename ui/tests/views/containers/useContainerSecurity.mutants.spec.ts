import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { useContainerSecurity } from '@/views/containers/useContainerSecurity';

const mocks = vi.hoisted(() => ({
  getContainerSbom: vi.fn(),
  getContainerVulnerabilities: vi.fn(),
}));

vi.mock('@/services/container', () => ({
  getContainerSbom: mocks.getContainerSbom,
  getContainerVulnerabilities: mocks.getContainerVulnerabilities,
}));

const mountedWrappers: VueWrapper[] = [];

async function mountSecurity(
  options: { id?: string; meta?: Record<string, unknown> | undefined } = {},
) {
  const selectedContainerId = ref<string | undefined>(options.id);
  const selectedContainerMeta = ref<Record<string, unknown> | undefined>(options.meta);
  let composable!: ReturnType<typeof useContainerSecurity>;
  const wrapper = mount(
    defineComponent({
      setup() {
        composable = useContainerSecurity({
          selectedContainerId,
          selectedContainerMeta,
          sbomEnabled: ref(true),
        });
        return () => h('div');
      },
    }),
  );
  mountedWrappers.push(wrapper);
  await flushPromises();
  return { composable, selectedContainerId, selectedContainerMeta };
}

function withLabels(labels: unknown) {
  return mountSecurity({ meta: { labels } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useContainerSecurity mutation pins', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getContainerVulnerabilities.mockResolvedValue({ summary: {}, vulnerabilities: [] });
    mocks.getContainerSbom.mockResolvedValue({ generatedAt: 'now', document: { components: [] } });
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) {
      wrapper.unmount();
    }
  });

  describe('runtime origins', () => {
    it('trims and lower-cases origin values', async () => {
      const { composable } = await withLabels({
        'dd.runtime.entrypoint.origin': '  EXPLICIT ',
        'dd.runtime.cmd.origin': ' Inherited\n',
      });
      expect(composable.selectedRuntimeOrigins.value).toEqual({
        entrypoint: 'explicit',
        cmd: 'inherited',
      });
    });

    it('reads the legacy cmd origin label when the dd label is absent', async () => {
      const { composable } = await withLabels({ 'wud.runtime.cmd.origin': 'explicit' });
      expect(composable.selectedRuntimeOrigins.value.cmd).toBe('explicit');
    });

    it('treats null labels as unset instead of throwing', async () => {
      const { composable } = await withLabels(null);
      expect(composable.selectedRuntimeOrigins.value).toEqual({
        entrypoint: 'unknown',
        cmd: 'unknown',
      });
      expect(composable.selectedLifecycleHooks.value.preUpdate).toBeUndefined();
      expect(composable.selectedAutoRollbackConfig.value.enabledLabel).toBe('Disabled (default)');
    });
  });

  describe('lifecycle hook labels', () => {
    it('falls back to the legacy label when the dd value is null', async () => {
      const { composable } = await withLabels({
        'dd.hook.pre': null,
        'wud.hook.pre': 'legacy-pre',
      });
      expect(composable.selectedLifecycleHooks.value.preUpdate).toBe('legacy-pre');
    });

    it('treats a null legacy value as unset', async () => {
      const { composable } = await withLabels({ 'wud.hook.post': null });
      expect(composable.selectedLifecycleHooks.value.postUpdate).toBeUndefined();
    });

    it.each(['true', '1', 'yes', 'on', 'TRUE', ' Yes '])(
      'reads pre-abort %j as abort',
      async (value) => {
        const { composable } = await withLabels({ 'dd.hook.pre.abort': value });
        expect(composable.selectedLifecycleHooks.value.preAbortBehavior).toBe(
          'Abort update on pre-hook failure',
        );
      },
    );

    it.each(['false', '0', 'no', 'off', 'FALSE', ' Off '])(
      'reads pre-abort %j as continue',
      async (value) => {
        const { composable } = await withLabels({ 'dd.hook.pre.abort': value });
        expect(composable.selectedLifecycleHooks.value.preAbortBehavior).toBe(
          'Continue update on pre-hook failure',
        );
      },
    );

    it('leaves pre-abort unset for an unrecognised value', async () => {
      const { composable } = await withLabels({ 'dd.hook.pre.abort': 'maybe' });
      expect(composable.selectedLifecycleHooks.value.preAbortBehavior).toBeUndefined();
    });

    it('reads the legacy timeout and pre-abort labels', async () => {
      const { composable } = await withLabels({
        'wud.hook.timeout': '1500',
        'wud.hook.pre.abort': 'true',
      });
      expect(composable.selectedLifecycleHooks.value.timeoutLabel).toBe('1500ms');
      expect(composable.selectedLifecycleHooks.value.preAbortBehavior).toBe(
        'Abort update on pre-hook failure',
      );
    });

    it.each(['0', '-5', 'abc'])('uses the default hook timeout for %j', async (value) => {
      const { composable } = await withLabels({ 'dd.hook.timeout': value });
      expect(composable.selectedLifecycleHooks.value.timeoutLabel).toBe('60000ms (default)');
    });
  });

  describe('auto-rollback labels', () => {
    it('reads the legacy enable label', async () => {
      const on = await withLabels({ 'wud.rollback.auto': 'true' });
      expect(on.composable.selectedAutoRollbackConfig.value.enabledLabel).toBe('Enabled');
      const off = await withLabels({ 'wud.rollback.auto': 'off' });
      expect(off.composable.selectedAutoRollbackConfig.value.enabledLabel).toBe('Disabled');
    });

    it('uses a positive window and interval as given', async () => {
      const { composable } = await withLabels({
        'dd.rollback.window': '120000',
        'dd.rollback.interval': '2500',
      });
      expect(composable.selectedAutoRollbackConfig.value.windowLabel).toBe('120000ms');
      expect(composable.selectedAutoRollbackConfig.value.intervalLabel).toBe('2500ms');
    });

    it.each(['0', '-1', 'abc'])(
      'falls back to defaults for window and interval %j',
      async (value) => {
        const { composable } = await withLabels({
          'dd.rollback.window': value,
          'dd.rollback.interval': value,
        });
        expect(composable.selectedAutoRollbackConfig.value.windowLabel).toBe('300000ms');
        expect(composable.selectedAutoRollbackConfig.value.intervalLabel).toBe('10000ms');
      },
    );
  });

  describe('compose paths', () => {
    it('trims array entries and drops blank and non-string ones', async () => {
      const { composable } = await mountSecurity({
        meta: { composePaths: [' /a.yml ', '', '   ', 42, null, '/b.yml'] },
      });
      expect(composable.selectedComposePaths.value).toEqual(['/a.yml', '/b.yml']);
    });

    it('parses a JSON array that has surrounding whitespace', async () => {
      const { composable } = await mountSecurity({ meta: { composePaths: '  ["/p.yml"]  ' } });
      expect(composable.selectedComposePaths.value).toEqual(['/p.yml']);
    });

    it('splits delimited strings, trimming entries and skipping blanks', async () => {
      const { composable } = await mountSecurity({
        meta: { composePaths: ' /a.yml ,\n , /b.yml ' },
      });
      expect(composable.selectedComposePaths.value).toEqual(['/a.yml', '/b.yml']);
    });

    it.each([
      'com.docker.compose.project.config_files',
      'dd.compose.files',
      'wud.compose.files',
      'dd.compose.file',
      'wud.compose.file',
    ])('reads compose paths from the %s label', async (key) => {
      const { composable } = await withLabels({ [key]: '/stack/compose.yml' });
      expect(composable.selectedComposePaths.value).toEqual(['/stack/compose.yml']);
    });
  });

  describe('SBOM and image metadata projections', () => {
    it('has no component count before any SBOM is loaded', async () => {
      const { composable } = await mountSecurity();
      expect(composable.sbomDocument.value).toBeUndefined();
      expect(composable.sbomComponentCount.value).toBeUndefined();
    });

    it('has no component count when the SBOM result carries no document', async () => {
      mocks.getContainerSbom.mockResolvedValue({ generatedAt: '2026-03-05T10:00:00.000Z' });
      const { composable } = await mountSecurity({ id: 'c1' });
      expect(composable.sbomGeneratedAt.value).toBe('2026-03-05T10:00:00.000Z');
      expect(composable.sbomComponentCount.value).toBeUndefined();
    });

    it('ignores a non-string digest', async () => {
      const { composable } = await mountSecurity({
        meta: { image: { digest: { value: 123 } } },
      });
      expect(composable.selectedImageMetadata.value.digest).toBeUndefined();
      const repoOnly = await mountSecurity({
        meta: { image: { digest: { value: '', repo: 456 } } },
      });
      expect(repoOnly.composable.selectedImageMetadata.value.digest).toBeUndefined();
    });
  });

  describe('vulnerability package names', () => {
    it('prefers packageName, then package, then the unknown label', async () => {
      const { composable } = await mountSecurity();
      expect(composable.getVulnerabilityPackage({ packageName: 'openssl' } as never)).toBe(
        'openssl',
      );
      expect(composable.getVulnerabilityPackage({ package: 'curl' } as never)).toBe('curl');
      expect(
        composable.getVulnerabilityPackage({ packageName: 'openssl', package: 'curl' } as never),
      ).toBe('openssl');
      expect(composable.getVulnerabilityPackage({} as never)).toBe('unknown');
      expect(composable.getVulnerabilityPackage(undefined as never)).toBe('unknown');
    });
  });

  describe('lifecycle hook template variables', () => {
    it('lists every variable with its description', async () => {
      const { composable } = await mountSecurity();
      expect(composable.lifecycleHookTemplateVariables.value).toEqual([
        { name: 'DD_CONTAINER_NAME', description: 'Container name' },
        { name: 'DD_CONTAINER_ID', description: 'Container ID' },
        { name: 'DD_IMAGE_NAME', description: 'Image name (without registry)' },
        { name: 'DD_IMAGE_TAG', description: 'Current image tag' },
        { name: 'DD_UPDATE_KIND', description: 'Update type (tag or digest)' },
        { name: 'DD_UPDATE_FROM', description: 'Current tag or digest' },
        { name: 'DD_UPDATE_TO', description: 'New tag or digest' },
      ]);
    });
  });

  describe('loading and failure state', () => {
    it('reports loading while the requests are in flight', async () => {
      const vuln = deferred<unknown>();
      const sbom = deferred<unknown>();
      mocks.getContainerVulnerabilities.mockReturnValueOnce(vuln.promise);
      mocks.getContainerSbom.mockReturnValueOnce(sbom.promise);

      const { composable } = await mountSecurity({ id: 'c1' });
      expect(composable.detailVulnerabilityLoading.value).toBe(true);
      expect(composable.detailSbomLoading.value).toBe(true);

      vuln.resolve({ summary: {}, vulnerabilities: [] });
      sbom.resolve({ document: {} });
      await flushPromises();
      expect(composable.detailVulnerabilityLoading.value).toBe(false);
      expect(composable.detailSbomLoading.value).toBe(false);
    });

    it('falls back to the localized message when a request rejects without a message', async () => {
      mocks.getContainerVulnerabilities.mockRejectedValue(undefined);
      mocks.getContainerSbom.mockRejectedValue(undefined);
      const { composable } = await mountSecurity({ id: 'c1' });
      expect(composable.detailVulnerabilityError.value).toBe('Failed to load vulnerabilities');
      expect(composable.detailSbomError.value).toBe('Failed to load SBOM');
    });
  });

  describe('responses that outlive their selection', () => {
    function queueRequests() {
      const vulns = [deferred<unknown>(), deferred<unknown>()];
      const sboms = [deferred<unknown>(), deferred<unknown>()];
      mocks.getContainerVulnerabilities
        .mockReturnValueOnce(vulns[0].promise)
        .mockReturnValueOnce(vulns[1].promise);
      mocks.getContainerSbom
        .mockReturnValueOnce(sboms[0].promise)
        .mockReturnValueOnce(sboms[1].promise);
      return { vulns, sboms };
    }

    it('drops a response from before a clear even when a later load reuses the sequence slot', async () => {
      const { vulns, sboms } = queueRequests();
      const { composable, selectedContainerId } = await mountSecurity({ id: 'c1' });

      selectedContainerId.value = undefined;
      await flushPromises();
      selectedContainerId.value = 'c2';
      await flushPromises();

      vulns[0].resolve({ summary: { critical: 9 }, vulnerabilities: [] });
      sboms[0].resolve({ document: { components: [{}, {}, {}] } });
      await flushPromises();

      expect(composable.vulnerabilityTotal.value).toBe(0);
      expect(composable.sbomComponentCount.value).toBeUndefined();
      expect(composable.detailVulnerabilityLoading.value).toBe(true);
      expect(composable.detailSbomLoading.value).toBe(true);

      vulns[1].resolve({ summary: { critical: 7 }, vulnerabilities: [] });
      sboms[1].resolve({ document: { components: [{}] } });
      await flushPromises();

      expect(composable.vulnerabilitySummary.value.critical).toBe(7);
      expect(composable.sbomComponentCount.value).toBe(1);
      expect(composable.detailVulnerabilityLoading.value).toBe(false);
      expect(composable.detailSbomLoading.value).toBe(false);
    });

    it('keeps loading while the newer selection is still in flight', async () => {
      const { vulns, sboms } = queueRequests();
      const { composable, selectedContainerId } = await mountSecurity({ id: 'c1' });

      selectedContainerId.value = 'c2';
      await flushPromises();

      vulns[0].resolve({ summary: { critical: 9 }, vulnerabilities: [] });
      sboms[0].resolve({ document: { components: [{}] } });
      await flushPromises();
      expect(composable.detailVulnerabilityLoading.value).toBe(true);
      expect(composable.detailSbomLoading.value).toBe(true);

      vulns[1].reject(new Error('late'));
      sboms[1].reject(new Error('late'));
      await flushPromises();
      expect(composable.detailVulnerabilityLoading.value).toBe(false);
      expect(composable.detailSbomLoading.value).toBe(false);
    });
  });
});
