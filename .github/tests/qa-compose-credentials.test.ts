import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import yaml from 'yaml';

import { loadWorkflow } from './workflow-test-utils';

const repoFile = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const read = (path: string) => readFileSync(repoFile(path), 'utf8');

interface QaCompose {
  services: Record<string, { ports?: string[]; environment?: string[] }>;
}

const compose = yaml.parse(read('test/qa-compose.yml')) as QaCompose;
const drydock = compose.services.drydock;

function envValue(name: string): string | undefined {
  const entry = drydock.environment?.find((item) => item.startsWith(`${name}=`));
  return entry?.slice(name.length + 1);
}

describe('QA stack exposure', () => {
  test('publishes the controller on loopback unless a bind address is chosen', () => {
    // The stack mounts the Docker socket and runs a manual-action controller, so
    // a bare "3333:3000" mapping would listen on every host interface.
    expect(drydock.ports).toEqual([
      '${DD_PLAYWRIGHT_BIND:-127.0.0.1}:${DD_PLAYWRIGHT_PORT:-3333}:3000',
    ]);
  });

  test('no service in the stack publishes a host port on every interface', () => {
    // Portainer in this stack also mounts the Docker socket and starts with no
    // admin account, so the first visitor to an exposed port owns it.
    // Collapse ${VAR:-default} groups, then a bound mapping reads ip:host:container.
    const wildcard = Object.entries(compose.services).flatMap(([name, service]) =>
      (service.ports ?? [])
        .filter((port) => port.replaceAll(/\$\{[^}]*\}/gu, 'v').split(':').length < 3)
        .map((port) => `${name}: ${port}`),
    );
    expect(wildcard).toEqual([]);
  });

  test('ships no checked-in password hash for any Basic account', () => {
    expect(read('test/qa-compose.yml')).not.toMatch(/argon2id\$\$/u);
  });

  test('leaves the webhook API off so no fixed bearer secret can drive updates', () => {
    // /api/webhook/update/:name authenticates on a bearer value alone and the
    // socket is mounted, so a checked-in secret there is a no-password update path.
    const names = (drydock.environment ?? []).map((item) => item.split('=')[0]);
    expect(names.filter((name) => name.startsWith('DD_SERVER_WEBHOOK'))).toEqual([]);
    expect(read('test/qa-compose.yml')).not.toContain('test-token-12345');
  });

  test.each([
    ['DD_AUTH_BASIC_ADMIN_HASH', 'DD_QA_ADMIN_HASH'],
    ['DD_AUTH_BASIC_TOTPE2E_HASH', 'DD_QA_TOTP_HASH'],
    ['DD_AUTH_BASIC_VIEWER_HASH', 'DD_QA_VIEWER_HASH'],
    ['DD_AUTH_BASIC_OPERATOR_HASH', 'DD_QA_OPERATOR_HASH'],
  ])('%s comes from the per-launch %s and refuses to start without it', (name, variable) => {
    expect(envValue(name)).toMatch(new RegExp(`^\\$\\{${variable}:\\?[^}]+\\}$`, 'u'));
  });

  test('the viewer and operator accounts carry their roles', () => {
    expect(envValue('DD_AUTH_BASIC_VIEWER_ROLE')).toBe('viewer');
    expect(envValue('DD_AUTH_BASIC_OPERATOR_ROLE')).toBe('operator');
  });
});

describe.each(['test/qa-proxy-compose.yml', 'test/qa-traefik-compose.yml'])(
  'sibling QA stack %s',
  (file) => {
    const sibling = yaml.parse(read(file)) as QaCompose;

    test('publishes no host port on every interface', () => {
      // Both stacks mount the Docker socket, and the Traefik one also serves
      // --api.insecure on 8080.
      const wildcard = Object.entries(sibling.services).flatMap(([name, service]) =>
        (service.ports ?? [])
          .filter((port) => port.replaceAll(/\$\{[^}]*\}/gu, 'v').split(':').length < 3)
          .map((port) => `${name}: ${port}`),
      );
      expect(wildcard).toEqual([]);
    });

    test('ships no checked-in password hash', () => {
      expect(read(file)).not.toMatch(/argon2id\$\$/u);
    });

    test('takes the admin hash from the per-launch DD_QA_ADMIN_HASH and refuses to start without it', () => {
      const entry = sibling.services.drydock.environment?.find((item) =>
        item.startsWith('DD_AUTH_BASIC_ADMIN_HASH='),
      );
      expect(entry).toMatch(/=\$\{DD_QA_ADMIN_HASH:\?[^}]+\}$/u);
    });
  },
);

