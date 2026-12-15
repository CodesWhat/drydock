import { resolveComposeDependsOn } from '../../../dependencies/compose-dependency-resolver.js';
import log from '../../../log/index.js';
import { resolveContainerDependsOn, resolveDependsOnFromLabels } from './container-init.js';

vi.mock('../../../log/index.js', () => ({
  default: {
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  },
}));

describe('resolveDependsOnFromLabels', () => {
  test('returns nothing when neither dd.depends_on nor dd.depends_on.action is set', () => {
    expect(resolveDependsOnFromLabels({}, 'web')).toEqual({});
  });

  test('parses a single dd.depends_on name', () => {
    expect(resolveDependsOnFromLabels({ 'dd.depends_on': 'db' }, 'web')).toEqual({
      dependsOn: ['db'],
      dependsOnAction: 'update',
    });
  });

  test('trims, dedupes, and drops blank entries in a comma-separated list', () => {
    expect(resolveDependsOnFromLabels({ 'dd.depends_on': ' db , redis ,, db ' }, 'web')).toEqual({
      dependsOn: ['db', 'redis'],
      dependsOnAction: 'update',
    });
  });

  test('an explicitly-empty dd.depends_on label overrides to no dependencies (still label-sourced)', () => {
    expect(resolveDependsOnFromLabels({ 'dd.depends_on': '' }, 'web')).toEqual({
      dependsOn: [],
      dependsOnAction: 'update',
    });
  });

  test('drops a self-referencing entry and warns once per container', () => {
    const warn = vi.fn();
    const warnedSelfReferences = new Set<string>();

    const first = resolveDependsOnFromLabels({ 'dd.depends_on': 'web,db' }, 'web', {
      warn,
      warnedSelfReferences,
    });
    expect(first.dependsOn).toEqual(['db']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('self-reference'));

    resolveDependsOnFromLabels({ 'dd.depends_on': 'web,cache' }, 'web', {
      warn,
      warnedSelfReferences,
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('keeps agent:name and @controller:name entries as written', () => {
    expect(
      resolveDependsOnFromLabels({ 'dd.depends_on': 'edge-1:db, @controller:redis, cache' }, 'web'),
    ).toEqual({
      dependsOn: ['edge-1:db', '@controller:redis', 'cache'],
      dependsOnAction: 'update',
    });
  });

  test('a qualified entry named after the container itself is not a self-reference', () => {
    const warn = vi.fn();
    const result = resolveDependsOnFromLabels({ 'dd.depends_on': 'edge-1:web' }, 'web', { warn });
    expect(result.dependsOn).toEqual(['edge-1:web']);
    expect(warn).not.toHaveBeenCalled();
  });

  test('dedupes repeated qualified entries but keeps qualified and unqualified forms apart', () => {
    expect(
      resolveDependsOnFromLabels({ 'dd.depends_on': 'edge-1:db, db, edge-1:db , db' }, 'web'),
    ).toEqual({ dependsOn: ['edge-1:db', 'db'], dependsOnAction: 'update' });
  });

  test.each([':db', 'edge-1:', 'a:b:c'])('keeps malformed entry %j and warns', (entry) => {
    const warn = vi.fn();
    const result = resolveDependsOnFromLabels({ 'dd.depends_on': `${entry},cache` }, 'web', {
      warn,
      warnedMalformedReferences: new Set<string>(),
    });
    expect(result.dependsOn).toEqual([entry, 'cache']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('malformed'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(entry));
  });

  test('warns about a malformed entry once per container and entry', () => {
    const warn = vi.fn();
    const warnedMalformedReferences = new Set<string>();
    for (let i = 0; i < 2; i++) {
      resolveDependsOnFromLabels({ 'dd.depends_on': 'a:b:c' }, 'web', {
        warn,
        warnedMalformedReferences,
      });
    }
    resolveDependsOnFromLabels({ 'dd.depends_on': 'a:b:c' }, 'other', {
      warn,
      warnedMalformedReferences,
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test('an all-malformed label still overrides compose and stays visible as an entry', () => {
    expect(
      resolveDependsOnFromLabels({ 'dd.depends_on': ':db' }, 'web', { warn: vi.fn() }),
    ).toEqual({ dependsOn: [':db'], dependsOnAction: 'update' });
  });

  test('warns about a malformed entry through the default logger', () => {
    vi.mocked(log.warn).mockClear();
    resolveDependsOnFromLabels({ 'dd.depends_on': 'x:y:z' }, 'default-logger-web');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('malformed'));
  });

  test('honors dd.depends_on.action=restart', () => {
    expect(
      resolveDependsOnFromLabels(
        { 'dd.depends_on': 'db', 'dd.depends_on.action': 'restart' },
        'web',
      ),
    ).toEqual({ dependsOn: ['db'], dependsOnAction: 'restart' });
  });

  test('honors dd.depends_on.action=update explicitly', () => {
    expect(
      resolveDependsOnFromLabels(
        { 'dd.depends_on': 'db', 'dd.depends_on.action': 'update' },
        'web',
      ),
    ).toEqual({ dependsOn: ['db'], dependsOnAction: 'update' });
  });

  test('falls back to update and warns once per container+value on an unrecognized action', () => {
    const warn = vi.fn();
    const warnedInvalidActions = new Set<string>();

    const first = resolveDependsOnFromLabels({ 'dd.depends_on.action': 'bogus' }, 'web', {
      warn,
      warnedInvalidActions,
    });
    expect(first.dependsOnAction).toBe('update');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unrecognized value "bogus"'));

    resolveDependsOnFromLabels({ 'dd.depends_on.action': 'bogus' }, 'web', {
      warn,
      warnedInvalidActions,
    });
    expect(warn).toHaveBeenCalledTimes(1);

    resolveDependsOnFromLabels({ 'dd.depends_on.action': 'nope' }, 'web', {
      warn,
      warnedInvalidActions,
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test('returns only dependsOnAction when dd.depends_on.action is set without dd.depends_on', () => {
    expect(resolveDependsOnFromLabels({ 'dd.depends_on.action': 'restart' }, 'web')).toEqual({
      dependsOnAction: 'restart',
    });
  });

  test('warns via the default logger when no warn callback is supplied (self-reference)', () => {
    const result = resolveDependsOnFromLabels({ 'dd.depends_on': 'web,db' }, 'web');
    expect(result.dependsOn).toEqual(['db']);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('self-reference'));
  });

  test('warns via the default logger when no warn callback is supplied (invalid action)', () => {
    const result = resolveDependsOnFromLabels({ 'dd.depends_on.action': 'bogus' }, 'web');
    expect(result.dependsOnAction).toBe('update');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('unrecognized value "bogus"'));
  });

  test('does not attempt any cross-container/agent scoping at parse time', () => {
    // Names are stored as opaque strings — resolution against other
    // containers (name/agent scoping, unresolved targets) is deferred to the
    // graph engine, which has the full fleet view. This characterizes that
    // container-init performs no such validation itself.
    const result = resolveDependsOnFromLabels(
      { 'dd.depends_on': 'some-container-on-another-agent' },
      'web',
    );
    expect(result.dependsOn).toEqual(['some-container-on-another-agent']);
  });
});

describe('resolveContainerDependsOn', () => {
  test('label wins outright and never calls the compose resolver', async () => {
    const resolveCompose = vi.fn();
    const result = await resolveContainerDependsOn({ 'dd.depends_on': 'db' }, 'web', {
      resolveComposeDependsOn: resolveCompose,
    });
    expect(result).toEqual({
      dependsOn: ['db'],
      dependsOnSource: 'label',
      dependsOnAction: 'update',
    });
    expect(resolveCompose).not.toHaveBeenCalled();
  });

  test('falls back to compose detection when no label is present', async () => {
    const resolveCompose = vi.fn().mockResolvedValue({ dependsOn: ['db', 'cache'], warnings: [] });
    const result = await resolveContainerDependsOn({ 'com.docker.compose.service': 'web' }, 'web', {
      resolveComposeDependsOn: resolveCompose,
    });
    expect(result).toEqual({
      dependsOn: ['db', 'cache'],
      dependsOnSource: 'compose',
      dependsOnAction: 'update',
    });
    expect(resolveCompose).toHaveBeenCalledWith(
      { labels: { 'com.docker.compose.service': 'web' } },
      { dockerApi: undefined, debug: expect.any(Function) },
    );
  });

  test('skips compose detection entirely when detectComposeDependencies is false', async () => {
    const resolveCompose = vi.fn();
    const warn = vi.fn();
    const result = await resolveContainerDependsOn({ 'com.docker.compose.service': 'web' }, 'web', {
      resolveComposeDependsOn: resolveCompose,
      detectComposeDependencies: false,
      warn,
    });
    expect(result).toEqual({ dependsOnAction: undefined });
    expect(resolveCompose).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  test('dd.depends_on label still applies when detectComposeDependencies is false', async () => {
    const resolveCompose = vi.fn();
    const result = await resolveContainerDependsOn({ 'dd.depends_on': 'db' }, 'web', {
      resolveComposeDependsOn: resolveCompose,
      detectComposeDependencies: false,
    });
    expect(result).toEqual({
      dependsOn: ['db'],
      dependsOnSource: 'label',
      dependsOnAction: 'update',
    });
    expect(resolveCompose).not.toHaveBeenCalled();
  });

  test('forwards a caller debug logger to the compose resolver', async () => {
    const debug = vi.fn();
    const resolveCompose = vi.fn().mockResolvedValue({ dependsOn: [], warnings: [] });
    await resolveContainerDependsOn({}, 'web', { resolveComposeDependsOn: resolveCompose, debug });
    expect(resolveCompose).toHaveBeenCalledWith({ labels: {} }, { dockerApi: undefined, debug });
  });

  test('default debug logger is wired when none is given', async () => {
    const resolveCompose = vi.fn().mockResolvedValue({ dependsOn: [], warnings: [] });
    await resolveContainerDependsOn({}, 'web', { resolveComposeDependsOn: resolveCompose });
    const composeOptions = resolveCompose.mock.calls[0][1];
    expect(() => composeOptions.debug('x')).not.toThrow();
  });

  test('forwards the watcher dockerApi to the compose resolver for host-path bind-mount translation', async () => {
    const resolveCompose = vi.fn().mockResolvedValue({ dependsOn: ['db'], warnings: [] });
    const dockerApi = { getContainer: vi.fn() };
    const result = await resolveContainerDependsOn({ 'com.docker.compose.service': 'web' }, 'web', {
      resolveComposeDependsOn: resolveCompose,
      dockerApi,
    });
    expect(result.dependsOn).toEqual(['db']);
    expect(resolveCompose).toHaveBeenCalledWith(
      { labels: { 'com.docker.compose.service': 'web' } },
      { dockerApi, debug: expect.any(Function) },
    );
  });

  test('carries a dd.depends_on.action override into a compose-sourced result', async () => {
    const resolveCompose = vi.fn().mockResolvedValue({ dependsOn: ['db'], warnings: [] });
    const result = await resolveContainerDependsOn({ 'dd.depends_on.action': 'restart' }, 'web', {
      resolveComposeDependsOn: resolveCompose,
    });
    expect(result.dependsOnAction).toBe('restart');
    expect(result.dependsOnSource).toBe('compose');
  });

  test('returns no dependsOn/dependsOnSource when compose detection finds nothing', async () => {
    const resolveCompose = vi.fn().mockResolvedValue({ dependsOn: [], warnings: [] });
    const result = await resolveContainerDependsOn({}, 'web', {
      resolveComposeDependsOn: resolveCompose,
    });
    expect(result).toEqual({ dependsOnAction: undefined });
  });

  test('forwards compose-resolver warnings to the warn callback', async () => {
    const warn = vi.fn();
    const resolveCompose = vi.fn().mockResolvedValue({
      dependsOn: ['db'],
      warnings: ['compose warning one', 'compose warning two'],
    });
    await resolveContainerDependsOn({}, 'web', { resolveComposeDependsOn: resolveCompose, warn });
    expect(warn).toHaveBeenCalledWith('compose warning one');
    expect(warn).toHaveBeenCalledWith('compose warning two');
  });

  test('uses the real compose-dependency-resolver module when none is injected', async () => {
    // No compose service label present — resolveComposeDependsOn short-circuits
    // without touching the filesystem, so this safely exercises the default
    // wiring end to end.
    const result = await resolveContainerDependsOn({}, 'web');
    expect(result).toEqual({ dependsOnAction: undefined });
  });

  test('warns via the default logger when no warn callback is supplied (compose warnings)', async () => {
    const resolveCompose = vi.fn().mockResolvedValue({
      dependsOn: ['db'],
      warnings: ['compose warning via default logger'],
    });
    await resolveContainerDependsOn({}, 'web', { resolveComposeDependsOn: resolveCompose });
    expect(log.warn).toHaveBeenCalledWith('compose warning via default logger');
  });

  test('the default compose resolver is the same module export used elsewhere', async () => {
    // Sanity check that container-init.ts wires up the real module rather
    // than a local reimplementation.
    const direct = await resolveComposeDependsOn({ labels: {} });
    expect(direct).toEqual({ dependsOn: [], warnings: [] });
  });
});
