import {
  createMockLog,
  createSecurityConfiguration,
  createTriggerContainer,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';

registerCommonDockerBeforeEach();
const { mockGetSecurityConfiguration } = getDockerTestMocks();

const DISPATCHED = `sha256:${'a'.repeat(64)}`;
const RETAGGED = `sha256:${'b'.repeat(64)}`;
const LOCAL_IMAGE_ID = `sha256:${'c'.repeat(64)}`;

const logs = () => createMockLog('info', 'warn', 'debug');

describe('dispatched digest guard on a pulled image', () => {
  const dispatchedContainer = () =>
    createTriggerContainer({ dispatchedDigest: { digest: DISPATCHED } });
  const retaggedApi = () => ({
    getImage: vi.fn(() => ({
      inspect: vi.fn().mockResolvedValue({
        Id: LOCAL_IMAGE_ID,
        RepoDigests: [`nginx@${RETAGGED}`],
      }),
    })),
  });

  test('aborts an update when the agent pulled a digest other than the dispatched one', async () => {
    mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
    await expect(
      docker.bindPulledImageIdentity(retaggedApi(), 'nginx:4.5.6', dispatchedContainer(), logs()),
    ).rejects.toThrow(/dispatched/i);
  });

  test('a caller that names the image itself is not held to the dispatched digest', async () => {
    mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
    await expect(
      docker.bindPulledImageIdentity(
        retaggedApi(),
        'nginx:4.5.6',
        dispatchedContainer(),
        logs(),
        {},
      ),
    ).resolves.toEqual({ imageIdentity: `nginx:4.5.6@${RETAGGED}` });
  });
});

describe('selectPulledRepoDigest tie-break inputs', () => {
  const select = (
    candidates: string[],
    reference: string,
    preferredDigest: string | undefined,
    warn = vi.fn(),
  ) =>
    (
      docker as unknown as {
        selectPulledRepoDigest: (...args: unknown[]) => Promise<string | undefined>;
      }
    ).selectPulledRepoDigest(
      candidates,
      createTriggerContainer(),
      { info: vi.fn(), warn },
      { reference, parsedImage: {}, tag: undefined },
      { preferredDigest, callerPinned: true },
    );

  test('a reference with no digest part is not matched against the candidates', async () => {
    const first = `repo@${DISPATCHED}`;
    const second = `repo@${RETAGGED}`;
    // The reference text equals one candidate's digest but carries no "@", so it names no manifest.
    await expect(select([first, second], DISPATCHED, undefined)).resolves.toBeUndefined();
  });

  test('a preferred digest that is not a sha256 digest is ignored', async () => {
    const first = 'repo@not-a-digest';
    const second = 'repo@also-not-a-digest';
    await expect(select([first, second], 'repo:1', 'also-not-a-digest')).resolves.toBeUndefined();
  });

  test('a well formed preferred digest picks its candidate', async () => {
    const first = `repo@${DISPATCHED}`;
    const second = `repo@${RETAGGED}`;
    await expect(select([first, second], 'repo:1', RETAGGED)).resolves.toBe(second);
  });
});
