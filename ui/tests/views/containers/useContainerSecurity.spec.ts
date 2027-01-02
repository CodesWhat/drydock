import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick, type Ref, ref, unref } from 'vue';
import { i18n, setI18nLocale } from '@/boot/i18n';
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

interface SecurityHarnessState {
  sbomEnabled: Ref<boolean>;
  selectedContainerId: Ref<string | undefined>;
  selectedContainerMeta: Ref<Record<string, unknown> | undefined>;
  composable: ReturnType<typeof useContainerSecurity>;
}

async function mountSecurityHarness(
  options: {
    sbomEnabled?: boolean;
    selectedContainerId?: string;
    selectedContainerMeta?: Record<string, unknown>;
  } = {},
) {
  let state: SecurityHarnessState | undefined;

  const Harness = defineComponent({
    setup() {
      const selectedContainerId = ref(options.selectedContainerId);
      const selectedContainerMeta = ref(options.selectedContainerMeta);
      const sbomEnabled = ref(options.sbomEnabled ?? true);
      const composable = useContainerSecurity({
        sbomEnabled,
        selectedContainerId,
        selectedContainerMeta,
      });
      state = {
        sbomEnabled,
        selectedContainerId,
        selectedContainerMeta,
        composable,
      };
      return () => h('div');
    },
  });

  const wrapper = mount(Harness);
  mountedWrappers.push(wrapper);
  await flushPromises();

  if (!state) {
    throw new Error('Security harness did not initialize');
  }

  return state;
}

