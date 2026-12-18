import yaml from 'yaml';
import { parseImageListFile } from '../watchers/providers/file/file-entries.js';
import { runKubernetesImages } from './kubernetes-images.js';

function workload(kind = 'Deployment', namespace = 'default', name = 'web') {
  const spec = {
    template: {
      spec: {
        containers: [{ name: 'app', image: 'nginx:1.27' }],
        initContainers: [{ name: 'init', image: 'busybox:1.36' }],
      },
    },
  };
  return {
    kind,
    metadata: { namespace, name },
    spec: kind === 'CronJob' ? { jobTemplate: { spec } } : spec,
  };
}
function list(items: unknown[] = [workload()]) {
  return { kind: 'List', items };
}
async function* chunks(value: unknown) {
  const data = Buffer.from(JSON.stringify(value));
  yield data.subarray(0, 7);
  yield data.subarray(7);
}
async function* bytes(...values: Buffer[]) {
  yield* values;
}
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

test('exports every workload kind, namespaces and init containers as validated YAML', async () => {
  const items = ['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob'].map((kind) => workload(kind));
  items.push(workload('Deployment', 'other', 'web.v2'));
  expect(await runKubernetesImages(chunks(list(items)), [])).toBe(0);
  expect(stdout).toHaveBeenCalledTimes(1);
  const output = String(stdout.mock.calls[0][0]);
  const entries = parseImageListFile(output);
  expect(entries).toHaveLength(10);
  expect(entries[0]).toEqual({
    name: 'default__deployment__web__app',
    image: 'nginx:1.27',
    labels: {},
  });
  expect(entries[7].name).toBe('default__cronjob__web__init');
  expect(entries[8].name).toBe('other__deployment__web.v2__app');
  expect(yaml.parse(output)).toEqual(entries.map(({ name, image }) => ({ name, image })));
  expect(stderr).not.toHaveBeenCalled();
});
test('accepts empty lists and absent or empty init containers', async () => {
  const pod = { containers: [{ name: 'app', image: 'nginx' }] };
  for (const value of [
    list([]),
    list([{ ...workload(), spec: { template: { spec: pod } } }]),
    list([{ ...workload(), spec: { template: { spec: { ...pod, initContainers: [] } } } }]),
    { ...list([]), metadata: { continue: '' } },
    { ...list([]), metadata: {} },
  ]) {
    expect(await runKubernetesImages(chunks(value), [])).toBe(0);
  }
  expect(stdout.mock.calls[0][0]).toBe('[]\n');
});
test.each(['--help', '-h'])('prints help for %s without reading stdin', async (arg) => {
  expect(await runKubernetesImages(bytes(), [arg])).toBe(0);
  expect(stdout).toHaveBeenCalledWith(expect.stringContaining('kubectl get deployments'));
  expect(stderr).not.toHaveBeenCalled();
});
test.each([
  { args: ['secret-argument'] },
  { args: ['--help', '--apply'] },
  { args: ['-h', 'extra'] },
])('rejects arguments safely: $args', async ({ args }) => {
  expect(await runKubernetesImages(bytes(), args)).toBe(2);
  expect(stdout).not.toHaveBeenCalled();
  expect(stderr).toHaveBeenCalledWith('kubernetes-images: unsupported arguments; use --help.\n');
});
const invalidLists: unknown[] = [
  null,
  [],
  {},
  { kind: 'Pod', items: [] },
  { kind: 'List', items: {} },
  { ...list(), metadata: null },
  { ...list(), metadata: { continue: 'secret' } },
  list([null]),
  list([[]]),
  list([{ kind: 1 }]),
  list([workload('Pod')]),
  list([{ ...workload(), metadata: {} }]),
  list([{ ...workload(), metadata: { namespace: 'default', name: 'a__b' } }]),
  list([{ ...workload(), spec: {} }]),
  list([{ ...workload('CronJob'), spec: { jobTemplate: {} } }]),
  list([workload(), workload()]),
];
for (const containers of [
  undefined,
  [],
  {},
  [null],
  [{ name: 'app' }],
  [{ name: 'app', image: '' }],
  [{ name: 'app', image: 'secret@sha256:abc' }],
  [{ name: 'app', image: 'secret value' }],
  [{ name: 'app', image: ':bad' }],
  [{ name: 'bad/name', image: 'nginx' }],
]) {
  invalidLists.push(list([{ ...workload(), spec: { template: { spec: { containers } } } }]));
}
for (const initContainers of [null, [{ name: 'app', image: 'busybox' }]]) {
  invalidLists.push(
    list([
      {
        ...workload(),
        spec: {
          template: {
            spec: {
              containers: [{ name: 'app', image: 'nginx' }],
              initContainers,
            },
          },
        },
      },
    ]),
  );
}
test.each(invalidLists.map((value, index) => ({ value, index })))(
  'fails closed on malformed list $index',
  async ({ value }) => {
    expect(await runKubernetesImages(chunks(value), [])).toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0][0]).not.toContain('secret');
  },
);
test('rejects malformed JSON, empty input and invalid UTF-8 without exposing source', async () => {
  for (const data of [Buffer.from('{secret'), Buffer.alloc(0), Buffer.from([0xff])]) {
    expect(await runKubernetesImages(bytes(data), [])).toBe(1);
  }
  expect(stdout).not.toHaveBeenCalled();
  expect(stderr.mock.calls.flat().join('')).not.toContain('secret');
});
test('enforces the byte limit across chunks, accepting exactly 16 MiB', async () => {
  const content = Buffer.from(JSON.stringify(list([])));
  const padding = Buffer.alloc(16 * 1024 * 1024 - content.length, 32);
  expect(await runKubernetesImages(bytes(content, padding), [])).toBe(0);
  stdout.mockClear();
  expect(await runKubernetesImages(bytes(content, padding, Buffer.from(' ')), [])).toBe(1);
  expect(stdout).not.toHaveBeenCalled();
});
test('handles failed stdin without emitting its error or partial entries', async () => {
  async function* failing() {
    yield Buffer.from(JSON.stringify(list()));
    throw new Error('secret stream details');
  }
  expect(await runKubernetesImages(failing(), [])).toBe(1);
  expect(stdout).not.toHaveBeenCalled();
  expect(stderr.mock.calls[0][0]).not.toContain('secret');
});