describe('agent QA stack', () => {
  const agentStack = yaml.parse(read('test/qa-agent-test.yml')) as QaCompose;
  const controllerEnv = (name: string) =>
    agentStack.services.controller.environment
      ?.find((item) => item.startsWith(`${name}=`))
      ?.slice(name.length + 1);

  test('publishes the controller on loopback only', () => {
    // The controller mounts the Docker socket and runs as root.
    expect(agentStack.services.controller.ports).toEqual(['127.0.0.1:3334:3000']);
    const wildcard = Object.entries(agentStack.services).flatMap(([name, service]) =>
      (service.ports ?? [])
        .filter((port) => port.replaceAll(/\$\{[^}]*\}/gu, 'v').split(':').length < 3)
        .map((port) => `${name}: ${port}`),
    );
    expect(wildcard).toEqual([]);
  });

  test('ships no checked-in password hash or shared secret', () => {
    const source = read('test/qa-agent-test.yml');
    expect(source).not.toMatch(/argon2id\$\$/u);
    expect(source).not.toContain('test-agent-secret-123');
    expect(source).not.toContain('qa-agent-test-session');
  });

  test.each([
    ['DD_AUTH_BASIC_ADMIN_HASH', 'DD_QA_ADMIN_HASH'],
    ['DD_SESSION_SECRET', 'DD_QA_SESSION_SECRET'],
    ['DD_AGENT_TESTAGENT_SECRET', 'DD_QA_AGENT_SECRET'],
  ])(
    'controller %s comes from the per-launch %s and refuses to start without it',
    (name, variable) => {
      expect(controllerEnv(name)).toMatch(new RegExp(`^\\$\\{${variable}:\\?[^}]+\\}$`, 'u'));
    },
  );

  test('the agent takes the same generated secret', () => {
    const entry = agentStack.services.agent.environment?.find((item) =>
      item.startsWith('DD_AGENT_SECRET='),
    );
    expect(entry).toMatch(/=\$\{DD_QA_AGENT_SECRET:\?[^}]+\}$/u);
  });
});

describe('migration test stack', () => {
  const migration = yaml.parse(read('test/migration-test-compose.yml')) as QaCompose;

  test('publishes no host port on every interface', () => {
    // The drydock service mounts the Docker socket read-write as root and signs
    // in through mock-oidc, which issues a login for any username, so both
    // published ports must stay on the loopback address.
    const wildcard = Object.entries(migration.services).flatMap(([name, service]) =>
      (service.ports ?? [])
        .filter((port) => port.replaceAll(/\$\{[^}]*\}/gu, 'v').split(':').length < 3)
        .map((port) => `${name}: ${port}`),
    );
    expect(wildcard).toEqual([]);
  });

  test('defaults every published port to loopback', () => {
    const ports = Object.values(migration.services).flatMap((service) => service.ports ?? []);
    expect(ports.length).toBeGreaterThan(0);
    for (const port of ports) {
      expect(port).toMatch(/^\$\{DD_MIGRATION_BIND:-127\.0\.0\.1\}:/u);
    }
  });
});

