import {
  isGpuMetricName,
  MAX_GPUS_PER_SOURCE,
  normalizeGpuUuid,
  readGpus,
  sanitizeModel,
} from './adapters.js';
import { parseExposition } from './exposition.js';

const MIB = 1024 * 1024;

function read(text: string) {
  return readGpus(parseExposition(text, isGpuMetricName));
}

const DCGM_NEW_IDENTITY =
  'gpu="0",UUID="GPU-11111111-2222-3333-4444-555555555555",pci_bus_id="00000000:01:00.0",device="nvidia0",modelName="NVIDIA L4",hostname="nas"';

const DCGM_NEW = [
  `DCGM_FI_DEV_GPU_UTIL_RATIO{${DCGM_NEW_IDENTITY}} 0.25`,
  `DCGM_FI_DEV_GPU_UTIL_RATIO{${DCGM_NEW_IDENTITY},container="ollama"} 0.25`,
  `DCGM_FI_DEV_GPU_UTIL_RATIO{${DCGM_NEW_IDENTITY},container="jellyfin"} 0.25`,
  `DCGM_FI_DEV_FB_USED_BYTES{${DCGM_NEW_IDENTITY}} 1073741824`,
  `DCGM_FI_DEV_FB_CAPACITY_BYTES{${DCGM_NEW_IDENTITY}} 25769803776`,
  `DCGM_FI_DEV_GPU_TEMP_CELSIUS{${DCGM_NEW_IDENTITY}} 41`,
].join('\n');

const AMD_LABELS =
  'card_model="0xc34",container="",gpu_compute_partition_type="spx",gpu_id="0",gpu_memory_partition_type="nps1",gpu_partition_id="0",hostname="nas",namespace="",pod="",serial_number="X1",deployment_mode="baremetal",job_id="",job_partition="",job_user=""';

const AMD = [
  `gpu_gfx_activity{${AMD_LABELS}} 37`,
  `gpu_used_vram{${AMD_LABELS}} 4096`,
  `gpu_total_vram{${AMD_LABELS}} 196592`,
  `amd_gpu_junction_temperature{${AMD_LABELS}} 42`,
].join('\n');

const SMI_UUID = 'uuid="22222222-3333-4444-8888-999999999999"';

const SMI = [
  `nvidia_smi_gpu_info{driver_version="595.91.07",index="0",name="NVIDIA GeForce RTX 2080 SUPER",${SMI_UUID}} 1`,
  `nvidia_smi_memory_total_bytes{${SMI_UUID}} 8.589934592e+09`,
  `nvidia_smi_memory_used_bytes{${SMI_UUID}} 6.68991488e+08`,
  `nvidia_smi_temperature_gpu{${SMI_UUID}} 37`,
  `nvidia_smi_utilization_gpu_ratio{${SMI_UUID}} 0.08`,
].join('\n');

describe('dcgm-exporter 4.9 and later', () => {
  test('reads one device and never sums the per-container copies', () => {
    expect(read(DCGM_NEW)).toEqual([
      {
        key: '11111111-2222-3333-4444-555555555555',
        vendor: 'NVIDIA',
        index: 0,
        uuid: 'GPU-11111111-2222-3333-4444-555555555555',
        model: 'NVIDIA L4',
        utilizationPercent: 25,
        memoryUsedBytes: 1073741824,
        memoryTotalBytes: 25769803776,
        temperatureCelsius: 41,
        powerWatts: null,
        powerLimitWatts: null,
        encoderPercent: null,
        decoderPercent: null,
        temperatureSensor: null,
        holders: null,
      },
    ]);
  });

  test('falls back to used plus free when no capacity is exported', () => {
    const [gpu] = read(
      'DCGM_FI_DEV_FB_FREE_BYTES{gpu="0",UUID="GPU-0"} 6924140544\nDCGM_FI_DEV_FB_USED_BYTES{gpu="0",UUID="GPU-0"} 1073741824',
    );
    expect(gpu.memoryTotalBytes).toBe(6924140544 + 1073741824);
  });

  test('keeps the device series of a MIG card and skips the instances', () => {
    const gpus = read(
      [
        'DCGM_FI_DEV_GPU_TEMP_CELSIUS{gpu="0",UUID="GPU-a"} 50',
        'DCGM_FI_DEV_FB_USED_BYTES{gpu="0",UUID="GPU-a",GPU_I_ID="1",GPU_I_PROFILE="1g.5gb"} 100',
      ].join('\n'),
    );
    expect(gpus).toHaveLength(1);
    expect(gpus[0]).toMatchObject({ temperatureCelsius: 50, memoryUsedBytes: null });
  });
});

