/**
 * Smoke test: drydock's own Docker client code against a real Podman API socket.
 *
 * Skipped unless DD_TEST_PODMAN_SOCKET points at a Podman Docker-compatible
 * socket (the `Podman: API smoke` job in ci-verify.yml starts one with
 * `podman system service`). The regular suite and its coverage thresholds never
 * see it run.
 *
 * It drives the same code the product uses: the Docker watcher's client setup
 * and label mapping, the Docker trigger's pull/create/start/stop/remove
 * methods, the stats collector and the container log reader.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { containerStopArgs } from '../../../agent/portwing-request-timeout.js';
import { demuxDockerStream, getBoundedLocalDockerLogs } from '../../../api/container/logs.js';
import logger from '../../../log/index.js';
import type { ContainerStatsSnapshot } from '../../../stats/calculation.js';
import { createContainerStatsCollector } from '../../../stats/collector.js';
import DockerTrigger from '../../../triggers/providers/docker/Docker.js';
import { buildContainerWatchFilter, shouldWatchContainer } from './container-filter.js';
import { getDockerWatcherRegistryId, getLabel } from './container-init.js';
import DockerWatcher from './Docker.js';
import { ddActionInclude, ddWatch } from './label.js';
import { detectPodmanCompatibility } from './podman-detection.js';

const podmanSocket = process.env.DD_TEST_PODMAN_SOCKET;

// Pinned by digest, the same way CI pins its other images: the multi-arch index
// of busybox 1.37.0. Served from mirrors of Docker Hub to stay clear of its
// anonymous pull limit. ECR Public limits shared runners too, so there are two.
const SMOKE_IMAGE_DIGEST =
  'sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec';
const SMOKE_IMAGE = `public.ecr.aws/docker/library/busybox@${SMOKE_IMAGE_DIGEST}`;
const FALLBACK_SMOKE_IMAGE = `mirror.gcr.io/library/busybox@${SMOKE_IMAGE_DIGEST}`;
const SMOKE_LOG_MARKER = 'drydock-podman-smoke-marker';
const WATCHER_NAME = 'podman';

const SNAPSHOT_TIMEOUT_MS = 30_000;
const LOG_TIMEOUT_MS = 20_000;
// Podman spends about 100 seconds on its own retries before the fallback pull starts.
const PULL_TEST_TIMEOUT_MS = 300_000;
const TEST_TIMEOUT_MS = 60_000;

const logContainer = logger.child({ component: 'podman-smoke' });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  description: string,
  timeoutMs: number,
  probe: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await probe();
      if (result !== undefined) {
        return result;
      }
    } catch (error: unknown) {
      lastError = error;
    }
    await sleep(500);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${description}${
      lastError ? ` (last error: ${String(lastError)})` : ''
    }`,
  );
}

describe.skipIf(!podmanSocket)('Podman API smoke (DD_TEST_PODMAN_SOCKET)', () => {
  const containerName = `dd-podman-smoke-${randomBytes(4).toString('hex')}`;
  // The constructor is protected on the Watcher base class; tests build it directly.
  const watcher = new (DockerWatcher as unknown as new () => DockerWatcher)();
  const trigger = new DockerTrigger();
  let smokeImage = SMOKE_IMAGE;
  let containerId: string | undefined;

  const getHandle = () => watcher.dockerApi.getContainer(containerId as string);

  beforeAll(async () => {
    // Same client construction the product runs at watcher init: socket path,
    // API version probe against /version, and the redirect guard.
    watcher.kind = 'watcher';
    watcher.type = 'docker';
    watcher.name = WATCHER_NAME;
    watcher.log = logContainer;
    watcher.configuration = watcher.validateConfiguration({
      socket: podmanSocket as string,
      watchbydefault: false,
    } as never);
    await watcher.initWatcher();

    trigger.log = logContainer;
    trigger.configuration = {} as never;
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (!watcher.dockerApi || !containerId) {
      return;
    }
    // Best effort: a failed run must not leave the container behind.
    await getHandle()
      .remove({ force: true })
      .catch(() => undefined);
  }, TEST_TIMEOUT_MS);

  test('detects the daemon as Podman through the real client', async () => {
    const detection = { dockerApi: watcher.dockerApi, log: logContainer };
    await detectPodmanCompatibility(detection);
    const version = await watcher.dockerApi.version();
    // Printed so the run records exactly which Podman answered.
    console.log(
      `Podman API under test: ${JSON.stringify({
        Version: version.Version,
        ApiVersion: version.ApiVersion,
        Components: (version.Components ?? []).map((c: { Name: string; Version: string }) => ({
          Name: c.Name,
          Version: c.Version,
        })),
      })}`,
    );
    expect((detection as { isPodman?: boolean }).isPodman).toBe(true);
  });

  test(
    'pulls the pinned image by digest',
    async () => {
      try {
        await trigger.pullImage(watcher.dockerApi, undefined, smokeImage, logContainer);
      } catch (error: unknown) {
        if (!/toomanyrequests|429/i.test(String(error))) {
          throw error;
        }
        smokeImage = FALLBACK_SMOKE_IMAGE;
        await trigger.pullImage(watcher.dockerApi, undefined, smokeImage, logContainer);
      }

      const inspected = await watcher.dockerApi.getImage(smokeImage).inspect();
      expect(inspected.Id).toBeTruthy();
      expect(await trigger.isImageOnHost(watcher.dockerApi, smokeImage)).toBe(true);
    },
    PULL_TEST_TIMEOUT_MS,
  );

  test(
    'creates and starts a labelled container, and the watcher maps it',
    async () => {
      const handle = await trigger.createContainer(
        watcher.dockerApi,
        {
          name: containerName,
          Image: smokeImage,
          // Exits cleanly on SIGTERM so stop does not wait out the kill timeout.
          Cmd: [
            'sh',
            '-c',
            `echo ${SMOKE_LOG_MARKER}; trap 'exit 0' TERM; while true; do sleep 1; done`,
          ],
          // An access-grant label sends label resolution through the image
          // inspection path (image-label-provenance), which Podman must answer.
          Labels: {
            [ddWatch]: 'true',
            [ddActionInclude]: 'docker.smoke',
            'dd.display.name': 'Podman smoke',
          },
        },
        containerName,
        logContainer,
      );
      containerId = (handle as unknown as { id: string }).id;
      expect(containerId).toBeTruthy();

      await trigger.startContainer(handle, containerName, logContainer);

      const inspection = await trigger.inspectContainer(handle, logContainer);
      expect(inspection.State.Running).toBe(true);
      expect(inspection.Config.Labels[ddWatch]).toBe('true');

      // The watcher's listing: summary, label resolution (which inspects the
      // image by ID, an area where Podman differs) and the dd.watch filter.
      const summaries = (await watcher.dockerApi.listContainers({})) as unknown as Array<{
        Id: string;
        Names: string[];
        Labels: Record<string, string>;
        ImageID?: string;
      }>;
      const summary = summaries.find((candidate) => candidate.Id === containerId);
      expect(summary).toBeDefined();
      expect(summary?.Names).toContain(`/${containerName}`);

      const labels = await watcher.getEffectiveContainerLabels(summary as never, new Map());
      expect(getLabel(labels, ddWatch)).toBe('true');
      // Operator-set, not image-inherited, so it survives the provenance check.
      expect(getLabel(labels, ddActionInclude)).toBe('docker.smoke');
      expect(
        shouldWatchContainer(
          getLabel(labels, ddWatch),
          watcher.configuration.watchbydefault,
          buildContainerWatchFilter(watcher.configuration),
          summary?.Names,
          labels,
        ),
      ).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'reads a stats sample through the stats collector',
    async () => {
      const collector = createContainerStatsCollector({
        getContainerById: (id) =>
          id === containerId
            ? ({ id, name: containerName, watcher: WATCHER_NAME } as never)
            : undefined,
        getWatchers: () => ({
          [getDockerWatcherRegistryId(WATCHER_NAME)]: watcher,
        }),
        intervalSeconds: 1,
      });

      let release: (() => void) | undefined;
      let unsubscribe: (() => void) | undefined;
      try {
        const snapshotPromise = new Promise<ContainerStatsSnapshot>((resolve) => {
          unsubscribe = collector.subscribe(containerId as string, resolve);
        });
        release = collector.watch(containerId as string);

        const snapshot = await Promise.race([
          snapshotPromise,
          sleep(SNAPSHOT_TIMEOUT_MS).then(() => {
            throw new Error(`No stats sample within ${SNAPSHOT_TIMEOUT_MS}ms`);
          }),
        ]);

        expect(snapshot.containerId).toBe(containerId);
        expect(Number.isFinite(snapshot.cpuPercent)).toBe(true);
        expect(Number.isFinite(snapshot.memoryUsageBytes)).toBe(true);
        expect(Number.isFinite(snapshot.memoryPercent)).toBe(true);
        expect(Number.isNaN(Date.parse(snapshot.timestamp))).toBe(false);
      } finally {
        unsubscribe?.();
        release?.();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'reads container logs through the log reader',
    async () => {
      const logs = await waitFor('the log marker', LOG_TIMEOUT_MS, async () => {
        const payload = await getBoundedLocalDockerLogs(
          getHandle() as never,
          containerId as string,
          {
            stdout: true,
            stderr: true,
            follow: false,
            tail: 100,
            since: 0,
            timestamps: false,
          },
        );
        const text = demuxDockerStream(payload);
        return text.includes(SMOKE_LOG_MARKER) ? text : undefined;
      });

      expect(logs).toContain(SMOKE_LOG_MARKER);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'stops and removes the container, and it is gone',
    async () => {
      const handle = getHandle();
      const inspection = await trigger.inspectContainer(handle, logContainer);
      // Same stop call the update path makes, honouring any StopTimeout.
      expect(Array.isArray(containerStopArgs(inspection))).toBe(true);

      await trigger.stopContainer(handle, containerName, containerId, logContainer, inspection);
      const stopped = await handle.inspect();
      expect(stopped.State.Running).toBe(false);

      await trigger.removeContainer(handle, containerName, containerId, logContainer);

      const remaining = (await watcher.dockerApi.listContainers({
        all: true,
      })) as unknown as Array<{
        Id: string;
      }>;
      expect(remaining.some((candidate) => candidate.Id === containerId)).toBe(false);

      let inspectError: unknown;
      try {
        await handle.inspect();
      } catch (error: unknown) {
        inspectError = error;
      }
      expect(trigger.isContainerNotFoundError(inspectError)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );
});