describe('load-test stack', () => {
  const ci = yaml.parse(read('test/ci-compose.yml')) as QaCompose;
  const ciDrydock = ci.services.drydock;
  const ciEnv = (name: string) =>
    ciDrydock.environment?.find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1);

  test('publishes the controller on loopback unless a bind address is chosen', () => {
    // It mounts the Docker socket and runs as root, so a bare "3000:3000" would
    // hand LAN hosts a controller.
    expect(ciDrydock.ports).toEqual([
      '${DD_LOAD_TEST_BIND:-127.0.0.1}:${DD_LOAD_TEST_PORT:-3000}:3000',
    ]);
  });

  test('ships no checked-in password hash or session secret', () => {
    const source = read('test/ci-compose.yml');
    expect(source).not.toMatch(/argon2id\$\$/u);
    expect(source).not.toContain('ci-load-test-secret');
  });

  test.each([
    ['DD_AUTH_BASIC_ADMIN_HASH', 'DD_LOAD_TEST_ADMIN_HASH'],
    ['DD_SESSION_SECRET', 'DD_LOAD_TEST_SESSION_SECRET'],
  ])('%s comes from the per-run %s and refuses to start without it', (name, variable) => {
    expect(ciEnv(name)).toMatch(new RegExp(`^\\$\\{${variable}:\\?[^}]+\\}$`, 'u'));
  });

  test('the Artillery configs and processor carry no checked-in login', () => {
    for (const file of ['test/test.yml', 'test/test-behavior.yml']) {
      expect(read(file)).not.toContain('YWRtaW46cGFzc3dvcmQ=');
      expect(read(file)).toContain('$processEnvironment.DD_LOAD_TEST_AUTH_HEADER');
    }
    expect(read('test/load-test.processor.cjs')).not.toContain('YWRtaW46cGFzc3dvcmQ=');
  });

  test('the runner generates credentials before it touches the stack', () => {
    const script = read('scripts/run-load-test.sh');
    const generate = script.indexOf('qa-credentials.mjs');
    expect(generate).toBeGreaterThan(-1);
    expect(generate).toBeLessThan(script.indexOf('-f "${COMPOSE_FILE}" up'));
    expect(script).not.toContain('admin:password');
  });
});

describe('QA credential consumers', () => {
  test('the Playwright helpers carry no fallback password', () => {
    const helpers = read('e2e/playwright/helpers/test-helpers.ts');
    expect(helpers).not.toMatch(/password:\s*process\.env\.[A-Z_]+\s*\|\|\s*'/u);
    expect(read('e2e/playwright/totp.spec.ts')).not.toContain('totp-e2e-password');
  });

  test('the local launcher generates credentials before it touches the stack', () => {
    const script = read('scripts/run-playwright-qa.sh');
    const generate = script.indexOf('qa-credentials.mjs');
    expect(generate).toBeGreaterThan(-1);
    expect(generate).toBeLessThan(
      script.indexOf(
        'docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" -f "$COMPOSE_WATCHER_FILE" down',
      ),
    );
  });

  test('the local launcher layers the file watcher override and seeds its fixture dir', () => {
    const script = read('scripts/run-playwright-qa.sh');
    expect(script).toContain('qa-compose.file-watcher.yml');
    expect(script).toContain('file-watcher-images.yml" "$FILE_WATCHER_DIR/images.yml"');
    expect(script).toContain('export DD_PLAYWRIGHT_FILE_WATCHER_DIR="$FILE_WATCHER_DIR"');
    const composeCalls = script.split('\n').filter((line) => line.includes('docker compose -p'));
    expect(composeCalls.length).toBeGreaterThan(0);
    for (const call of composeCalls) {
      expect(call).toContain('-f "$COMPOSE_FILE" -f "$COMPOSE_WATCHER_FILE"');
    }
  });

  test('the Playwright workflow generates masked credentials and hands them to the runner', () => {
    const steps =
      loadWorkflow(repoFile('.github/workflows/e2e-playwright.yml')).jobs?.playwright?.steps ?? [];
    const names = steps.map((step) => step.name);
    const generate = steps.find((step) => step.run?.includes('qa-credentials.mjs'));
    expect(generate).toBeDefined();
    expect(generate?.run).toContain('::add-mask::');
    expect(names.indexOf(generate?.name)).toBeLessThan(names.indexOf('Pull QA fixture images'));
    const runner = steps.find((step) => step.name === 'Run Playwright tests');
    expect(runner?.run).toContain('-e DD_QA_ADMIN_PASSWORD');
    expect(runner?.run).toContain('-e DD_QA_TOTP_PASSWORD');
    expect(runner?.run).toContain('-e DD_QA_VIEWER_PASSWORD');
    expect(runner?.run).toContain('-e DD_QA_OPERATOR_PASSWORD');
  });

  test('the ZAP job signs in with the generated password, not admin:admin', () => {
    expect(read('.github/workflows/ci-verify.yml')).not.toContain("printf 'admin:admin'");
    const steps =
      loadWorkflow(repoFile('.github/workflows/ci-verify.yml')).jobs?.['dast-zap-baseline']
        ?.steps ?? [];
    const names = steps.map((step) => step.name);
    const generate = steps.find((step) => step.run?.includes('qa-credentials.mjs'));
    expect(generate?.run).toContain('::add-mask::');
    expect(names.indexOf(generate?.name)).toBeLessThan(names.indexOf('Start QA stack'));
  });
});