describe('dcgm-exporter up to 4.8', () => {
  test('converts percent and MiB and totals used, free and reserved', () => {
    const labels = 'gpu="1",UUID="GPU-aaa",modelName="Tesla T4",Hostname="host1"';
    const [gpu] = read(
      [
        `DCGM_FI_DEV_GPU_UTIL{${labels}} 80`,
        `DCGM_FI_DEV_FB_USED{${labels}} 1024`,
        `DCGM_FI_DEV_FB_FREE{${labels}} 2048`,
        `DCGM_FI_DEV_FB_RESERVED{${labels}} 512`,
        `DCGM_FI_DEV_GPU_TEMP{${labels}} 66`,
      ].join('\n'),
    );
    expect(gpu).toMatchObject({
      index: 1,
      utilizationPercent: 80,
      memoryUsedBytes: 1024 * MIB,
      memoryTotalBytes: 3584 * MIB,
      temperatureCelsius: 66,
    });
  });

  test('totals used and free when nothing is reserved', () => {
    const [gpu] = read(
      'DCGM_FI_DEV_FB_USED{gpu="0",UUID="GPU-aaa"} 1024\nDCGM_FI_DEV_FB_FREE{gpu="0",UUID="GPU-aaa"} 1024',
    );
    expect(gpu.memoryTotalBytes).toBe(2048 * MIB);
  });

  test('reports a missing metric as not reported, never zero', () => {
    const [gpu] = read(
      'DCGM_FI_DEV_GPU_UTIL{gpu="0",UUID="GPU-aaa"} 80\nDCGM_FI_DEV_FB_USED{gpu="0",UUID="GPU-aaa"} 1024',
    );
    expect(gpu).toMatchObject({
      model: null,
      utilizationPercent: 80,
      memoryTotalBytes: null,
      temperatureCelsius: null,
    });
  });
});

describe('nvidia_gpu_exporter', () => {
  test('joins the info series for index and name', () => {
    expect(read(SMI)).toEqual([
      {
        key: '22222222-3333-4444-8888-999999999999',
        vendor: 'NVIDIA',
        index: 0,
        uuid: '22222222-3333-4444-8888-999999999999',
        model: 'NVIDIA GeForce RTX 2080 SUPER',
        utilizationPercent: 8,
        memoryUsedBytes: 668991488,
        memoryTotalBytes: 8589934592,
        temperatureCelsius: 37,
        powerWatts: null,
        powerLimitWatts: null,
        encoderPercent: null,
        decoderPercent: null,
        temperatureSensor: null,
        holders: null,
      },
    ]);
  });

  test('lists a card with no info series by its uuid', () => {
    const [gpu] = read(`nvidia_smi_temperature_gpu{${SMI_UUID}} 37`);
    expect(gpu).toMatchObject({ index: null, model: null, temperatureCelsius: 37 });
  });
});

