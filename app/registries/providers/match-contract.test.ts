import Acr from './acr/Acr.js';
import Alicr from './alicr/Alicr.js';
import Artifactory from './artifactory/Artifactory.js';
import Codeberg from './codeberg/Codeberg.js';
import Custom from './custom/Custom.js';
import Dhi from './dhi/Dhi.js';
import Docr from './docr/Docr.js';
import Ecr from './ecr/Ecr.js';
import Forgejo from './forgejo/Forgejo.js';
import Gar from './gar/Gar.js';
import Gcr from './gcr/Gcr.js';
import Ghcr from './ghcr/Ghcr.js';
import Gitea from './gitea/Gitea.js';
import Gitlab from './gitlab/Gitlab.js';
import Harbor from './harbor/Harbor.js';
import Hub from './hub/Hub.js';
import Ibmcr from './ibmcr/Ibmcr.js';
import Lscr from './lscr/Lscr.js';
import Mau from './mau/Mau.js';
import Nexus from './nexus/Nexus.js';
import Ocir from './ocir/Ocir.js';
import Quay from './quay/Quay.js';
import Trueforge from './trueforge/Trueforge.js';

/**
 * Runs every real provider's `match`, with no mocks. Stored containers carry
 * the provider-normalized registry URL, and the registry credential guard
 * trusts `match` to decide whether a component serves that URL, so a provider
 * must accept its own normalized form and nothing that merely mentions its host.
 */
const SELF_HOSTED_URL = 'https://registry.example.com:8443';

// Providers whose init() pins the registry url on the component.
function configured<T extends { configuration: unknown }>(provider: T, url: string): T {
  provider.configuration = { url };
  return provider;
}

const providers = [
  { name: 'acr', create: () => new Acr(), host: 'myreg.azurecr.io' },
  { name: 'alicr', create: () => new Alicr(), host: 'registry.cn-hangzhou.aliyuncs.com' },
  { name: 'dhi', create: () => configured(new Dhi(), 'https://dhi.io'), host: 'dhi.io' },
  {
    name: 'docr',
    create: () => configured(new Docr(), 'https://registry.digitalocean.com'),
    host: 'registry.digitalocean.com',
  },
  { name: 'ecr', create: () => new Ecr(), host: '123456789012.dkr.ecr.us-east-1.amazonaws.com' },
  {
    name: 'ecr (china)',
    create: () => new Ecr(),
    host: '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn',
  },
  { name: 'ecr (public)', create: () => new Ecr(), host: 'public.ecr.aws' },
  { name: 'gar', create: () => new Gar(), host: 'us-docker.pkg.dev' },
  { name: 'gcr', create: () => new Gcr(), host: 'gcr.io' },
  { name: 'ghcr', create: () => new Ghcr(), host: 'ghcr.io' },
  {
    name: 'hub',
    create: () => configured(new Hub(), 'https://registry-1.docker.io'),
    host: 'registry-1.docker.io',
  },
  { name: 'ibmcr', create: () => new Ibmcr(), host: 'us.icr.io' },
  { name: 'lscr', create: () => new Lscr(), host: 'lscr.io' },
  {
    name: 'mau',
    create: () => configured(new Mau(), 'https://dock.mau.dev'),
    host: 'dock.mau.dev',
  },
  { name: 'ocir', create: () => new Ocir(), host: 'iad.ocir.io' },
  { name: 'quay', create: () => new Quay(), host: 'quay.io' },
  { name: 'trueforge', create: () => new Trueforge(), host: 'oci.trueforge.org' },
  ...[
    ['artifactory', Artifactory],
    ['codeberg', Codeberg],
    ['custom', Custom],
    ['forgejo', Forgejo],
    ['gitea', Gitea],
    ['gitlab', Gitlab],
    ['harbor', Harbor],
    ['nexus', Nexus],
  ].map(([name, Provider]) => ({
    name: name as string,
    create: () => {
      const provider = new (Provider as new () => Custom)();
      provider.configuration = { url: SELF_HOSTED_URL } as never;
      return provider as unknown as { match: (image: unknown) => boolean };
    },
    host: 'registry.example.com:8443',
  })),
] as Array<{
  name: string;
  create: () => {
    match: (image: unknown) => boolean;
    normalizeImage?: (image: unknown) => { registry: { url: string } };
  };
  host: string;
}>;

const imageAt = (url: string) => ({
  registry: { name: 'x', url },
  name: 'acme/app',
  tag: { value: '1', semver: false },
});

describe('registry provider match contract', () => {
  describe.each(providers)('$name', ({ create, host }) => {
    test('serves its own host as configured, scheme-less and as a stored v2 URL', () => {
      const provider = create();
      expect(provider.match(imageAt(host))).toBe(true);
      expect(provider.match(imageAt(`https://${host}`))).toBe(true);
      expect(provider.match(imageAt(`https://${host}/v2`))).toBe(true);
    });

    test('still serves the URL after normalizeImage rewrote it', () => {
      const provider = create();
      const normalized = provider.normalizeImage?.(imageAt(host));
      expect(normalized).toBeDefined();
      expect(provider.match(imageAt(normalized?.registry.url as string))).toBe(true);
    });

    test.each([
      ['a path that ends in its host', (h: string) => `https://evil.example/x.${h}`],
      ['a query that ends in its host', (h: string) => `https://evil.example/?${h}`],
      ['a hostile subdomain of its host', (h: string) => `https://${h}.evil.example/v2`],
      ['a hostile userinfo host', (h: string) => `https://${h}@evil.example/v2`],
      ['a fragment that ends in its host', (h: string) => `https://evil.example#${h}`],
    ])('rejects %s', (_label, build) => {
      expect(create().match(imageAt(build(host)))).toBe(false);
    });
  });
});
