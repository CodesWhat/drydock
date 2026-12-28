import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import yaml from 'yaml';

import { getWorkflowStep, loadWorkflow } from './workflow-test-utils';

const workflowPath = fileURLToPath(
  new URL('../workflows/hardened-image-build.yml', import.meta.url),
);
const dockerfilePath = fileURLToPath(new URL('../../Dockerfile', import.meta.url));
const jobId = 'hardened-build';

const dockerfile = readFileSync(dockerfilePath, 'utf8');

/** Logical instructions of one stage, from its FROM line up to the next FROM. */
function stageInstructions(stageName: string): string[] {
  const lines = dockerfile.split('\n');
  const start = lines.findIndex((line) => new RegExp(`^FROM .* AS ${stageName}$`).test(line));
  expect(start).toBeGreaterThanOrEqual(0);
  const instructions: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^FROM /.test(line)) {
      break;
    }
    if (line.trim() === '' || line.trim().startsWith('#')) {
      continue;
    }
    instructions.push(line.trim().split(/\s+/)[0].toUpperCase());
  }
  return instructions;
}

describe('Dockerfile hardened target', () => {
  test('the last stage stays the default release image', () => {
    const stages = [...dockerfile.matchAll(/^FROM .* AS (\S+)$/gm)].map((match) => match[1]);

    expect(stages.at(-1)).toBe('release');
    expect(stages.indexOf('hardened')).toBeGreaterThanOrEqual(0);
    expect(stages.indexOf('hardened')).toBeLessThan(stages.indexOf('release'));
  });

  test('the base is a DHI Node 24 alpine runtime pinned by digest, declared before the first FROM', () => {
    const arg = /^ARG HARDENED_BASE_IMAGE=(dhi\.io\/node:24-alpine3\.24@sha256:[0-9a-f]{64})$/m;
    const argMatch = arg.exec(dockerfile);

    expect(argMatch).not.toBeNull();
    expect(argMatch?.index).toBeLessThan(dockerfile.search(/^FROM /m));
    expect(dockerfile).toMatch(/^FROM \$\{HARDENED_BASE_IMAGE\} AS hardened$/m);
    // Every node image named anywhere (ARG, FROM, COPY --from), from any host.
    const nodeTags = dockerfile
      .split(/[\s=,]+/)
      .map((word) => word.split('@')[0].split(':'))
      .filter(([name, tag]) => tag !== undefined && name.split('/').at(-1) === 'node')
      .map(([, tag]) => tag);
    expect(nodeTags).toContain('24-alpine3.24');
    expect(nodeTags.filter((tag) => tag.includes('-dev'))).toEqual([]);
  });

  test('the final stage has no RUN, because the base has no shell', () => {
    const instructions = stageInstructions('hardened');

    expect(instructions).toContain('COPY');
    expect(instructions).not.toContain('RUN');
    expect(instructions).not.toContain('SHELL');
  });

  test('runs as 1000 behind static tini and the Node entrypoint, with an exec-form healthcheck', () => {
    const hardened = dockerfile.slice(dockerfile.indexOf(' AS hardened\n'));
    const hardenedStage = hardened.slice(0, hardened.indexOf('# Release stage'));

    expect(hardenedStage).toMatch(/^USER 1000:1000$/m);
    expect(hardenedStage).toMatch(
      /^ENTRYPOINT \["tini", "-g", "--", "node", "dist\/entrypoint\.js"\]$/m,
    );
    expect(hardenedStage).toMatch(
      /^HEALTHCHECK --interval=30s --timeout=5s CMD \["\/bin\/healthcheck"\]$/m,
    );
    expect(hardenedStage).toMatch(/^COPY LICENSE NOTICE \/$/m);
  });

  test('tini is a checksummed static binary fetched on the build platform for the target arch', () => {
    const rootfs = dockerfile.slice(dockerfile.indexOf(' AS hardened-rootfs\n'));
    const rootfsStage = rootfs.slice(0, rootfs.indexOf('FROM healthcheck-build'));

    expect(dockerfile).toMatch(
      /^FROM --platform=\$BUILDPLATFORM alpine:3\.24@sha256:\S+ AS hardened-rootfs$/m,
    );
    expect(rootfsStage).toMatch(/ARG TINI_SHA256_AMD64=[0-9a-f]{64}/);
    expect(rootfsStage).toMatch(/ARG TINI_SHA256_ARM64=[0-9a-f]{64}/);
    expect(rootfsStage).toContain('tini-static-${TARGETARCH}');
    expect(rootfsStage).toContain('sha256sum -c -');
    expect(rootfsStage).toContain('chmod 0700 /rootfs/store');
  });

  test('healthcheck is rebuilt against the DHI Node path, not the default image path', () => {
    expect(dockerfile).toContain(`-DHEALTHCHECK_NODE_PATH='"/usr/bin/node"'`);
    expect(dockerfile).toMatch(
      /^COPY --from=hardened-healthcheck-build \/bin\/healthcheck-hardened \/bin\/healthcheck$/m,
    );
  });
});

