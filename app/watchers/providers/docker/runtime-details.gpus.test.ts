import * as container from '../../../model/container.js';
import {
  areRuntimeDetailsEqual,
  getRuntimeDetailsFromInspect,
  mergeRuntimeDetails,
  normalizeRuntimeDetails,
} from './runtime-details.js';

const UUID = 'GPU-3a23c669-1f69-c64e-cf85-44e9b07e7a2a';

function request(overrides: Record<string, unknown>) {
  return {
    Driver: 'nvidia',
    Count: 0,
    DeviceIDs: null,
    Capabilities: [['gpu']],
    ...overrides,
  };
}

function gpus(hostConfig: Record<string, unknown>, env?: string[]) {
  return getRuntimeDetailsFromInspect({ HostConfig: hostConfig, Config: { Env: env } }).gpus;
}

const fromRequest = (overrides: Record<string, unknown>) =>
  gpus({ DeviceRequests: [request(overrides)] });

describe('device requests', () => {
  test('reads index and UUID device ids', () => {
    expect(fromRequest({ DeviceIDs: ['1', UUID] })).toEqual([
      { vendor: 'NVIDIA', by: 'index', value: '1' },
      { vendor: 'NVIDIA', by: 'uuid', value: UUID },
    ]);
  });

  test('reads a count of -1 as all and N as the first N', () => {
    expect(fromRequest({ Count: -1 })).toEqual([{ vendor: 'NVIDIA', by: 'all' }]);
    expect(fromRequest({ Count: 2 })).toEqual([{ vendor: 'NVIDIA', by: 'count', value: '2' }]);
    expect(fromRequest({ Count: 500 })).toEqual([{ vendor: 'NVIDIA', by: 'count', value: '64' }]);
    expect(fromRequest({ Count: 0 })).toBeUndefined();
    expect(fromRequest({ Count: 1.5 })).toBeUndefined();
  });

  test('takes an empty driver with the gpu capability as NVIDIA', () => {
    expect(fromRequest({ Driver: '', Count: -1 })).toEqual([{ vendor: 'NVIDIA', by: 'all' }]);
    expect(fromRequest({ Driver: '', Count: -1, Capabilities: [['compute']] })).toBeUndefined();
    expect(fromRequest({ Driver: undefined, Count: -1, Capabilities: undefined })).toBeUndefined();
  });

  test.each(['amd', 'rocm', 'AMD'])('reads driver %s as AMD', (Driver) => {
    expect(fromRequest({ Driver, DeviceIDs: ['0'] })).toEqual([
      { vendor: 'AMD', by: 'index', value: '0' },
    ]);
  });

  test.each([
    [{ DeviceRequests: [request({ Driver: '', Count: -1 })] }, [], ['NVIDIA']],
    [{ DeviceRequests: [request({ Driver: 'cdi', DeviceIDs: ['amd.com/gpu=all'] })] }, [], ['AMD']],
    [{ Runtime: 'nvidia' }, ['NVIDIA_VISIBLE_DEVICES=all'], ['NVIDIA']],
    [{ DeviceRequests: [request({ Driver: 'intel', Count: -1 })] }, [], ['Intel']],
  ])('exposes vendors for container GPU indicators from %j', (hostConfig, env, expected) => {
    expect(
      getRuntimeDetailsFromInspect({ HostConfig: hostConfig, Config: { Env: env } }).gpuVendors,
    ).toEqual(expected);
  });

  test('ignores other drivers', () => {
    expect(fromRequest({ Driver: 'intel', Count: -1 })).toBeUndefined();
    expect(gpus({ DeviceRequests: [null, 'x'] })).toBeUndefined();
  });

  test('reads CDI device names for both vendors', () => {
    expect(
      fromRequest({
        Driver: 'cdi',
        Capabilities: null,
        DeviceIDs: [
          'nvidia.com/gpu=0',
          'nvidia.com/gpu=1:0',
          `nvidia.com/gpu=${UUID}`,
          'amd.com/gpu=all',
          'nvidia.com/gpu=MIG-abc',
          'vendor.example/device=1',
          7,
        ],
      }),
    ).toEqual([
      { vendor: 'AMD', by: 'all' },
      { vendor: 'NVIDIA', by: 'index', value: '0' },
      { vendor: 'NVIDIA', by: 'index', value: '1' },
      { vendor: 'NVIDIA', by: 'unknown' },
      { vendor: 'NVIDIA', by: 'uuid', value: UUID },
    ]);
  });

  test('keeps an id it cannot read as unknown', () => {
    expect(fromRequest({ DeviceIDs: ['$(reboot)', 'GPU-3a23c669', ''] })).toEqual([
      { vendor: 'NVIDIA', by: 'unknown' },
    ]);
  });

  test('keeps at most 64 assignments', () => {
    const DeviceIDs = Array.from({ length: 80 }, (_, index) => String(index));
    expect(fromRequest({ DeviceIDs })).toHaveLength(64);
  });
});

