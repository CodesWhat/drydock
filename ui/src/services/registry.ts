import { i18n } from '../boot/i18n';
import type { ApiComponentResponse } from '../types/api';
import { extractCollectionData, readJsonResponse } from '../utils/api';
import { redactUrlCredentialsDeep } from '../utils/url-credentials';
import { withLastKnown } from './last-known';

/**
 * Get registry provider icon (acr, ecr...).
 * @param provider
 * @returns {string}
 */
const REGISTRY_PROVIDER_ICONS = {
  acr: 'sh-microsoft',
  alicr: 'sh-alibaba-cloud',
  artifactory: 'sh-jfrog-artifactory',
  custom: 'sh-docker',
  ecr: 'sh-amazon-web-services',
  forgejo: 'sh-forgejo',
  gar: 'sh-google',
  gcr: 'sh-google',
  ghcr: 'sh-github',
  gitea: 'sh-gitea',
  gitlab: 'sh-gitlab',
  harbor: 'sh-harbor',
  hub: 'sh-docker',
  ibmcr: 'sh-ibm',
  nexus: 'sh-sonatype-nexus-repository',
  ocir: 'sh-oracle-cloud',
  quay: 'sh-quay',
  lscr: 'sh-linux',
  codeberg: 'sh-codeberg',
  dhi: 'sh-docker',
  docr: 'sh-digitalocean',
  elastic: 'sh-elastic',
  linode: 'hl-linode',
  proget: 'sh-docker',
  scaleway: 'sh-scaleway',
};

interface RegistryDetailPathOptions {
  type: string;
  name: string;
  agent?: string;
}

function getRegistryProviderIcon(provider: string) {
  const providerName = `${provider || ''}`.split('.')[0];
  return REGISTRY_PROVIDER_ICONS[providerName] || 'sh-docker';
}

/**
 * Get registry provider brand color.
 * @param provider
 * @returns {string}
 */
const REGISTRY_PROVIDER_COLORS = {
  acr: '#0078D4',
  alicr: '#FF6A00',
  artifactory: '#41BF47',
  ecr: '#FF9900',
  forgejo: '#FB923C',
  gar: '#4285F4',
  gcr: '#4285F4',
  ghcr: '#8B5CF6',
  gitea: '#609926',
  gitlab: '#FC6D26',
  harbor: '#60B932',
  hub: '#2496ED',
  ibmcr: '#0F62FE',
  nexus: '#1B1C30',
  ocir: '#F80000',
  quay: '#EE0000',
  lscr: '#DA3B8A',
  codeberg: '#2185D0',
  dhi: '#2496ED',
  docr: '#0080FF',
  custom: '#6B7280',
  trueforge: '#6B7280',
  elastic: '#00BFB3',
  linode: '#00A95C',
  proget: '#1C6DB5',
  scaleway: '#4F0599',
};

function getRegistryProviderColor(provider: string) {
  return REGISTRY_PROVIDER_COLORS[provider.split('.')[0]] || '#6B7280';
}

/**
 * get all registries.
 * @returns {Promise<unknown>}
 */
async function getAllRegistries() {
  const registries = await withLastKnown('registries', async () => {
    const response = await fetch('/api/v1/registries', { credentials: 'include' });
    if (!response.ok) {
      throw new Error(
        `${i18n.global.t('registriesView.loadError')} (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`,
      );
    }
    const payload = await readJsonResponse(response);
    return redactUrlCredentialsDeep(extractCollectionData<ApiComponentResponse>(payload));
  });
  // A copy saved by an earlier build can still carry URL credentials.
  return redactUrlCredentialsDeep(registries);
}

function buildRegistryDetailPath({ type, name, agent }: RegistryDetailPathOptions) {
  const segments = ['/api/v1/registries'];
  segments.push(encodeURIComponent(type), encodeURIComponent(name));
  if (agent) {
    segments.push(encodeURIComponent(agent));
  }
  return segments.join('/');
}

async function getRegistry({ type, name, agent }: RegistryDetailPathOptions) {
  const response = await fetch(buildRegistryDetailPath({ type, name, agent }), {
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(`Failed to get registry: ${response.statusText}`);
  }
  return redactUrlCredentialsDeep(await readJsonResponse<ApiComponentResponse>(response));
}

export { getAllRegistries, getRegistry, getRegistryProviderColor, getRegistryProviderIcon };