describe('hardened-image-build workflow', () => {
  const workflow = loadWorkflow(workflowPath);

  test('is dispatch-only with empty workflow permissions and read-only job permissions', () => {
    expect(workflow.on).toEqual({ workflow_dispatch: null });
    expect(workflow).toMatchObject({ permissions: {} });
    expect(workflow.jobs?.[jobId]?.permissions).toEqual({ contents: 'read' });
  });

  test('checks out without persisting credentials', () => {
    expect(getWorkflowStep(workflowPath, jobId, 'Checkout')?.with?.['persist-credentials']).toBe(
      false,
    );
  });

  test('logs in to dhi.io with the DHI secrets', () => {
    const step = getWorkflowStep(workflowPath, jobId, 'Log in to dhi.io');

    expect(step?.with).toMatchObject({
      registry: 'dhi.io',
      username: '${{ secrets.DHI_USERNAME }}',
      password: '${{ secrets.DHI_PASSWORD }}',
    });
  });

  test('builds the hardened target for both architectures without pushing', () => {
    const step = getWorkflowStep(
      workflowPath,
      jobId,
      'Build hardened target (linux/amd64, linux/arm64, no push)',
    );
    const command = String(step?.with?.command ?? '');

    expect(command).toContain('--target hardened');
    expect(command).toContain('--platform linux/amd64,linux/arm64');
    expect(command).not.toContain('--push');
  });

  test('loads an arm64 image so the architecture check can run both platforms', () => {
    const step = getWorkflowStep(
      workflowPath,
      jobId,
      'Build hardened target for the architecture check (linux/arm64, loaded)',
    );
    const command = String(step?.with?.command ?? '');

    expect(command).toContain('--target hardened');
    expect(command).toContain('--platform linux/arm64');
    expect(command).toContain('--load');
    expect(command).toContain('--tag "${SMOKE_IMAGE_ARM64}"');
  });

  test('checks the shipped binaries on both platforms with the shell-less flavor', () => {
    const steps = loadWorkflow(workflowPath).jobs?.[jobId]?.steps ?? [];
    const names = steps.map((step) => step.name);
    const step = getWorkflowStep(
      workflowPath,
      jobId,
      'Check the shipped binaries match their platform (no shell in the image)',
    );

    expect(step?.run).toContain(
      'scripts/check-image-arch.sh "${SMOKE_IMAGE}" linux/amd64 hardened',
    );
    expect(step?.run).toContain(
      'scripts/check-image-arch.sh "${SMOKE_IMAGE_ARM64}" linux/arm64 hardened',
    );
    // It needs both images built, and the container smoke runs after it.
    const at = names.indexOf(
      'Check the shipped binaries match their platform (no shell in the image)',
    );
    expect(at).toBeGreaterThan(
      names.indexOf('Build hardened target for the architecture check (linux/arm64, loaded)'),
    );
    expect(at).toBeGreaterThan(
      names.indexOf('Build hardened target for the smoke test (linux/amd64, loaded)'),
    );
    expect(at).toBeLessThan(
      names.indexOf('Smoke test (read-only socket mount, group_add, custom port)'),
    );
  });

  test('smoke test mounts the socket read-only, adds its group and waits for healthy', () => {
    const run = getWorkflowStep(
      workflowPath,
      jobId,
      'Smoke test (read-only socket mount, group_add, custom port)',
    )?.run;

    expect(run).toContain(`stat -c '%g'`);
    expect(run).toContain('--group-add "${socket_gid}"');
    expect(run).toContain('"${socket}:/var/run/docker.sock:ro"');
    expect(run).toContain('DD_SERVER_PORT=${SMOKE_PORT}');
    expect(run).toContain('.State.Health.Status');
    expect(run).toContain('/health');
  });

  test('always removes the smoke container', () => {
    const step = getWorkflowStep(workflowPath, jobId, 'Remove smoke container');

    expect(step?.if).toBe('${{ always() }}');
    expect(step?.run).toContain('docker rm --force');
  });
});