test('ignores unrelated secret fields and decodes UTF-8 split across chunks', async () => {
  const document = {
    ...list([{ ...workload(), secret: 'private-value' }]),
    metadata: { note: 'é', credentials: 'private-value' },
  };
  const data = Buffer.from(JSON.stringify(document));
  const split = data.indexOf(Buffer.from('é')) + 1;
  expect(await runKubernetesImages(bytes(data.subarray(0, split), data.subarray(split)), [])).toBe(
    0,
  );
  expect(String(stdout.mock.calls[0][0])).not.toContain('private-value');
  expect(stderr).not.toHaveBeenCalled();
});

test('a pinned init image after valid entries prevents all output', async () => {
  const item = workload();
  const spec = item.spec as {
    template: { spec: { initContainers: { name: string; image: string }[] } };
  };
  spec.template.spec.initContainers[0].image = 'private-image@sha256:abc';
  expect(await runKubernetesImages(chunks(list([workload('DaemonSet'), item])), [])).toBe(1);
  expect(stdout).not.toHaveBeenCalled();
  expect(stderr.mock.calls[0][0]).not.toContain('private-image');
});

test('help and invalid arguments never consume stdin', async () => {
  const iterator = vi.fn(() => {
    throw new Error('Must not read stdin');
  });
  const input = { [Symbol.asyncIterator]: iterator };
  expect(await runKubernetesImages(input, ['--help'])).toBe(0);
  expect(await runKubernetesImages(input, ['--apply'])).toBe(2);
  expect(iterator).not.toHaveBeenCalled();
});