describe('AMD device-metrics-exporter', () => {
  test('reads MB as MiB with or without the amd_ prefix', () => {
    expect(read(AMD)).toEqual([
      {
        key: 'index-0',
        vendor: 'AMD',
        index: 0,
        uuid: null,
        model: '0xc34',
        utilizationPercent: 37,
        memoryUsedBytes: 4096 * MIB,
        memoryTotalBytes: 196592 * MIB,
        temperatureCelsius: 42,
        powerWatts: null,
        powerLimitWatts: null,
        encoderPercent: null,
        decoderPercent: null,
        temperatureSensor: 'junction',
        holders: null,
      },
    ]);
  });

  test('uses the edge temperature when there is no junction reading', () => {
    const [gpu] = read(
      `amd_gpu_edge_temperature{gpu_id="0",gpu_uuid="ABCD"} 55\namd_gpu_junction_temperature{gpu_id="0",gpu_uuid="ABCD"} NaN`,
    );
    expect(gpu).toMatchObject({
      key: 'abcd',
      uuid: 'ABCD',
      temperatureCelsius: 55,
      temperatureSensor: 'edge',
    });
  });

  test('keeps only partition 0 of a partitioned card', () => {
    const gpus = read(
      [
        'gpu_gfx_activity{gpu_id="0",gpu_partition_id="0"} 10',
        'gpu_gfx_activity{gpu_id="1",gpu_partition_id="1"} 20',
        'gpu_gfx_activity{gpu_id="2"} 30',
      ].join('\n'),
    );
    expect(gpus.map((gpu) => [gpu.index, gpu.utilizationPercent])).toEqual([
      [0, 10],
      [2, 30],
    ]);
  });
});

describe('untrusted values', () => {
  test.each([
    ['DCGM_FI_DEV_GPU_UTIL', '101', 'utilizationPercent'],
    ['DCGM_FI_DEV_GPU_UTIL', '-1', 'utilizationPercent'],
    ['DCGM_FI_DEV_GPU_UTIL', 'NaN', 'utilizationPercent'],
    ['DCGM_FI_DEV_GPU_TEMP', '+Inf', 'temperatureCelsius'],
    ['DCGM_FI_DEV_GPU_TEMP', '9223372036854775807', 'temperatureCelsius'],
    ['DCGM_FI_DEV_FB_USED_BYTES', '1e30', 'memoryUsedBytes'],
    ['DCGM_FI_DEV_FB_USED_BYTES', '-5', 'memoryUsedBytes'],
  ])('%s %s is not reported', (metric, value, field) => {
    const [gpu] = read(`${metric}{gpu="0"} ${value}`);
    expect(gpu[field]).toBeNull();
  });

  test('ignores a series that names no device', () => {
    expect(read('DCGM_FI_DEV_GPU_TEMP{gpu="x",UUID="<b>"} 4')).toEqual([]);
    expect(read('nvidia_smi_temperature_gpu{} 4')).toEqual([]);
    expect(read('gpu_gfx_activity{gpu_id="-1"} 4')).toEqual([]);
  });

  test('caps the number of cards', () => {
    const text = Array.from(
      { length: MAX_GPUS_PER_SOURCE + 5 },
      (_, index) => `DCGM_FI_DEV_GPU_TEMP{gpu="${index}"} 40`,
    ).join('\n');
    expect(read(text)).toHaveLength(MAX_GPUS_PER_SOURCE);
  });

  test('orders cards by vendor then index', () => {
    const gpus = read(
      `gpu_gfx_activity{gpu_id="0"} 1\nDCGM_FI_DEV_GPU_TEMP{gpu="1"} 4\nDCGM_FI_DEV_GPU_TEMP{gpu="0"} 4\nnvidia_smi_temperature_gpu{uuid="ff"} 4`,
    );
    expect(gpus.map((gpu) => `${gpu.vendor} ${gpu.index}`)).toEqual([
      'AMD 0',
      'NVIDIA 0',
      'NVIDIA 1',
      'NVIDIA null',
    ]);
  });

  test('drops an index past the limit and orders unnumbered cards by id', () => {
    const gpus = read(
      'nvidia_smi_temperature_gpu{uuid="bb"} 4\nnvidia_smi_temperature_gpu{uuid="aa"} 4\nDCGM_FI_DEV_GPU_TEMP{gpu="9999",UUID="GPU-cc"} 4',
    );
    expect(gpus.map((gpu) => [gpu.key, gpu.index])).toEqual([
      ['aa', null],
      ['bb', null],
      ['cc', null],
    ]);
  });

  test.each([
    ['<img src=x onerror=alert(1)>', 'img src x onerror alert(1)'],
    ['@channel [click](http://x)', 'channel click (http //x)'],
    ['A100\n\u202eFAKE', 'A100 FAKE'],
    ['x'.repeat(200), 'x'.repeat(96)],
    ['  <>  ', null],
    [undefined, null],
  ])('cleans the model name %j', (raw, expected) => {
    expect(sanitizeModel(raw)).toBe(expected);
  });

  test('compares UUIDs without the GPU- prefix or case', () => {
    expect(normalizeGpuUuid('GPU-ABCDEF')).toBe('abcdef');
    expect(normalizeGpuUuid('abcdef')).toBe('abcdef');
  });

  test('knows which metric names matter', () => {
    expect(isGpuMetricName('DCGM_FI_DEV_GPU_UTIL')).toBe(true);
    expect(isGpuMetricName('amd_gpu_used_vram')).toBe(true);
    expect(isGpuMetricName('go_goroutines')).toBe(false);
  });
});

