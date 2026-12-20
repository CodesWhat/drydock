import { fileURLToPath } from 'node:url';

import { getWorkflowStep, loadWorkflow } from './workflow-test-utils';

const workflowPath = fileURLToPath(new URL('../workflows/podman-smoke.yml', import.meta.url));
const jobId = 'podman-smoke';

interface PodmanSmokeJob {
  permissions?: Record<string, string>;
  strategy?: {
    'fail-fast'?: boolean;
    matrix?: { podman?: string[] };
  };
}

function getJob(): PodmanSmokeJob {
  return loadWorkflow(workflowPath).jobs?.[jobId] as PodmanSmokeJob;
}

describe('podman-smoke workflow', () => {
  test('runs the runner Podman and Podman 6 as separate matrix legs', () => {
    const strategy = getJob().strategy;

    expect(strategy?.matrix?.podman).toEqual(['runner', 'static-6']);
    expect(strategy?.['fail-fast']).toBe(false);
  });

  test('keeps workflow-level permissions empty', () => {
    expect(loadWorkflow(workflowPath)).toMatchObject({ permissions: {} });
    expect(getJob().permissions).toEqual({ contents: 'read' });
  });

  test('installs a pinned podman-static release only on the static-6 leg', () => {
    const step = getWorkflowStep(workflowPath, jobId, 'Install Podman 6 (podman-static)');

    expect(step?.if).toBe("matrix.podman == 'static-6'");
    expect(step?.env?.PODMAN_STATIC_VERSION).toMatch(/^v6\.2\.\d+$/);
    expect(step?.run).toContain('mgoltzsche/podman-static/releases/download/');
    expect(step?.run).toContain('podman-linux-amd64.tar.gz');
  });

  test('verifies a pinned sha256 before extracting the archive', () => {
    const step = getWorkflowStep(workflowPath, jobId, 'Install Podman 6 (podman-static)');
    const run = step?.run ?? '';

    expect(step?.env?.PODMAN_STATIC_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(run).toContain('sha256sum --check --strict');
    expect(run.indexOf('sha256sum --check')).toBeLessThan(run.indexOf('tar -xzf'));
  });

  test('stops and masks the runner podman socket before installing over it', () => {
    const run = getWorkflowStep(workflowPath, jobId, 'Install Podman 6 (podman-static)')?.run ?? '';

    expect(run).toContain('systemctl stop podman.socket podman.service');
    expect(run).toContain('systemctl mask podman.socket podman.service');
    expect(run.indexOf('systemctl mask')).toBeLessThan(run.indexOf('cp -r'));
    expect(run).toContain('grep -F "podman version ${PODMAN_STATIC_VERSION#v}"');
  });

  test('selects and verifies the bundled OCI runtime on Podman 6 only', () => {
    const step = getWorkflowStep(workflowPath, jobId, 'Install Podman 6 (podman-static)');
    const run = step?.run ?? '';
    expect(step?.if).toBe("matrix.podman == 'static-6'");
    expect(run).toContain('crun = ["/usr/local/bin/crun"]');
    expect(run).toContain(
      "podman info --format '{{.Host.OCIRuntime.Path}}' | grep -Fx /usr/local/bin/crun",
    );
    expect(run.indexOf('cp -r')).toBeLessThan(run.indexOf('podman info'));
  });

  test('writes the client and server version to the step summary for both legs', () => {
    const step = getWorkflowStep(workflowPath, jobId, 'Record Podman version');

    expect(step?.if).toBeUndefined();
    expect(step?.run).toContain('podman version');
    expect(step?.run).toContain('>> "${GITHUB_STEP_SUMMARY}"');
    expect(step?.env?.PODMAN_LEG).toBe('${{ matrix.podman }}');
  });

  test('never interpolates matrix values directly into a run script', () => {
    const steps = loadWorkflow(workflowPath).jobs?.[jobId]?.steps ?? [];

    for (const step of steps) {
      expect(step.run ?? '').not.toContain('${{');
    }
  });
});