describe('useContainerSecurity', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getContainerVulnerabilities.mockResolvedValue({
      summary: { critical: 1, high: 2, medium: 3, low: 4, unknown: 5 },
      vulnerabilities: [
        { id: 'v1', severity: 'HIGH', packageName: 'openssl' },
        { id: 'v2', severity: 'LOW', package: 'curl' },
        { id: 'v3', severity: 'MEDIUM' },
        { id: 'v4', severity: 'CRITICAL' },
        { id: 'v5', severity: 'UNKNOWN' },
        { id: 'v6', severity: 'LOW' },
      ],
    });
    mocks.getContainerSbom.mockResolvedValue({
      generatedAt: '2026-03-05T10:00:00.000Z',
      document: { components: [{}, {}, {}] },
    });
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) {
      wrapper.unmount();
    }
    setI18nLocale('en');
  });

  it.each(['fr', 'ar'] as const)(
    'refreshes every lifecycle variable description after switching to %s',
    async (locale) => {
      setI18nLocale('en');
      const { composable } = await mountSecurityHarness();
      const initial = unref(composable.lifecycleHookTemplateVariables);
      const names = initial.map(({ name }) => name);
      expect(initial[0].description).toBe('Container name');

      setI18nLocale(locale);
      await nextTick();

      const translated = unref(composable.lifecycleHookTemplateVariables);
      expect(translated.map(({ name }) => name)).toEqual(names);
      expect(translated.map(({ description }) => description)).toEqual(
        [
          'containerName',
          'containerId',
          'imageName',
          'imageTag',
          'updateKind',
          'updateFrom',
          'updateTo',
        ].map((key) => i18n.global.t(`containerComponents.security.templateVar.${key}`)),
      );
      expect(
        translated.every((variable, index) => variable.description !== initial[index].description),
      ).toBe(true);

      setI18nLocale('en');
      await nextTick();
      expect(unref(composable.lifecycleHookTemplateVariables)).toEqual(initial);
      expect(mocks.getContainerSbom).not.toHaveBeenCalled();
      expect(mocks.getContainerVulnerabilities).not.toHaveBeenCalled();
    },
  );

  it('parses runtime origins and reports drift warning for unknown metadata', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        labels: {
          'dd.runtime.entrypoint.origin': 'Explicit',
        },
      },
    });

    expect(composable.selectedRuntimeOrigins.value).toEqual({
      entrypoint: 'explicit',
      cmd: 'unknown',
    });
    expect(composable.selectedRuntimeDriftWarnings.value).toHaveLength(1);
    expect(composable.selectedRuntimeDriftWarnings.value[0]).toContain('Cmd');
    expect(composable.runtimeOriginLabel('explicit')).toBe('Explicit');
    expect(composable.runtimeOriginStyle('unknown')).toEqual({
      backgroundColor: 'var(--dd-warning-muted)',
      color: 'var(--dd-warning-badge)',
    });
  });

  it.each([
    ['ar', 'صريح', 'موروث', 'غير معروف'],
    ['de', 'Explizit', 'Geerbt', 'Unbekannt'],
    ['es', 'Explícito', 'Heredado', 'Desconocido'],
    ['fr', 'Explicite', 'Hérité', 'Inconnu'],
    ['it', 'Esplicito', 'Ereditato', 'Sconosciuto'],
    ['ja', '明示指定', '継承', '不明'],
    ['ko', '명시적', '상속됨', '알 수 없음'],
    ['nl', 'Expliciet', 'Overgenomen', 'Onbekend'],
    ['pl', 'Jawne', 'Odziedziczone', 'Nieznane'],
    ['pt-BR', 'Explícito', 'Herdado', 'Desconhecido'],
    ['ru', 'Явно задано', 'Унаследовано', 'Неизвестно'],
    ['tr', 'Açıkça belirtilmiş', 'Devralınmış', 'Bilinmiyor'],
    ['uk', 'Явно задано', 'Успадковано', 'Невідомо'],
    ['vi', 'Chỉ định rõ', 'Kế thừa', 'Không xác định'],
    ['zh-CN', '显式指定', '继承', '未知'],
    ['zh-TW', '明確指定', '繼承', '未知'],
  ] as const)(
    'translates runtime origin labels in %s without changing metadata',
    async (locale, explicit, inherited, unknown) => {
      setI18nLocale('en');
      const labels = {
        'dd.runtime.entrypoint.origin': 'explicit',
        'dd.runtime.cmd.origin': 'inherited',
      };
      const { composable, selectedContainerMeta } = await mountSecurityHarness({
        selectedContainerMeta: { labels },
      });
      const initialOrigins = { ...composable.selectedRuntimeOrigins.value };
      const readLabels = () =>
        (['explicit', 'inherited', 'unknown'] as const).map((origin) =>
          composable.runtimeOriginLabel(origin),
        );
      expect(readLabels()).toEqual(['Explicit', 'Inherited', 'Unknown']);

      setI18nLocale(locale);
      await nextTick();
      expect(readLabels()).toEqual([explicit, inherited, unknown]);
      expect(composable.selectedRuntimeOrigins.value).toEqual(initialOrigins);
      expect(selectedContainerMeta.value?.labels).toEqual(labels);

      setI18nLocale('en');
      await nextTick();
      expect(readLabels()).toEqual(['Explicit', 'Inherited', 'Unknown']);
    },
  );

  it('returns unknown origins and no drift warning when metadata is absent', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: undefined,
    });

    expect(composable.selectedRuntimeOrigins.value).toEqual({
      entrypoint: 'unknown',
      cmd: 'unknown',
    });
    expect(composable.selectedRuntimeDriftWarnings.value).toEqual([]);
    expect(composable.selectedComposePaths.value).toEqual([]);
  });

  it('returns no drift warning when both runtime origins are known', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        labels: {
          'wud.runtime.entrypoint.origin': 'inherited',
          'dd.runtime.cmd.origin': 'explicit',
        },
      },
    });

    expect(composable.selectedRuntimeOrigins.value).toEqual({
      entrypoint: 'inherited',
      cmd: 'explicit',
    });
    expect(composable.selectedRuntimeDriftWarnings.value).toEqual([]);
  });

  it('reports drift warning for both entrypoint and cmd when origins are unknown', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        labels: {},
      },
    });

    expect(composable.selectedRuntimeDriftWarnings.value).toHaveLength(1);
    expect(composable.selectedRuntimeDriftWarnings.value[0]).toContain('Entrypoint and Cmd');
  });

  it('parses lifecycle hook and rollback labels with DD keys preferred over WUD keys', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        labels: {
          'dd.hook.pre': 'echo pre',
          'wud.hook.pre': 'ignored-pre',
          'wud.hook.post': 'echo post',
          'dd.hook.timeout': '1500',
          'dd.hook.pre.abort': 'true',
          'dd.rollback.auto': 'false',
          'wud.rollback.window': '2500',
          'wud.rollback.interval': '500',
        },
      },
    });

    expect(composable.selectedLifecycleHooks.value).toEqual({
      preUpdate: 'echo pre',
      postUpdate: 'echo post',
      timeoutLabel: '1500ms',
      preAbortBehavior: 'Abort update on pre-hook failure',
    });
    expect(composable.selectedAutoRollbackConfig.value).toEqual({
      enabledLabel: 'Disabled',
      windowLabel: '2500ms',
      intervalLabel: '500ms',
    });
  });

  it.each([
    ['no label, global default on', undefined, true, 'Enabled'],
    ['no label, global default off', undefined, false, 'Disabled (default)'],
    ['label true, global default off', 'true', true, 'Enabled'],
    ['label false, global default on', 'false', false, 'Disabled'],
    ['label the server reads as off', '1', false, 'Disabled'],
  ])(
    'reflects the effective auto-rollback value: %s',
    async (_name, label, effective, expected) => {
      const { composable } = await mountSecurityHarness({
        selectedContainerMeta: {
          labels: label === undefined ? {} : { 'dd.rollback.auto': label },
          effectiveRollback: { auto: effective },
        },
      });

      expect(composable.selectedAutoRollbackConfig.value.enabledLabel).toBe(expected);
    },
  );

  it('shows the effective window and interval from the server, including global defaults', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        labels: {},
        effectiveRollback: { auto: true, window: 120000, interval: 5000 },
      },
    });

    expect(composable.selectedAutoRollbackConfig.value).toEqual({
      enabledLabel: 'Enabled',
      windowLabel: '120000ms',
      intervalLabel: '5000ms',
    });
  });

  it('ignores a non-positive effective window and interval and uses the labels', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        labels: { 'dd.rollback.window': '2500' },
        effectiveRollback: { auto: false, window: 0, interval: 'x' },
      },
    });

    expect(composable.selectedAutoRollbackConfig.value.windowLabel).toBe('2500ms');
    expect(composable.selectedAutoRollbackConfig.value.intervalLabel).toBe('10000ms');
  });

  it('falls back to the label alone when the payload has no effective rollback value', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: { labels: { 'dd.rollback.auto': 'true' } },
    });

    expect(composable.selectedAutoRollbackConfig.value.enabledLabel).toBe('Enabled');
  });

  it('falls back from blank DD hook labels to WUD labels and supports pre-abort=false', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        labels: {
          'dd.hook.pre': '   ',
          'wud.hook.pre': 'echo fallback-pre',
          'dd.hook.post': '',
          'wud.hook.post': 'echo fallback-post',
          'dd.hook.pre.abort': 'false',
        },
      },
    });

    expect(composable.selectedLifecycleHooks.value).toEqual({
      preUpdate: 'echo fallback-pre',
      postUpdate: 'echo fallback-post',
      timeoutLabel: '60000ms (default)',
      preAbortBehavior: 'Continue update on pre-hook failure',
    });
  });

  it('treats blank WUD hook labels as unset values', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        labels: {
          'wud.hook.pre': '   ',
          'wud.hook.post': '',
        },
      },
    });

    expect(composable.selectedLifecycleHooks.value.preUpdate).toBeUndefined();
    expect(composable.selectedLifecycleHooks.value.postUpdate).toBeUndefined();
  });

  it('handles non-object labels by treating lifecycle and rollback values as unset', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        labels: 'invalid',
      },
    });

    expect(composable.selectedLifecycleHooks.value).toEqual({
      preUpdate: undefined,
      postUpdate: undefined,
      timeoutLabel: '60000ms (default)',
      preAbortBehavior: undefined,
    });
    expect(composable.selectedAutoRollbackConfig.value).toEqual({
      enabledLabel: 'Disabled (default)',
      windowLabel: '300000ms',
      intervalLabel: '10000ms',
    });
  });

  it('falls back to default lifecycle/rollback labels when metadata is missing or invalid', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        labels: {
          'dd.hook.timeout': 'invalid',
          'dd.hook.pre.abort': 'nope',
          'dd.rollback.auto': 'maybe',
          'dd.rollback.window': '-1',
          'dd.rollback.interval': '0',
        },
      },
    });

    expect(composable.selectedLifecycleHooks.value).toEqual({
      preUpdate: undefined,
      postUpdate: undefined,
      timeoutLabel: '60000ms (default)',
      preAbortBehavior: undefined,
    });
    expect(composable.selectedAutoRollbackConfig.value).toEqual({
      enabledLabel: 'Disabled (default)',
      windowLabel: '300000ms',
      intervalLabel: '10000ms',
    });
  });

  it('normalizes and deduplicates compose paths from metadata variants', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        composePaths: '/opt/a.yml,/opt/b.yml',
        compose_paths: '["/opt/b.yml", "/opt/c.yml"]',
        compose: {
          paths: ['/opt/c.yml', '/opt/d.yml'],
          composeFiles: '/opt/e.yml,/opt/a.yml',
          composeFile: '/opt/f.yml',
        },
        composeContext: {
          composePaths: '["/opt/g.yml", "/opt/d.yml"]',
          file: '/opt/f.yml',
        },
        runtimeContext: {
          composeFiles: ['/opt/h.yml', '/opt/a.yml'],
        },
        labels: {
          'com.docker.compose.project.config_files': '/opt/i.yml,/opt/h.yml',
          'dd.compose.files': '["/opt/j.yml", "/opt/i.yml"]',
          'wud.compose.file': '/opt/k.yml',
        },
      },
    });

    expect(composable.selectedComposePaths.value).toEqual([
      '/opt/a.yml',
      '/opt/b.yml',
      '/opt/c.yml',
      '/opt/d.yml',
      '/opt/e.yml',
      '/opt/f.yml',
      '/opt/g.yml',
      '/opt/h.yml',
      '/opt/i.yml',
      '/opt/j.yml',
      '/opt/k.yml',
    ]);
  });

  it('falls back to trigger configuration files when no compose paths are detected', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        triggerConfiguration: {
          file: '/opt/fallback-a.yml,/opt/fallback-b.yml',
        },
      },
    });

    expect(composable.selectedComposePaths.value).toEqual([
      '/opt/fallback-a.yml',
      '/opt/fallback-b.yml',
    ]);
  });

  it('uses delimiter parsing when bracket-prefixed compose paths are invalid JSON', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        composePaths: '[/opt/malformed-a.yml,/opt/malformed-b.yml',
      },
    });

    expect(composable.selectedComposePaths.value).toEqual([
      '[/opt/malformed-a.yml',
      '/opt/malformed-b.yml',
    ]);
  });

  it('treats blank compose path strings as empty lists', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        composePaths: '   ',
      },
    });

    expect(composable.selectedComposePaths.value).toEqual([]);
  });

  it('loads vulnerability and sbom data and computes summary projections', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerId: 'container-1',
    });

    expect(mocks.getContainerVulnerabilities).toHaveBeenCalledWith('container-1');
    expect(mocks.getContainerSbom).toHaveBeenCalledWith('container-1', 'spdx-json');
    expect(composable.vulnerabilitySummary.value).toEqual({
      critical: 1,
      high: 2,
      medium: 3,
      low: 4,
      unknown: 5,
    });
    expect(composable.vulnerabilityTotal.value).toBe(15);
    expect(composable.vulnerabilityPreview.value).toHaveLength(5);
    expect(composable.sbomComponentCount.value).toBe(3);
    expect(composable.sbomGeneratedAt.value).toBe('2026-03-05T10:00:00.000Z');
    expect(composable.getVulnerabilityPackage({})).toBe('unknown');
  });

  it('keeps vulnerability reads available while SBOM generation is disabled', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerId: 'container-1',
      sbomEnabled: false,
    });

    composable.selectedSbomFormat.value = 'cyclonedx-json';
    await composable.loadDetailSbom();
    await composable.loadDetailSecurityData();

    expect(mocks.getContainerSbom).not.toHaveBeenCalled();
    expect(mocks.getContainerVulnerabilities).toHaveBeenCalledTimes(2);
    expect(composable.vulnerabilityTotal.value).toBe(15);
    expect(composable.sbomDocument.value).toBeUndefined();
    expect(composable.detailSbomLoading.value).toBe(false);
    expect(composable.detailSbomError.value).toBeNull();
  });

  it('loads when runtime enables SBOMs and ignores results after disabling', async () => {
    const pending = Promise.withResolvers<Record<string, unknown>>();
    mocks.getContainerSbom.mockReturnValueOnce(pending.promise);
    const { composable, sbomEnabled } = await mountSecurityHarness({
      selectedContainerId: 'container-1',
      sbomEnabled: false,
    });
    composable.selectedSbomFormat.value = 'cyclonedx-json';

    sbomEnabled.value = true;
    await nextTick();
    expect(mocks.getContainerSbom).toHaveBeenCalledExactlyOnceWith('container-1', 'cyclonedx-json');
    expect(composable.detailSbomLoading.value).toBe(true);
    expect(mocks.getContainerVulnerabilities).toHaveBeenCalledTimes(1);

    sbomEnabled.value = false;
    await nextTick();
    pending.reject(new Error('stale request'));
    await flushPromises();
    expect(composable.detailSbomError.value).toBeNull();
    expect(composable.detailSbomLoading.value).toBe(false);
  });

  it('defaults missing vulnerability summary buckets to zero', async () => {
    mocks.getContainerVulnerabilities.mockResolvedValueOnce({
      summary: { critical: 2 },
      vulnerabilities: [],
    });

    const { composable } = await mountSecurityHarness({
      selectedContainerId: 'container-1',
    });

    expect(composable.vulnerabilitySummary.value).toEqual({
      critical: 2,
      high: 0,
      medium: 0,
      low: 0,
      unknown: 0,
    });
    expect(composable.vulnerabilityTotal.value).toBe(2);
    expect(composable.vulnerabilityPreview.value).toEqual([]);
  });

  it('defaults vulnerability summary totals to zero when the summary payload is absent', async () => {
    mocks.getContainerVulnerabilities.mockResolvedValueOnce({
      vulnerabilities: [],
    });

    const { composable } = await mountSecurityHarness({
      selectedContainerId: 'container-1',
    });

    expect(composable.vulnerabilitySummary.value).toEqual({
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      unknown: 0,
    });
    expect(composable.vulnerabilityTotal.value).toBe(0);
  });

  it('derives SBOM component count from packages when components are absent', async () => {
    mocks.getContainerSbom.mockResolvedValueOnce({
      generatedAt: '2026-03-05T10:00:00.000Z',
      document: { packages: [{}, {}] },
    });

    const { composable } = await mountSecurityHarness({
      selectedContainerId: 'container-1',
    });

    expect(composable.sbomComponentCount.value).toBe(2);
  });

  it('returns undefined SBOM component count when document lacks components and packages', async () => {
    mocks.getContainerSbom.mockResolvedValueOnce({
      generatedAt: '2026-03-05T10:00:00.000Z',
      document: {},
    });

    const { composable } = await mountSecurityHarness({
      selectedContainerId: 'container-1',
    });

    expect(composable.sbomComponentCount.value).toBeUndefined();
  });

  it('maps severity levels to expected style tokens', async () => {
    const { composable } = await mountSecurityHarness();

    expect(composable.severityStyle('CRITICAL')).toEqual({
      bg: 'var(--dd-danger-muted)',
      text: 'var(--dd-danger-text)',
    });
    expect(composable.severityStyle('HIGH')).toEqual({
      bg: 'var(--dd-warning-muted)',
      text: 'var(--dd-warning-text)',
    });
    expect(composable.severityStyle('MEDIUM')).toEqual({
      bg: 'var(--dd-caution-muted)',
      text: 'var(--dd-caution-text)',
    });
    expect(composable.severityStyle('LOW')).toEqual({
      bg: 'var(--dd-info-muted)',
      text: 'var(--dd-info-text)',
    });

    expect(composable.runtimeOriginLabel('inherited')).toBe('Inherited');
    expect(composable.runtimeOriginStyle('inherited')).toEqual({
      backgroundColor: 'var(--dd-info-muted)',
      color: 'var(--dd-info-badge)',
    });
    expect(composable.runtimeOriginLabel('unknown')).toBe('Unknown');
    expect(composable.runtimeOriginStyle('explicit')).toEqual({
      backgroundColor: 'var(--dd-success-muted)',
      color: 'var(--dd-success-badge)',
    });
  });

  it('derives image metadata and falls back to digest.repo when digest.value is absent', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerMeta: {
        image: {
          architecture: 'amd64',
          os: 'linux',
          created: '2026-03-07T12:00:00.000Z',
          digest: {
            repo: 'sha256:fallback',
          },
        },
      },
    });

    expect(composable.selectedImageMetadata.value).toEqual({
      architecture: 'amd64',
      os: 'linux',
      created: '2026-03-07T12:00:00.000Z',
      digest: 'sha256:fallback',
    });
  });

  it('reloads SBOM when format changes for the selected container', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerId: 'container-1',
    });
    mocks.getContainerSbom.mockClear();

    composable.selectedSbomFormat.value = 'cyclonedx-json';
    await nextTick();
    await flushPromises();

    expect(mocks.getContainerSbom).toHaveBeenCalledWith('container-1', 'cyclonedx-json');
  });

  it('handles vulnerability fetch failures and clears state when selection is removed', async () => {
    mocks.getContainerVulnerabilities.mockRejectedValueOnce(new Error('vulns failed'));

    const { composable, selectedContainerId } = await mountSecurityHarness({
      selectedContainerId: 'container-1',
    });

    expect(composable.detailVulnerabilityError.value).toBe('vulns failed');
    expect(composable.detailVulnerabilityLoading.value).toBe(false);
    expect(composable.detailVulnerabilityError.value).toBe('vulns failed');

    selectedContainerId.value = undefined;
    await nextTick();

    expect(composable.detailVulnerabilityError.value).toBeNull();
    expect(composable.detailSbomError.value).toBeNull();
    expect(composable.vulnerabilityPreview.value).toEqual([]);
    expect(composable.sbomDocument.value).toBeUndefined();
  });

  it('handles SBOM fetch failures and keeps loading state consistent', async () => {
    mocks.getContainerSbom.mockRejectedValueOnce(new Error('sbom failed'));

    const { composable } = await mountSecurityHarness({
      selectedContainerId: 'container-1',
    });

    expect(composable.detailSbomError.value).toBe('sbom failed');
    expect(composable.detailSbomLoading.value).toBe(false);
  });

  it('no-ops detail security loaders when no container is selected', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerId: undefined,
    });
    mocks.getContainerVulnerabilities.mockClear();
    mocks.getContainerSbom.mockClear();

    await composable.loadDetailSecurityData();

    expect(composable.detailVulnerabilityError.value).toBeNull();
    expect(composable.detailSbomError.value).toBeNull();
    expect(mocks.getContainerVulnerabilities).not.toHaveBeenCalled();
    expect(mocks.getContainerSbom).not.toHaveBeenCalled();
  });

  it('does not reload SBOM when format changes without a selected container', async () => {
    const { composable } = await mountSecurityHarness({
      selectedContainerId: undefined,
    });
    mocks.getContainerSbom.mockClear();

    composable.selectedSbomFormat.value = 'cyclonedx-json';
    await nextTick();
    await flushPromises();

    expect(mocks.getContainerSbom).not.toHaveBeenCalled();
  });

  describe('stale response sequencing', () => {
    function deferred<T>() {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    it('keeps the latest container SBOM when responses resolve out of order', async () => {
      const a = deferred<Record<string, unknown>>();
      const b = deferred<Record<string, unknown>>();
      mocks.getContainerSbom.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
      const { composable, selectedContainerId } = await mountSecurityHarness({
        selectedContainerId: 'container-a',
      });
      selectedContainerId.value = 'container-b';
      await nextTick();

      b.resolve({ generatedAt: 'sbom-b' });
      await flushPromises();
      a.resolve({ generatedAt: 'sbom-a' });
      await flushPromises();

      expect(composable.sbomGeneratedAt.value).toBe('sbom-b');
      expect(composable.detailSbomLoading.value).toBe(false);
    });

    it('keeps the latest container vulnerabilities when responses resolve out of order', async () => {
      const a = deferred<Record<string, unknown>>();
      const b = deferred<Record<string, unknown>>();
      mocks.getContainerVulnerabilities
        .mockReturnValueOnce(a.promise)
        .mockReturnValueOnce(b.promise);
      const { composable, selectedContainerId } = await mountSecurityHarness({
        selectedContainerId: 'container-a',
      });
      selectedContainerId.value = 'container-b';
      await nextTick();

      b.resolve({ vulnerabilities: [{ id: 'vuln-b' }] });
      await flushPromises();
      a.resolve({ vulnerabilities: [{ id: 'vuln-a' }] });
      await flushPromises();

      expect(composable.vulnerabilityPreview.value).toEqual([{ id: 'vuln-b' }]);
      expect(composable.detailVulnerabilityLoading.value).toBe(false);
    });

    it('ignores responses that resolve after the selection is cleared', async () => {
      const sbom = deferred<Record<string, unknown>>();
      const vulns = deferred<Record<string, unknown>>();
      mocks.getContainerSbom.mockReturnValueOnce(sbom.promise);
      mocks.getContainerVulnerabilities.mockReturnValueOnce(vulns.promise);
      const { composable, selectedContainerId } = await mountSecurityHarness({
        selectedContainerId: 'container-a',
      });
      selectedContainerId.value = undefined;
      await nextTick();

      sbom.resolve({ generatedAt: 'sbom-a' });
      vulns.resolve({ vulnerabilities: [{ id: 'vuln-a' }] });
      await flushPromises();

      expect(composable.sbomGeneratedAt.value).toBeUndefined();
      expect(composable.vulnerabilityPreview.value).toEqual([]);
      expect(composable.detailSbomLoading.value).toBe(false);
      expect(composable.detailVulnerabilityLoading.value).toBe(false);
    });

    it('keeps the latest SBOM format result when format switches resolve out of order', async () => {
      const first = deferred<Record<string, unknown>>();
      const second = deferred<Record<string, unknown>>();
      const { composable } = await mountSecurityHarness({ selectedContainerId: 'container-1' });
      mocks.getContainerSbom.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

      composable.selectedSbomFormat.value = 'cyclonedx-json';
      await nextTick();
      composable.selectedSbomFormat.value = 'spdx-json';
      await nextTick();

      second.resolve({ generatedAt: 'spdx-latest' });
      await flushPromises();
      first.resolve({ generatedAt: 'cyclonedx-stale' });
      await flushPromises();

      expect(composable.sbomGeneratedAt.value).toBe('spdx-latest');
    });

    it('does not surface errors from stale rejected requests', async () => {
      const sbomA = deferred<Record<string, unknown>>();
      const vulnA = deferred<Record<string, unknown>>();
      mocks.getContainerSbom.mockReturnValueOnce(sbomA.promise);
      mocks.getContainerVulnerabilities.mockReturnValueOnce(vulnA.promise);
      const { composable, selectedContainerId } = await mountSecurityHarness({
        selectedContainerId: 'container-a',
      });
      selectedContainerId.value = 'container-b';
      await nextTick();
      await flushPromises();
      const sbomB = composable.sbomGeneratedAt.value;

      sbomA.reject(new Error('stale sbom'));
      vulnA.reject(new Error('stale vulns'));
      await flushPromises();

      expect(composable.detailSbomError.value).toBeNull();
      expect(composable.detailVulnerabilityError.value).toBeNull();
      expect(composable.sbomGeneratedAt.value).toBe(sbomB);
    });
  });
});
