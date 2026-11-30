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
  ])('%s comes from the per-launch %s and refuses to start without it', (name, variable) => {
    expect(envValue(name)).toMatch(new RegExp(`^\\$\\{${variable}:\\?[^}]+\\}$`, 'u'));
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
      script.indexOf('docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" down'),
    );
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
