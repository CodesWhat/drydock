import { describe, expect, test, vi } from 'vitest';
import ContainerRuntimeConfigManager from './ContainerRuntimeConfigManager.js';

function createManager() {
  return new ContainerRuntimeConfigManager({
    getPreferredLabelValue: (labels, ddKey) => labels?.[ddKey],
  });
}

function createLog() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
}

describe('ContainerRuntimeConfigManager mutation-pinned behavior', () => {
  describe('buildCloneRuntimeConfigOptions', () => {
    test.each([
      'sourceImageConfig',
      'targetImageConfig',
      'runtimeFieldOrigins',
      'defaultRuntime',
      'hookLabelProvenance',
      'explicitEndpointMacAddresses',
      'logContainer',
    ])('treats an object whose only key is %s as runtime options', (key) => {
      const options = { [key]: key === 'defaultRuntime' ? 'runc' : {} };

      expect(createManager().buildCloneRuntimeConfigOptions(options as never)).toBe(options);
    });

    test('wraps a bare logger so existing callers keep working', () => {
      const log = createLog();

      expect(createManager().buildCloneRuntimeConfigOptions(log)).toStrictEqual({
        logContainer: log,
      });
    });

    test('returns an empty options object when nothing is passed', () => {
      expect(createManager().buildCloneRuntimeConfigOptions(undefined)).toStrictEqual({});
    });
  });

  describe('sanitizeEndpointConfig', () => {
    test('copies only the fields that are present and leaves no undefined keys behind', () => {
      const manager = createManager();

      expect(Object.keys(manager.sanitizeEndpointConfig({}, 'abc'))).toEqual([]);
      expect(Object.keys(manager.sanitizeEndpointConfig({ Links: ['a:b'] }, 'abc'))).toEqual([
        'Links',
      ]);
      expect(Object.keys(manager.sanitizeEndpointConfig({ IPAMConfig: { x: 1 } }, 'abc'))).toEqual([
        'IPAMConfig',
      ]);
      expect(
        Object.keys(manager.sanitizeEndpointConfig({ DriverOpts: { mtu: '9' } }, 'abc')),
      ).toEqual(['DriverOpts']);
    });

    test('keeps the daemon-generated MacAddress out and an explicit desired MAC in', () => {
      const manager = createManager();

      expect(
        manager.sanitizeEndpointConfig({ MacAddress: '02:42:ac:11:00:02' }, 'abc'),
      ).toStrictEqual({});
      expect(
        manager.sanitizeEndpointConfig(
          { MacAddress: '02:42:ac:11:00:02', DesiredMacAddress: '02:00:00:00:00:01' },
          'abc',
          '02:00:00:00:00:09',
        ),
      ).toStrictEqual({ MacAddress: '02:00:00:00:00:01' });
      expect(manager.sanitizeEndpointConfig({}, 'abc', '02:00:00:00:00:09')).toStrictEqual({
        MacAddress: '02:00:00:00:00:09',
      });
      expect(manager.sanitizeEndpointConfig({}, 'abc', '')).toStrictEqual({});
    });
  });

  describe('getPrimaryNetworkName', () => {
    test('survives a missing container spec', () => {
      expect(createManager().getPrimaryNetworkName(undefined, ['alpha', 'bridge'])).toBe('alpha');
    });

    test('survives a spec without HostConfig', () => {
      expect(createManager().getPrimaryNetworkName({}, ['alpha', 'bridge'])).toBe('alpha');
    });

    test('maps NetworkMode default to bridge only when bridge is attached', () => {
      const manager = createManager();

      expect(
        manager.getPrimaryNetworkName({ HostConfig: { NetworkMode: 'default' } }, [
          'alpha',
          'bridge',
        ]),
      ).toBe('bridge');
      expect(
        manager.getPrimaryNetworkName({ HostConfig: { NetworkMode: 'default' } }, ['alpha']),
      ).toBe('alpha');
    });

    test('falls back to the first network for an unknown mode instead of guessing bridge', () => {
      expect(
        createManager().getPrimaryNetworkName({ HostConfig: { NetworkMode: 'weird' } }, [
          'alpha',
          'bridge',
        ]),
      ).toBe('alpha');
    });
  });

  describe('annotateClonedRuntimeFieldOrigins', () => {
    test('works without recorded origins and keeps a value that matches both images inherited', () => {
      const annotated = createManager().annotateClonedRuntimeFieldOrigins(
        { Cmd: ['serve'] },
        undefined,
        { Cmd: ['serve'] },
        { Cmd: ['serve'] },
      );

      expect(annotated.Labels).toStrictEqual({
        'dd.runtime.entrypoint.origin': 'inherited',
        'dd.runtime.cmd.origin': 'inherited',
      });
    });

    test('does not throw without a target image and marks a carried value explicit', () => {
      const annotated = createManager().annotateClonedRuntimeFieldOrigins(
        { Cmd: ['serve'], Labels: { keep: 'me' } },
        { Cmd: 'inherited' },
        undefined,
      );

      expect(annotated.Labels).toStrictEqual({
        keep: 'me',
        'dd.runtime.entrypoint.origin': 'inherited',
        'dd.runtime.cmd.origin': 'explicit',
      });
    });
  });

  describe('shouldDropClonedRuntimeField', () => {
    const manager = createManager();

    test('treats missing origins as unknown, so a value matching the known source is dropped', () => {
      expect(
        manager.shouldDropClonedRuntimeField('Cmd', ['a'], {
          sourceImageConfig: { Cmd: ['a'] },
          targetImageConfig: { Cmd: ['b'] },
          runtimeFieldOrigins: undefined,
        }),
      ).toBe(true);
    });

    test('never drops a field the clone does not carry', () => {
      expect(
        manager.shouldDropClonedRuntimeField('Cmd', undefined, {
          sourceImageConfig: {},
          targetImageConfig: { Cmd: ['x'] },
          runtimeFieldOrigins: { Cmd: 'inherited' },
        }),
      ).toBe(false);
    });

    test('keeps a null value whose origin is unknown when the source image is unavailable', () => {
      const log = createLog();

      expect(
        manager.shouldDropClonedRuntimeField('Cmd', null, {
          sourceImageConfig: undefined,
          targetImageConfig: { Cmd: ['x'] },
          runtimeFieldOrigins: {},
          logContainer: log,
        }),
      ).toBe(false);
      expect(log.debug).toHaveBeenCalledTimes(1);
    });

    test('drops a null value whose origin is unknown when the known source image has no such field', () => {
      expect(
        manager.shouldDropClonedRuntimeField('Cmd', null, {
          sourceImageConfig: {},
          targetImageConfig: { Cmd: ['x'] },
          runtimeFieldOrigins: {},
        }),
      ).toBe(true);
    });

    test('drops an inherited field when the target image config is unavailable', () => {
      expect(
        manager.shouldDropClonedRuntimeField('Cmd', ['a'], {
          sourceImageConfig: { Cmd: ['a'] },
          targetImageConfig: undefined,
          runtimeFieldOrigins: { Cmd: 'inherited' },
        }),
      ).toBe(true);
    });

    test('tolerates a logger that lacks the debug method on both unknown-origin branches', () => {
      expect(manager.isInheritedRuntimeField('Cmd', 'unknown', true, true, {})).toBe(true);
      expect(manager.isInheritedRuntimeField('Cmd', 'unknown', true, false, {})).toBe(false);
    });

    test('tolerates a missing logger on both unknown-origin branches', () => {
      expect(manager.isInheritedRuntimeField('Cmd', 'unknown', true, true, undefined)).toBe(true);
      expect(manager.isInheritedRuntimeField('Cmd', 'unknown', true, false, undefined)).toBe(false);
    });
  });

  describe('sanitizeClonedRuntimeConfig', () => {
    test('drops stale Entrypoint and Cmd without a logger and keeps unrelated fields', () => {
      const sanitized = createManager().sanitizeClonedRuntimeConfig(
        { Entrypoint: ['old'], Cmd: ['old-cmd'], User: 'app', Image: 'img' },
        { Entrypoint: ['old'], Cmd: ['old-cmd'] },
        { Entrypoint: ['new'], Cmd: ['new-cmd'] },
        { Entrypoint: 'inherited', Cmd: 'inherited' },
        undefined,
      );

      expect(sanitized).toStrictEqual({ User: 'app', Image: 'img' });
    });

    test('removes the Healthcheck key outright when the target image defines none', () => {
      const sanitized = createManager().sanitizeClonedRuntimeConfig(
        { Healthcheck: { Test: ['CMD', 'old'] }, User: 'app' },
        { Healthcheck: { Test: ['CMD', 'old'] } },
        {},
        {},
        undefined,
      );

      expect(sanitized).toStrictEqual({ User: 'app' });
      expect('Healthcheck' in sanitized).toBe(false);
    });
  });

  describe('loggers that lack a level method', () => {
    const manager = createManager();
    const emptyLogger = {};

    test('every sanitizer still produces its result', () => {
      expect(
        manager.sanitizeClonedRuntimeConfig(
          {
            Cmd: ['old'],
            Healthcheck: { Test: ['CMD', 'old'] },
            Env: ['A=1'],
            Labels: { 'org.v': '1' },
          },
          {
            Cmd: ['old'],
            Healthcheck: { Test: ['CMD', 'old'] },
            Env: ['A=1'],
            Labels: { 'org.v': '1' },
          },
          {
            Cmd: ['new'],
            Healthcheck: { Test: ['CMD', 'new'] },
            Env: ['A=2'],
            Labels: { 'org.v': '2' },
          },
          { Cmd: 'inherited' },
          emptyLogger,
        ),
      ).toStrictEqual({
        Healthcheck: { Test: ['CMD', 'new'] },
      });
    });

    test('hook label drops and provenance warnings do not need a logger method', () => {
      expect(
        manager.sanitizeImageInheritedHookLabels(
          { 'dd.hook.pre': 'echo baked' },
          { sourceImageLabels: { 'dd.hook.pre': 'echo baked' } },
          emptyLogger,
        ),
      ).toEqual({});
      expect(
        manager.getHookLabelProvenance(
          { Config: { Labels: { 'dd.hook.pre': 'echo hi' } } },
          undefined,
          emptyLogger,
        ),
      ).toStrictEqual({ sourceImageLabels: undefined });
    });
  });

  describe('reconcileHealthcheck', () => {
    const manager = createManager();

    test('follows the target image for inherited fields and drops fields the target lacks', () => {
      const log = createLog();

      const result = manager.reconcileHealthcheck(
        { Test: ['CMD', 'old'], Interval: 30, Retries: 5 },
        { Healthcheck: { Test: ['CMD', 'old'], Interval: 30, Retries: 5 } },
        { Healthcheck: { Test: ['CMD', 'new'] } },
        log,
      );

      expect(result).toStrictEqual({ Test: ['CMD', 'new'] });
      expect(log.info).toHaveBeenCalledTimes(1);
    });

    test('reconciles without a logger', () => {
      expect(
        manager.reconcileHealthcheck(
          { Test: ['CMD', 'old'] },
          { Healthcheck: { Test: ['CMD', 'old'] } },
          { Healthcheck: { Test: ['CMD', 'new'] } },
          undefined,
        ),
      ).toStrictEqual({ Test: ['CMD', 'new'] });
    });

    test('a field the target does not set is deleted, not kept as an unset value', () => {
      const result = manager.reconcileHealthcheck(
        { Test: ['CMD', 'x'], Retries: 5 },
        { Healthcheck: { Test: ['CMD', 'x'], Retries: 5 } },
        { Healthcheck: { Test: ['CMD', 'x'] } },
        undefined,
      );

      expect(result).toStrictEqual({ Test: ['CMD', 'x'] });
      expect(Object.keys(result as object)).toEqual(['Test']);
    });

    test('a null clone value is unset, so it follows the target when the source had none', () => {
      expect(
        manager.reconcileHealthcheck(
          { Test: ['CMD', 'x'], Interval: null },
          { Healthcheck: { Test: ['CMD', 'x'] } },
          { Healthcheck: { Test: ['CMD', 'x'], Interval: 5 } },
          undefined,
        ),
      ).toStrictEqual({ Test: ['CMD', 'x'], Interval: 5 });
    });

    test('a set clone value that equals the source is replaced when the target leaves it unset', () => {
      expect(
        manager.reconcileHealthcheck(
          { Test: ['CMD', 'x'], Retries: 5 },
          { Healthcheck: { Test: ['CMD', 'x'], Retries: 5 } },
          { Healthcheck: { Test: ['CMD', 'x'], Retries: 0 } },
          undefined,
        ),
      ).toStrictEqual({ Test: ['CMD', 'x'] });
    });

    test('an operator override that differs from the source survives even if the target is unset', () => {
      const cloned = { Test: ['CMD', 'mine'], Retries: 9 };

      expect(
        manager.reconcileHealthcheck(
          cloned,
          { Healthcheck: { Test: ['CMD', 'img'], Retries: 3 } },
          { Healthcheck: {} },
          undefined,
        ),
      ).toBe(cloned);
    });

    test('an unset clone value is not treated as matching a set source value', () => {
      const cloned = { Test: ['CMD', 'x'] };

      expect(
        manager.reconcileHealthcheck(
          cloned,
          { Healthcheck: { Test: ['CMD', 'x'], Retries: 3 } },
          { Healthcheck: { Test: ['CMD', 'x'], Retries: 7 } },
          undefined,
        ),
      ).toBe(cloned);
    });

    test('compares an array against a scalar by its normalized args', () => {
      expect(
        manager.reconcileHealthcheck(
          { Test: ['only'] },
          { Healthcheck: { Test: 'only' } },
          { Healthcheck: { Test: ['CMD', 'new'] } },
          undefined,
        ),
      ).toStrictEqual({ Test: ['CMD', 'new'] });
    });

    test('compares distinct but equal arrays element by element', () => {
      expect(
        manager.reconcileHealthcheck(
          { Test: ['CMD', 'x'] },
          { Healthcheck: { Test: ['CMD', 'x'] } },
          { Healthcheck: { Test: ['CMD', 'y'] } },
          undefined,
        ),
      ).toStrictEqual({ Test: ['CMD', 'y'] });
    });

    test('compares scalars strictly, so a string never equals the same number', () => {
      const cloned = { Test: ['CMD', 'x'], Retries: '5' };

      expect(
        manager.reconcileHealthcheck(
          cloned,
          { Healthcheck: { Test: ['CMD', 'x'], Retries: 5 } },
          { Healthcheck: { Test: ['CMD', 'x'], Retries: 9 } },
          undefined,
        ),
      ).toBe(cloned);
    });
  });

  describe('sanitizeImageInheritedEnv', () => {
    const manager = createManager();

    test('drops an image-inherited variable the target changes and keeps overrides', () => {
      const log = createLog();

      const result = manager.sanitizeImageInheritedEnv(
        ['A=1', 'B=mine', 'C=3'],
        { Env: ['A=1', 'B=2', 'C=3'] },
        { Env: ['A=9', 'B=2', 'C=3'] },
        log,
      );

      expect(result).toEqual(['B=mine', 'C=3']);
      expect(log.info).toHaveBeenCalledTimes(1);
    });

    test('drops without a logger', () => {
      expect(
        manager.sanitizeImageInheritedEnv(['A=1'], { Env: ['A=1'] }, { Env: ['A=2'] }, undefined),
      ).toEqual([]);
    });

    test('entries without a name or without = are never parsed as variables', () => {
      const result = manager.sanitizeImageInheritedEnv(
        ['=x', 'FOO', 'A=1'],
        { Env: ['=x', 'FOO', 'A=1'] },
        { Env: ['A=2'] },
        undefined,
      );

      expect(result).toEqual(['=x', 'FOO']);
    });

    test('uses the last duplicate of a source variable, matching the container runtime', () => {
      const env = ['A=1'];

      expect(
        manager.sanitizeImageInheritedEnv(
          env,
          { Env: ['A=1', 'A=2'] },
          { Env: ['B=1'] },
          undefined,
        ),
      ).toBe(env);
    });

    test('keeps non-string entries and returns the same array when nothing changes', () => {
      const env = [42, 'A=1'];

      expect(
        manager.sanitizeImageInheritedEnv(env, { Env: ['A=1'] }, { Env: ['A=1'] }, undefined),
      ).toBe(env);
    });
  });

  describe('sanitizeImageInheritedLabels', () => {
    test('drops a stale inherited label with and without a logger', () => {
      const manager = createManager();
      const log = createLog();
      const labels = { 'org.image.version': '1', keep: 'mine' };
      const source = { Labels: { 'org.image.version': '1' } };
      const target = { Labels: { 'org.image.version': '2' } };

      expect(manager.sanitizeImageInheritedLabels(labels, source, target, log)).toEqual({
        keep: 'mine',
      });
      expect(log.info).toHaveBeenCalledTimes(1);
      expect(manager.sanitizeImageInheritedLabels(labels, source, target, undefined)).toEqual({
        keep: 'mine',
      });
    });

    test('an empty source label set changes nothing', () => {
      const labels = { a: '1' };

      expect(
        createManager().sanitizeImageInheritedLabels(
          labels,
          { Labels: {} },
          { Labels: { a: '2' } },
          undefined,
        ),
      ).toBe(labels);
    });
  });

  describe('sanitizeImageInheritedHookLabels', () => {
    test('drops an image-baked hook label with and without a logger and keeps operator labels', () => {
      const manager = createManager();
      const log = createLog();
      const labels = { 'dd.hook.pre': 'echo baked', 'dd.hook.post': 'echo mine', plain: 'x' };
      const provenance = { sourceImageLabels: { 'dd.hook.pre': 'echo baked' } };

      expect(manager.sanitizeImageInheritedHookLabels(labels, provenance, log)).toEqual({
        'dd.hook.post': 'echo mine',
        plain: 'x',
      });
      expect(log.info).toHaveBeenCalledTimes(1);
      expect(manager.sanitizeImageInheritedHookLabels(labels, provenance, undefined)).toEqual({
        'dd.hook.post': 'echo mine',
        plain: 'x',
      });
    });
  });

  describe('getHookLabelProvenance', () => {
    test('names the container without its leading slash in the warning and tolerates no logger', () => {
      const manager = createManager();
      const log = createLog();
      const spec = {
        Name: '/web',
        Image: 'sha256:abc',
        Config: { Labels: { 'dd.hook.pre': 'echo hi' } },
      };

      expect(manager.getHookLabelProvenance(spec, undefined, log)).toStrictEqual({
        sourceImageLabels: undefined,
      });
      expect(log.warn).toHaveBeenCalledTimes(1);
      const message = log.warn.mock.calls[0][0] as string;
      expect(message).toContain('on container web will');
      expect(message).toContain('(image sha256:abc)');
      expect(manager.getHookLabelProvenance(spec, undefined, undefined)).toStrictEqual({
        sourceImageLabels: undefined,
      });
    });

    test('only strips a leading slash from the container name', () => {
      const log = createLog();

      createManager().getHookLabelProvenance(
        { Name: 'ns/web', Config: { Labels: { 'dd.hook.pre': 'echo hi' } } },
        undefined,
        log,
      );

      const message = log.warn.mock.calls[0][0] as string;
      expect(message).toContain('on container ns/web will');
      expect(message).toContain('(image unknown)');
    });

    test('reports an unknown container name when the spec has none', () => {
      const log = createLog();

      createManager().getHookLabelProvenance(
        { Config: { Labels: { 'dd.hook.pre': 'echo hi' } } },
        undefined,
        log,
      );

      expect(log.warn.mock.calls[0][0]).toContain('on container unknown will');
    });
  });

  describe('image inspection', () => {
    const manager = createManager();

    test('does not call the daemon when there is no image reference', async () => {
      const getImage = vi.fn();
      const log = createLog();

      expect(await manager.inspectImageConfig({ getImage }, undefined, log)).toBeUndefined();
      expect(await manager.inspectImageConfig({ getImage }, '', log)).toBeUndefined();
      expect(getImage).not.toHaveBeenCalled();
      expect(log.debug).not.toHaveBeenCalled();
    });

    test('quietly returns nothing when the API cannot look images up', async () => {
      const log = createLog();

      expect(await manager.inspectImageConfig(undefined, 'img', log)).toBeUndefined();
      expect(await manager.inspectImageConfig({}, 'img', log)).toBeUndefined();
      expect(log.debug).not.toHaveBeenCalled();
    });

    test('quietly returns nothing when the image handle cannot be inspected', async () => {
      const log = createLog();

      expect(
        await manager.inspectImageConfig({ getImage: () => undefined }, 'img', log),
      ).toBeUndefined();
      expect(
        await manager.inspectImageConfig({ getImage: () => ({}) }, 'img', log),
      ).toBeUndefined();
      expect(log.debug).not.toHaveBeenCalled();
    });

    test('a failed inspect does not need a logger debug method', async () => {
      const api = { getImage: () => ({ inspect: () => Promise.reject(new Error('boom')) }) };

      expect(await manager.inspectImageConfig(api, 'img', {})).toBeUndefined();
    });

    test('logs a failed inspect and returns nothing, with or without a logger and for any rejection', async () => {
      const log = createLog();
      const failing = (reason: unknown) => ({
        getImage: () => ({ inspect: () => Promise.reject(reason) }),
      });

      expect(await manager.inspectImageConfig(failing(new Error('boom')), 'img', log)).toBe(
        undefined,
      );
      expect(log.debug).toHaveBeenCalledTimes(1);
      expect(await manager.inspectImageConfig(failing(new Error('boom')), 'img', undefined)).toBe(
        undefined,
      );
      expect(await manager.inspectImageConfig(failing(undefined), 'img', log)).toBeUndefined();
      expect(await manager.inspectImageConfig(failing(null), 'img', undefined)).toBeUndefined();
    });

    test('returns the Config of an inspected image', async () => {
      const config = { Cmd: ['serve'] };

      expect(
        await manager.inspectImageConfig(
          { getImage: () => ({ inspect: async () => ({ Config: config }) }) },
          'img',
          undefined,
        ),
      ).toBe(config);
    });
  });

  describe('getDefaultRuntime', () => {
    const manager = createManager();

    test('quietly returns nothing when the API has no info call', async () => {
      const log = createLog();

      expect(await manager.getDefaultRuntime(undefined, log)).toBeUndefined();
      expect(await manager.getDefaultRuntime({}, log)).toBeUndefined();
      expect(log.debug).not.toHaveBeenCalled();
    });

    test('quietly returns nothing for an info payload that is not an object', async () => {
      const log = createLog();

      expect(await manager.getDefaultRuntime({ info: async () => null }, log)).toBeUndefined();
      expect(await manager.getDefaultRuntime({ info: async () => 'runc' }, log)).toBeUndefined();
      expect(await manager.getDefaultRuntime({ info: async () => ['runc'] }, log)).toBeUndefined();
      expect(log.debug).not.toHaveBeenCalled();
    });

    test('returns a non-empty DefaultRuntime string only', async () => {
      expect(
        await manager.getDefaultRuntime(
          { info: async () => ({ DefaultRuntime: 'runc' }) },
          undefined,
        ),
      ).toBe('runc');
      expect(
        await manager.getDefaultRuntime({ info: async () => ({ DefaultRuntime: '' }) }, undefined),
      ).toBeUndefined();
      expect(
        await manager.getDefaultRuntime({ info: async () => ({ DefaultRuntime: 5 }) }, undefined),
      ).toBeUndefined();
    });

    test('a failed info call does not need a logger debug method', async () => {
      expect(
        await manager.getDefaultRuntime({ info: () => Promise.reject(new Error('down')) }, {}),
      ).toBeUndefined();
    });

    test('logs a failed info call and returns nothing, with or without a logger and for any rejection', async () => {
      const log = createLog();

      expect(
        await manager.getDefaultRuntime({ info: () => Promise.reject(new Error('down')) }, log),
      ).toBeUndefined();
      expect(log.debug).toHaveBeenCalledTimes(1);
      expect(
        await manager.getDefaultRuntime(
          { info: () => Promise.reject(new Error('down')) },
          undefined,
        ),
      ).toBeUndefined();
      expect(
        await manager.getDefaultRuntime({ info: () => Promise.reject(undefined) }, log),
      ).toBeUndefined();
      expect(
        await manager.getDefaultRuntime({ info: () => Promise.reject(null) }, undefined),
      ).toBeUndefined();
    });
  });

  describe('getCloneRuntimeConfigOptions', () => {
    const manager = createManager();

    test('copes with no container spec at all', async () => {
      const options = await manager.getCloneRuntimeConfigOptions(
        undefined,
        undefined,
        'img:2',
        undefined,
      );

      expect(options.sourceImageConfig).toBeUndefined();
      expect(options.targetImageConfig).toBeUndefined();
      expect(options.hookLabelProvenance).toBeUndefined();
      expect(options.runtimeFieldOrigins).toStrictEqual({
        Entrypoint: 'inherited',
        Cmd: 'inherited',
      });
    });

    test('copes with a spec that has no Config and no image', async () => {
      const options = await manager.getCloneRuntimeConfigOptions({}, {}, 'img:2', undefined);

      expect(options.sourceImageConfig).toBeUndefined();
      expect(options.hookLabelProvenance).toBeUndefined();
    });

    test('pins the target image by ID and uses its config when asked to', async () => {
      const getImage = vi.fn((ref: string) => ({
        inspect: async () => ({ Id: `sha256:${ref}`, Config: { Cmd: [ref] } }),
      }));

      const options = await manager.getCloneRuntimeConfigOptions(
        { getImage },
        { Image: 'sha256:old' },
        'app:2',
        undefined,
        { pinTargetImage: true },
      );

      expect(options.targetImageId).toBe('sha256:app:2');
      expect(options.targetImageConfig).toStrictEqual({ Cmd: ['app:2'] });
    });

    test('leaves targetImageId unset when the target is not pinned', async () => {
      const getImage = vi.fn((ref: string) => ({
        inspect: async () => ({ Id: `sha256:${ref}`, Config: { Cmd: [ref] } }),
      }));

      const options = await manager.getCloneRuntimeConfigOptions(
        { getImage },
        { Image: 'sha256:old' },
        'app:2',
        undefined,
      );

      expect('targetImageId' in options).toBe(false);
      expect(options.targetImageConfig).toStrictEqual({ Cmd: ['app:2'] });
    });

    test('falls back to Config.Image only when the spec has no image ID', async () => {
      const getImage = vi.fn((ref: string) => ({
        inspect: async () => ({ Config: { Cmd: [ref] } }),
      }));

      const options = await manager.getCloneRuntimeConfigOptions(
        { getImage },
        { Config: { Image: 'app:1' } },
        'app:2',
        undefined,
      );

      expect(getImage).toHaveBeenCalledWith('app:1');
      expect(options.sourceImageConfig).toStrictEqual({ Cmd: ['app:1'] });
      expect(options.targetImageConfig).toStrictEqual({ Cmd: ['app:2'] });
    });
  });

  describe('runtime config compatibility errors', () => {
    const manager = createManager();

    test.each([
      ['exec: "x": executable file not found in $PATH', true],
      ['OCI runtime create failed: exec: "/x": stat /x: no such file or directory', true],
      ['exec: "/x": permission denied', true],
      ['EXEC: "/X": PERMISSION DENIED', true],
      ['exec: something unrelated happened', false],
      ['no such file or directory', false],
      ['permission denied', false],
      ['executable file not found', false],
      ['', false],
    ])('classifies %j as %s', (message, expected) => {
      expect(manager.isRuntimeConfigCompatibilityError(message)).toBe(expected);
    });

    test('rejects non-string messages', () => {
      expect(manager.isRuntimeConfigCompatibilityError(undefined)).toBe(false);
      expect(
        manager.isRuntimeConfigCompatibilityError({ message: 'exec: permission denied' }),
      ).toBe(false);
    });

    test('names the source image from the spec Image when Config is missing', () => {
      const error = manager.buildRuntimeConfigCompatibilityError(
        new Error('exec: "/x": permission denied'),
        'web',
        { Image: 'sha256:abc' },
        'app:2',
        true,
      );

      expect(error?.message).toContain('(source image: sha256:abc)');
      expect(error?.message).toContain('Rollback completed.');
    });

    test('falls back to unknown without a spec and reports an incomplete rollback', () => {
      const error = manager.buildRuntimeConfigCompatibilityError(
        new Error('exec: "/x": permission denied'),
        'web',
        undefined,
        'app:2',
        false,
      );

      expect(error?.message).toContain('(source image: unknown)');
      expect(error?.message).toContain('Rollback attempted but did not fully complete.');
    });

    test('tolerates a missing error value', () => {
      expect(
        manager.buildRuntimeConfigCompatibilityError(undefined, 'web', undefined, 'app:2', true),
      ).toBeUndefined();
      expect(
        manager.buildRuntimeConfigCompatibilityError(null, 'web', undefined, 'app:2', true),
      ).toBeUndefined();
    });

    test('passes through errors that are not command incompatibilities', () => {
      expect(
        manager.buildRuntimeConfigCompatibilityError(
          new Error('port is already allocated'),
          'web',
          undefined,
          'app:2',
          true,
        ),
      ).toBeUndefined();
    });
  });
});