describe('hardened image Grype gate', () => {
  const grypeConfigPath = fileURLToPath(new URL('../../.grype-hardened.yaml', import.meta.url));
  const securityGrypePath = fileURLToPath(
    new URL('../workflows/security-grype.yml', import.meta.url),
  );
  const gateName = 'Grype gate (empty ignore list, DHI VEX applied)';
  const stepNames = () =>
    (loadWorkflow(workflowPath).jobs?.[jobId]?.steps ?? []).map((step) => step.name);

  test('the config has an empty ignore list and no VEX documents of its own', () => {
    const config = yaml.parse(readFileSync(grypeConfigPath, 'utf8')) as Record<string, unknown>;

    expect(config.ignore).toEqual([]);
    expect(Object.keys(config)).toEqual(['ignore']);
  });

  test('fetches the DHI VEX for the base image the Dockerfile pins, from the registry', () => {
    const step = getWorkflowStep(
      workflowPath,
      jobId,
      'Fetch the DHI VEX statements for the base image',
    );

    expect(step?.id).toBe('vex');
    expect(step?.run).toContain("awk -F= '/^ARG HARDENED_BASE_IMAGE=/ { print $2 }' Dockerfile");
    expect(step?.run).toContain(
      'docker scout vex get "registry://${base_image}" --output "${vex_path}"',
    );
    expect(step?.run).toContain('openvex');
    expect(step?.run).toContain('.statements | type == "array"');
    expect(step?.run).toContain('echo "path=${vex_path}" >> "$GITHUB_OUTPUT"');
  });

  test('installs a pinned, checksummed Docker Scout CLI with bounded downloads', () => {
    const step = getWorkflowStep(workflowPath, jobId, 'Install Docker Scout CLI');

    expect(step?.env?.SCOUT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(step?.env?.SCOUT_LINUX_AMD64_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(step?.run).toContain('sha256sum --check --strict');
    expect(step?.run).toContain('--connect-timeout 20 --max-time 60');
    expect(step?.run).toContain('--retry 3 --retry-max-time 180');
    expect(step?.run).toContain('--output "${archive}"');
    expect(step?.run).toContain(
      'releases/download/v${SCOUT_VERSION}/docker-scout_${SCOUT_VERSION}_linux_amd64.tar.gz',
    );
    expect(step?.run).toContain('${HOME}/.docker/cli-plugins');
  });

  test('gates the loaded image with the empty-ignore config and the fetched VEX', () => {
    const step = getWorkflowStep(workflowPath, jobId, gateName);

    expect(step?.with).toMatchObject({
      image: '${{ env.SMOKE_IMAGE }}',
      config: '${{ github.workspace }}/.grype-hardened.yaml',
      vex: '${{ steps.vex.outputs.path }}',
      'severity-cutoff': 'high',
      'fail-build': true,
    });
  });

  test('uses the same pinned Grype action and cutoff as the default image scan', () => {
    const gate = getWorkflowStep(workflowPath, jobId, gateName);
    const defaultScan = getWorkflowStep(
      securityGrypePath,
      'grype-image',
      'Run Grype vulnerability scanner',
    );

    expect(gate?.uses).toBe(defaultScan?.uses);
    expect(gate?.with?.['severity-cutoff']).toBe(defaultScan?.with?.['severity-cutoff']);
    expect(gate?.with?.['fail-build']).toBe(defaultScan?.with?.['fail-build']);
  });

  test('has no ignore, config or env escape hatch around the gate', () => {
    const step = getWorkflowStep(workflowPath, jobId, gateName);

    expect(step?.['continue-on-error']).toBeUndefined();
    expect(step?.if).toBeUndefined();
    expect(step?.env).toBeUndefined();
    expect(JSON.stringify(step?.with)).not.toContain('.grype.yaml');
  });

  test('logs in to dhi.io, installs Scout and fetches the VEX before the gate runs on a built image', () => {
    const names = stepNames();
    const gate = names.indexOf(gateName);

    expect(names.indexOf('Log in to dhi.io')).toBeLessThan(
      names.indexOf('Fetch the DHI VEX statements for the base image'),
    );
    expect(names.indexOf('Install Docker Scout CLI')).toBeLessThan(
      names.indexOf('Fetch the DHI VEX statements for the base image'),
    );
    expect(names.indexOf('Fetch the DHI VEX statements for the base image')).toBeLessThan(gate);
    expect(
      names.indexOf('Build hardened target for the smoke test (linux/amd64, loaded)'),
    ).toBeLessThan(gate);
    // The gate runs after both smoke tests, so a base-image CVE with no fix yet
    // still lets the run prove the image starts and keeps its store.
    expect(
      names.indexOf('Smoke test (read-only socket mount, group_add, custom port)'),
    ).toBeLessThan(gate);
    expect(
      names.indexOf(
        'Store smoke (sqlite and WAL files on a volume, healthy, reopens after restart)',
      ),
    ).toBeLessThan(gate);
  });
});

describe('hardened image sqlite store smoke', () => {
  const storeStepName =
    'Store smoke (sqlite and WAL files on a volume, healthy, reopens after restart)';
  const run = () => String(getWorkflowStep(workflowPath, jobId, storeStepName)?.run ?? '');

  test('runs the image with a /store volume, the read-only socket and its own port and container', () => {
    const script = run();
    const env = loadWorkflow(workflowPath).env ?? {};

    expect(script).toContain('-v "${STORE_SMOKE_VOLUME}:/store"');
    expect(script).toContain('"${socket}:/var/run/docker.sock:ro"');
    expect(script).toContain('--group-add "${socket_gid}"');
    expect(script).toContain('"${SMOKE_IMAGE}"');
    // A volume and container of their own, so it can't collide with the first smoke.
    expect(env.STORE_SMOKE_CONTAINER).not.toBe(env.SMOKE_CONTAINER);
    expect(env.STORE_SMOKE_PORT).not.toBe(env.SMOKE_PORT);
    expect(env.STORE_SMOKE_VOLUME).toBeTruthy();
  });

  test('needs no shell in the image: files are read with docker cp as a tar stream', () => {
    const script = run();

    expect(script).toContain('docker cp "${STORE_SMOKE_CONTAINER}:/store/$1" -');
    expect(script).not.toMatch(/docker exec/);
    expect(script).not.toMatch(/--entrypoint (ba)?sh/);
  });

  test('requires dd.sqlite with content and its -wal file after the first start', () => {
    const script = run();

    expect(script).toContain('size_before="$(store_file_size dd.sqlite)"');
    expect(script).toContain('dd.sqlite is missing or empty in the /store volume');
    expect(script).toContain('store_file_exists dd.sqlite-wal');
    expect(script).toContain('dd.sqlite-wal is missing, so the store is not running in WAL mode');
  });

  test('waits for healthy on the image HEALTHCHECK before and after the restart', () => {
    const script = run();

    expect(script).toContain('.State.Health.Status');
    expect(script.match(/wait_healthy \|\|/g)).toHaveLength(2);
    expect(script).toContain('/health');
    expect(script).toContain('docker restart --time 30 "${STORE_SMOKE_CONTAINER}"');
    expect(script.indexOf('docker restart')).toBeGreaterThan(script.indexOf('size_before='));
  });

  test('proves the restart happened and the store was reopened, not recreated', () => {
    const script = run();

    expect(script).toContain('{{.State.StartedAt}}');
    expect(script).toContain('the container did not restart');
    expect(script).toContain('if [ "${size_after:-0}" -lt "${size_before}" ]');
    expect(script).toContain('the store was recreated, not reopened');
    // The WAL file has to be back after the restart as well.
    expect(script.lastIndexOf('store_file_exists dd.sqlite-wal')).toBeGreaterThan(
      script.indexOf('docker restart'),
    );
  });

  test('runs after the first smoke and always cleans up its container and volume', () => {
    const names = (loadWorkflow(workflowPath).jobs?.[jobId]?.steps ?? []).map((step) => step.name);
    const cleanup = getWorkflowStep(workflowPath, jobId, 'Remove store smoke container and volume');
    const log = getWorkflowStep(workflowPath, jobId, 'Show store smoke container log');

    expect(names.indexOf(storeStepName)).toBeGreaterThan(
      names.indexOf('Smoke test (read-only socket mount, group_add, custom port)'),
    );
    expect(cleanup?.if).toBe('${{ always() }}');
    expect(cleanup?.run).toContain('docker rm --force "${STORE_SMOKE_CONTAINER}"');
    expect(cleanup?.run).toContain('docker volume rm --force "${STORE_SMOKE_VOLUME}"');
    expect(log?.if).toBe('${{ always() }}');
    expect(log?.run).toContain('docker logs "${STORE_SMOKE_CONTAINER}"');
  });
});