describe('power, encoder and decoder', () => {
  const id = 'gpu="0",UUID="GPU-aaa"';

  test.each([
    [
      'dcgm 4.9 and later',
      [
        `DCGM_FI_DEV_BOARD_POWER_WATTS{${id}} 61.5`,
        `DCGM_FI_DEV_BOARD_POWER_LIMIT_ENFORCED_WATTS{${id}} 72`,
        `DCGM_FI_DEV_ENC_UTIL_RATIO{${id}} 0.5`,
        `DCGM_FI_DEV_DEC_UTIL_RATIO{${id}} 0.25`,
      ],
      [61.5, 72, 50, 25],
    ],
    [
      'dcgm up to 4.8',
      [
        `DCGM_FI_DEV_POWER_USAGE{${id}} 61.5`,
        `DCGM_FI_DEV_ENFORCED_POWER_LIMIT{${id}} 72`,
        `DCGM_FI_DEV_ENC_UTIL{${id}} 50`,
        `DCGM_FI_DEV_DEC_UTIL{${id}} 25`,
      ],
      [61.5, 72, 50, 25],
    ],
    [
      'nvidia_gpu_exporter',
      [
        `nvidia_smi_power_draw_watts{uuid="aaa"} 61.5`,
        `nvidia_smi_enforced_power_limit_watts{uuid="aaa"} 72`,
        `nvidia_smi_power_limit_watts{uuid="aaa"} 90`,
        `nvidia_smi_utilization_encoder_ratio{uuid="aaa"} 0.5`,
        `nvidia_smi_utilization_decoder_ratio{uuid="aaa"} 0.25`,
      ],
      [61.5, 72, 50, 25],
    ],
    [
      'nvidia_gpu_exporter without an enforced limit',
      [`nvidia_smi_power_limit_watts{uuid="aaa"} 90`],
      [null, 90, null, null],
    ],
    ['AMD MI3xx', ['gpu_package_power{gpu_id="0"} 300'], [300, null, null, null]],
    ['AMD MI2xx', ['amd_gpu_average_package_power{gpu_id="0"} 200'], [200, null, null, null]],
    ['AMD usage only', ['gpu_power_usage{gpu_id="0"} 100'], [100, null, null, null]],
  ])('reads %s', (_exporter, lines, expected) => {
    const [gpu] = read(lines.join('\n'));
    expect([gpu.powerWatts, gpu.powerLimitWatts, gpu.encoderPercent, gpu.decoderPercent]).toEqual(
      expected,
    );
  });

  test('refuses impossible power', () => {
    const [gpu] = read(
      `nvidia_smi_power_draw_watts{uuid="aaa"} -1\nnvidia_smi_enforced_power_limit_watts{uuid="aaa"} 1e12`,
    );
    expect([gpu.powerWatts, gpu.powerLimitWatts]).toEqual([null, null]);
  });
});

