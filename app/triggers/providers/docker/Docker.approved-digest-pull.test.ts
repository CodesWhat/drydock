import {
  configurationValid,
  createMockLog,
  docker,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';
import { resetPullPacing } from './pull-pacing.js';

registerCommonDockerBeforeEach();

const APPROVED = `sha256:${'a'.repeat(64)}`;

function dockerApiWithTag() {
  const tag = vi.fn().mockResolvedValue(undefined);
  const dockerApi = {
    pull: vi.fn().mockResolvedValue({}),
    getImage: vi.fn().mockReturnValue({ tag }),
    modem: {
      followProgress: vi.fn((_stream, done) => done(null, [])),
    },
  };
  return { dockerApi, tag };
}

beforeEach(() => {
  resetPullPacing();
  (docker.pullImage as unknown as { mockRestore?: () => void }).mockRestore?.();
});

afterEach(() => {
  resetPullPacing();
  docker.configuration = { ...configurationValid };
});

test('pulls a digest-bound approval by its digest, then points the tag at that image', async () => {
  const { dockerApi, tag } = dockerApiWithTag();
  const logContainer = createMockLog('info', 'warn', 'debug');

  await docker.pullImage(dockerApi, undefined, 'registry/acme/web:2.0.0', logContainer, {
    approvedDigest: { digest: APPROVED, indexDigest: `sha256:${'c'.repeat(64)}` },
  });

  expect(dockerApi.pull).toHaveBeenCalledTimes(1);
  expect(dockerApi.pull.mock.calls[0][0]).toBe(`registry/acme/web@${APPROVED}`);
  expect(dockerApi.getImage).toHaveBeenCalledWith(`registry/acme/web@${APPROVED}`);
  expect(tag).toHaveBeenCalledWith({ repo: 'registry/acme/web', tag: '2.0.0' });
});

test('pulls by tag when the approval named no digest', async () => {
  const { dockerApi, tag } = dockerApiWithTag();
  const logContainer = createMockLog('info', 'warn', 'debug');

  await docker.pullImage(dockerApi, undefined, 'registry/acme/web:2.0.0', logContainer, {});
  await docker.pullImage(dockerApi, undefined, 'registry/acme/web:2.0.0', logContainer);

  expect(dockerApi.pull.mock.calls.map((call) => call[0])).toEqual([
    'registry/acme/web:2.0.0',
    'registry/acme/web:2.0.0',
  ]);
  expect(tag).not.toHaveBeenCalled();
});

test('fails the pull when the tag cannot be pointed at the approved image', async () => {
  const { dockerApi, tag } = dockerApiWithTag();
  tag.mockRejectedValue(new Error('tag failed'));
  const logContainer = createMockLog('info', 'warn', 'debug');

  await expect(
    docker.pullImage(dockerApi, undefined, 'registry/acme/web:2.0.0', logContainer, {
      approvedDigest: { digest: APPROVED },
    }),
  ).rejects.toThrow('tag failed');
});