describe('vendor named by a request that assigns no card', () => {
  test.each([
    ['amd', 'gpu', 'AMD'],
    ['rocm', 'gpu', 'AMD'],
    [' nvidia ', 'compute', 'NVIDIA'],
  ])('reports the vendor for driver %j with the %s capability', (Driver, capability, vendor) => {
    const details = getRuntimeDetailsFromInspect({
      HostConfig: { DeviceRequests: [{ Driver, Capabilities: [[capability]] }] },
    });

    expect(details.gpuVendors).toEqual([vendor]);
  });
});

describe('visible devices variables', () => {
  test.each([
    ['nvidia', 'NVIDIA_VISIBLE_DEVICES=all', [{ vendor: 'NVIDIA', by: 'all' }]],
    [
      'nvidia',
      `NVIDIA_VISIBLE_DEVICES=0, ${UUID}`,
      [
        { vendor: 'NVIDIA', by: 'index', value: '0' },
        { vendor: 'NVIDIA', by: 'uuid', value: UUID },
      ],
    ],
    [
      'amd',
      'AMD_VISIBLE_DEVICES=1-2,0xEF2C',
      [
        { vendor: 'AMD', by: 'index', value: '1' },
        { vendor: 'AMD', by: 'index', value: '2' },
        { vendor: 'AMD', by: 'uuid', value: '0xEF2C' },
      ],
    ],
    ['amd', 'AMD_VISIBLE_DEVICES=5-1', [{ vendor: 'AMD', by: 'unknown' }]],
    ['nvidia', 'NVIDIA_VISIBLE_DEVICES=none', undefined],
    ['nvidia', 'NVIDIA_VISIBLE_DEVICES=void', undefined],
    ['nvidia', 'NVIDIA_VISIBLE_DEVICES=', undefined],
    ['amd', 'NVIDIA_VISIBLE_DEVICES=all', undefined],
    ['runc', 'NVIDIA_VISIBLE_DEVICES=all', undefined],
    ['', 'AMD_VISIBLE_DEVICES=all', undefined],
  ])('under runtime %j reads %s', (Runtime, entry, expected) => {
    expect(gpus({ Runtime }, ['PATH=/bin', entry])).toEqual(expected);
  });

  test('lets a device request win over the variable', () => {
    expect(
      gpus({ Runtime: 'nvidia', DeviceRequests: [request({ DeviceIDs: ['1'] })] }, [
        'NVIDIA_VISIBLE_DEVICES=all',
      ]),
    ).toEqual([{ vendor: 'NVIDIA', by: 'index', value: '1' }]);
  });
});

describe('device nodes', () => {
  const nodes = (...paths: string[]) => ({
    Devices: paths.map((PathOnHost) => ({ PathOnHost })),
  });

  test('knows the vendor but not the card', () => {
    expect(gpus(nodes('/dev/nvidia0', '/dev/nvidia1', '/dev/nvidiactl'))).toEqual([
      { vendor: 'NVIDIA', by: 'unknown' },
    ]);
    expect(gpus(nodes('/dev/kfd', '/dev/dri'))).toEqual([{ vendor: 'AMD', by: 'unknown' }]);
  });

  test('claims nothing for /dev/dri alone, which any vendor provides', () => {
    expect(gpus(nodes('/dev/dri', '/dev/dri/renderD128'))).toBeUndefined();
    expect(gpus(nodes('/dev/nvidiactl', '/dev/nvidia-uvm'))).toBeUndefined();
  });

  test('adds nothing for a vendor that was already named', () => {
    expect(gpus({ DeviceRequests: [request({ Count: -1 })], ...nodes('/dev/nvidia0') })).toEqual([
      { vendor: 'NVIDIA', by: 'all' },
    ]);
  });
});