describe('memory held per container', () => {
  const uuid = 'aaaaaaaa-0000-0000-0000-000000000000';
  const small = 'a'.repeat(64);
  const big = 'b'.repeat(64);
  const app = (containerId: string | null, pid: number, value: number, extra = '') =>
    `nvidia_smi_compute_app_used_memory_bytes{${containerId === null ? '' : `container_id="${containerId}",`}pid="${pid}",process_name="/opt/secret --key=hunter2",systemd_unit="",uuid="${uuid}"${extra}} ${value}`;
  const device = [
    `nvidia_smi_temperature_gpu{uuid="${uuid}"} 40`,
    `nvidia_smi_compute_apps{uuid="${uuid}"} 3`,
    'nvidia_smi_compute_apps_last_collect_success 1',
  ];
  const holders = (...lines: string[]) => read([...device, ...lines].join('\n'))[0].holders;

  test('sums the processes of a container, biggest first, and keeps nothing else', () => {
    const text = [...device, app(small, 1, 100), app(big, 2, 300), app(big, 3, 500)].join('\n');
    const [gpu] = read(text);
    expect(gpu.holders).toEqual([
      { containerId: big, bytes: 800 },
      { containerId: small, bytes: 100 },
    ]);
    expect(JSON.stringify(gpu)).not.toMatch(/secret|hunter2|process|pid/);
  });

  test('orders containers holding the same amount by ID', () => {
    expect(holders(app(big, 1, 100), app(small, 2, 100)).map((entry) => entry.containerId)).toEqual(
      [big, small].sort(),
    );
  });

  test('counts a repeated series once and a process on two MIG instances twice', () => {
    expect(holders(app(big, 1, 100), app(big, 1, 100))).toEqual([{ containerId: big, bytes: 100 }]);
    expect(
      holders(app(big, 1, 100, ',gpu_instance_id="1"'), app(big, 1, 100, ',gpu_instance_id="2"')),
    ).toEqual([{ containerId: big, bytes: 200 }]);
  });

  test('accepts a short ID and skips processes outside a container', () => {
    expect(
      holders(
        app('0123456789ab', 1, 5),
        app('', 2, 7),
        app('not-an-id', 3, 9),
        app('C'.repeat(64), 4, 9),
        app(big, 5, 0),
        app(small, 6, -4),
      ),
    ).toEqual([{ containerId: '0123456789ab', bytes: 5 }]);
  });

  test('is empty on an idle card and null when the exporter cannot say', () => {
    expect(holders()).toEqual([]);
    expect(holders(app(null, 1, 100))).toBeNull();
    expect(read(`nvidia_smi_temperature_gpu{uuid="${uuid}"} 40`)[0].holders).toBeNull();
    expect(
      read(
        [
          `nvidia_smi_temperature_gpu{uuid="${uuid}"} 40`,
          `nvidia_smi_compute_apps{uuid="${uuid}"} 0`,
          'nvidia_smi_compute_apps_last_collect_success 0',
        ].join('\n'),
      )[0].holders,
    ).toBeNull();
  });

  test('never creates a device from a process series', () => {
    expect(read(app(big, 1, 100))).toEqual([]);
  });

  test('asks for the metrics it needs', () => {
    expect(isGpuMetricName('nvidia_smi_compute_app_used_memory_bytes')).toBe(true);
    expect(isGpuMetricName('nvidia_smi_compute_app_info')).toBe(false);
  });
});