describe('stored and compared details', () => {
  const base = { ports: [], volumes: [], env: [] };
  const assignment = { vendor: 'NVIDIA' as const, by: 'index' as const, value: '0' };

  test('drops entries that do not validate', () => {
    expect(
      normalizeRuntimeDetails({
        ...base,
        gpus: [
          assignment,
          assignment,
          null,
          { vendor: 'Intel', by: 'all' },
          { vendor: 'NVIDIA', by: 'all', value: '1' },
          { vendor: 'NVIDIA', by: 'index', value: '0; rm' },
          { vendor: 'NVIDIA', by: 'count', value: '65' },
          { vendor: 'NVIDIA', by: 'uuid' },
          { vendor: 'NVIDIA', by: 'else' },
          { vendor: 'AMD', by: 'unknown', extra: 'dropped' },
        ],
      }).gpus,
    ).toEqual([{ vendor: 'AMD', by: 'unknown' }, assignment]);
    expect(normalizeRuntimeDetails({ ...base, gpus: 'all' })).toEqual(base);
  });

  test('derives vendors from stored assignments and preserves existing vendors', () => {
    expect(
      normalizeRuntimeDetails({ ...base, gpuVendors: ['Intel', 'NVIDIA'], gpus: [assignment] })
        .gpuVendors,
    ).toEqual(['Intel', 'NVIDIA']);
    expect(normalizeRuntimeDetails({ ...base, gpus: [assignment] }).gpuVendors).toEqual(['NVIDIA']);
  });

  test('sees a change of assignment as a details change', () => {
    expect(areRuntimeDetailsEqual(base, { ...base, gpus: [] })).toBe(true);
    expect(areRuntimeDetailsEqual(base, { ...base, gpus: [assignment] })).toBe(false);
    expect(
      areRuntimeDetailsEqual(
        { ...base, gpus: [assignment] },
        { ...base, gpus: [{ ...assignment, value: '1' }] },
      ),
    ).toBe(false);
  });

  test('keeps the cached assignment when a summary has none', () => {
    const cached = { ...base, gpus: [assignment] };
    expect(mergeRuntimeDetails(base, cached).gpus).toEqual([assignment]);
    expect(mergeRuntimeDetails(cached, base).gpus).toEqual([assignment]);
    expect(mergeRuntimeDetails(base, base)).not.toHaveProperty('gpus');
  });
});

describe('container model', () => {
  const record = (details: Record<string, unknown>) => ({
    id: 'gpu-test',
    name: 'gpu-test',
    watcher: 'test',
    image: {
      id: 'image-gpu-test',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    details: { ports: [], volumes: [], env: [], ...details },
  });

  test('accepts every assignment form and records without one', () => {
    const assignments = [
      { vendor: 'NVIDIA', by: 'all' },
      { vendor: 'NVIDIA', by: 'index', value: '3' },
      { vendor: 'NVIDIA', by: 'uuid', value: UUID },
      { vendor: 'NVIDIA', by: 'count', value: '64' },
      { vendor: 'AMD', by: 'unknown' },
    ];
    expect(container.validate(record({ gpus: assignments })).details.gpus).toEqual(assignments);
    expect(container.validate(record({})).details).not.toHaveProperty('gpus');
  });

  test.each([
    [{ vendor: 'Intel', by: 'all' }],
    [{ vendor: 'NVIDIA', by: 'all', value: '1' }],
    [{ vendor: 'NVIDIA', by: 'index' }],
    [{ vendor: 'NVIDIA', by: 'index', value: '<b>' }],
    [{ vendor: 'NVIDIA', by: 'uuid', value: 'x' }],
    [{ vendor: 'NVIDIA', by: 'count', value: '0' }],
  ])('refuses %j', (assignment) => {
    expect(() => container.validate(record({ gpus: [assignment] }))).toThrow();
  });

  test('strips a field it does not know, like the rest of the record', () => {
    const extra = { vendor: 'NVIDIA', by: 'all', extra: 1 };
    expect(container.validate(record({ gpus: [extra] })).details.gpus).toEqual([
      { vendor: 'NVIDIA', by: 'all' },
    ]);
  });

  test('refuses more than 64 assignments', () => {
    const tooMany = Array.from({ length: 65 }, () => ({ vendor: 'NVIDIA', by: 'all' }));
    expect(() => container.validate(record({ gpus: tooMany }))).toThrow();
  });
});
