import { daysToMs } from '../../utils/time';

/**
 * Mock container data in the **API format** expected by mapApiContainer().
 *
 * API shape:
 *   id, name, displayName, displayIcon, status, watcher,
 *   image: { name, variant, registry: { name, url }, tag: { value, semver } },
 *   result?: { tag, link, noUpdateReason },
 *   updateAvailable, updateKind?: { kind, semverDiff },
 *   security?: { scan?: { status, summary }, updateScan?: { status, summary } },
 *   labels?: Record<string, string>,
 *   updateDetectedAt, health?, details?: { ports, volumes, env, networks, networkParent }
 */

/** Return an ISO-8601 timestamp `daysAgo` days before now. */
function daysAgo(days: number): string {
  return new Date(Date.now() - daysToMs(days)).toISOString();
}

function c(opts: {
  id: string;
  name: string;
  displayName: string;
  displayIcon: string;
  image: string;
  tag: string;
  status?: string;
  registryType: string;
  registryUrl?: string;
  newTag?: string;
  semverDiff?: string;
  scanStatus?: string;
  scanSummary?: Record<string, number>;
  updateScanStatus?: string;
  updateScanSummary?: Record<string, number>;
  updateDetectedAt?: string;
  group: string;
  gpuIndices?: number[];
  agent?: string;
  /** `HOST->CONTAINER/proto`, published on every interface; a bare `80/tcp` stays internal. */
  ports?: string[];
  networks?: string[];
  /** Id of the container whose network this one uses (`network_mode: container:...`). */
  networkParent?: string;
  health?: 'starting' | 'healthy' | 'unhealthy';
  volumes?: string[];
  env?: { key: string; value: string; sensitive?: boolean }[];
}) {
  const hasUpdate = !!opts.newTag;
  return {
    id: opts.id,
    name: opts.name,
    displayName: opts.displayName,
    displayIcon: opts.displayIcon,
    status: opts.status ?? 'running',
    ...(opts.health ? { health: opts.health } : {}),
    watcher: opts.agent ? 'remote' : 'local',
    ...(opts.agent ? { agent: opts.agent } : {}),
    image: {
      name: opts.image,
      registry: { name: opts.registryType, url: opts.registryUrl ?? '' },
      tag: { value: opts.tag, semver: true },
    },
    updateAvailable: hasUpdate,
    ...(hasUpdate
      ? {
          result: { tag: opts.newTag },
          updateKind: { kind: 'tag', semverDiff: opts.semverDiff ?? 'minor' },
        }
      : {}),
    ...(opts.updateDetectedAt ? { updateDetectedAt: opts.updateDetectedAt } : {}),
    security: {
      scan: opts.scanStatus
        ? { status: opts.scanStatus, summary: opts.scanSummary ?? null }
        : undefined,
      updateScan: opts.updateScanStatus
        ? { status: opts.updateScanStatus, summary: opts.updateScanSummary ?? null }
        : undefined,
    },
    labels: {
      'dd.watch': 'true',
      'dd.group': opts.group,
      'dd.display.name': opts.displayName,
    },
    details: {
      ports: (opts.ports ?? []).map((port) => (port.includes('->') ? `0.0.0.0:${port}` : port)),
      networks: opts.networks ?? [],
      ...(opts.networkParent ? { networkParent: opts.networkParent } : {}),
      volumes: opts.volumes ?? [],
      env: opts.env ?? [],
      ...(opts.gpuIndices && {
        gpuVendors: ['NVIDIA'],
        gpus: opts.gpuIndices.map((index) => ({
          vendor: 'NVIDIA',
          by: 'index',
          value: String(index),
        })),
      }),
    },
  };
}

const noKnownVulnerabilities = { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 };
const lscrMediaEnv = [
  { key: 'PUID', value: '1000' },
  { key: 'PGID', value: '1000' },
  { key: 'TZ', value: 'America/New_York' },
];

type ContainerOptions = Parameters<typeof c>[0];

function lscrMediaContainer(
  opts: Omit<
    ContainerOptions,
    'registryType' | 'registryUrl' | 'scanStatus' | 'scanSummary' | 'group' | 'env'
  > &
    Partial<Pick<ContainerOptions, 'scanStatus' | 'scanSummary' | 'group' | 'env'>>,
) {
  return c({
    ...opts,
    registryType: 'lscr',
    registryUrl: 'https://lscr.io',
    scanStatus: opts.scanStatus ?? 'scanned',
    scanSummary: opts.scanSummary ?? noKnownVulnerabilities,
    group: opts.group ?? 'media',
    env: opts.env ?? lscrMediaEnv,
  });
}

export const containers = [
  c({
    id: 'a1b2c3d4e5f6',
    name: 'grafana',
    displayName: 'Grafana',
    displayIcon: 'sh-grafana',
    image: 'grafana/grafana',
    tag: '11.3.0',
    registryType: 'hub',
    newTag: '11.4.0',
    semverDiff: 'minor',
    updateDetectedAt: daysAgo(2),
    scanStatus: 'scanned',
    scanSummary: { unknown: 0, low: 3, medium: 1, high: 0, critical: 0 },
    group: 'monitoring',
    ports: ['3000->3000/tcp'],
    networks: ['monitoring_default', 'proxy'],
    volumes: ['grafana-data:/var/lib/grafana'],
    env: [
      { key: 'GF_SECURITY_ADMIN_USER', value: 'admin' },
      { key: 'GF_SECURITY_ADMIN_PASSWORD', value: '********', sensitive: true },
      { key: 'GF_SERVER_ROOT_URL', value: 'https://grafana.local' },
    ],
  }),
  c({
    id: 'b2c3d4e5f6a7',
    name: 'prometheus',
    displayName: 'Prometheus',
    displayIcon: 'sh-prometheus',
    image: 'prom/prometheus',
    tag: 'v2.54.0',
    registryType: 'hub',
    scanStatus: 'scanned',
    scanSummary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    group: 'monitoring',
    ports: ['9090->9090/tcp'],
    networks: ['monitoring_default'],
    volumes: [
      'prometheus-data:/prometheus',
      '/etc/prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro',
    ],
  }),
  c({
    id: 'c3d4e5f6a7b8',
    name: 'loki',
    displayName: 'Loki',
    displayIcon: 'sh-loki',
    image: 'grafana/loki',
    tag: '3.2.0',
    registryType: 'hub',
    newTag: '3.3.1',
    semverDiff: 'minor',
    updateDetectedAt: daysAgo(10),
    scanStatus: 'scanned',
    scanSummary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    health: 'unhealthy',
    group: 'monitoring',
    ports: ['3100->3100/tcp'],
    networks: ['monitoring_default'],
    volumes: ['loki-data:/loki'],
  }),
  c({
    id: 'd4e5f6a7b8c9',
    name: 'alertmanager',
    displayName: 'Alertmanager',
    displayIcon: 'sh-prometheus',
    image: 'prom/alertmanager',
    tag: 'v0.27.0',
    registryType: 'hub',
    scanStatus: 'scanned',
    scanSummary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    group: 'monitoring',
    ports: ['9093->9093/tcp'],
    networks: ['monitoring_default'],
    volumes: ['alertmanager-data:/alertmanager'],
  }),
  c({
    id: 'e5f6a7b8c9d0',
    name: 'node-exporter',
    agent: 'nas-agent',
    displayName: 'Node Exporter',
    displayIcon: 'sh-prometheus',
    image: 'prom/node-exporter',
    tag: 'v1.8.2',
    registryType: 'hub',
    scanStatus: 'not-scanned',
    group: 'monitoring',
    ports: ['9100->9100/tcp'],
    networks: ['host'],
    volumes: ['/proc:/host/proc:ro', '/sys:/host/sys:ro', '/:/rootfs:ro'],
  }),
  c({
    id: 'f6a7b8c9d0e1',
    name: 'jellyfin',
    gpuIndices: [0],
    displayName: 'Jellyfin',
    displayIcon: 'sh-jellyfin',
    image: 'jellyfin/jellyfin',
    tag: '10.10.3',
    registryType: 'hub',
    newTag: '10.10.6',
    semverDiff: 'patch',
    updateDetectedAt: daysAgo(4),
    scanStatus: 'scanned',
    scanSummary: { unknown: 0, low: 5, medium: 2, high: 1, critical: 0 },
    group: 'media',
    ports: ['8096->8096/tcp', '8920->8920/tcp'],
    networks: ['media_default', 'proxy'],
    volumes: [
      'jellyfin-config:/config',
      'jellyfin-cache:/cache',
      '/media/movies:/media/movies:ro',
      '/media/tv:/media/tv:ro',
    ],
    env: [{ key: 'JELLYFIN_PublishedServerUrl', value: 'https://jellyfin.local' }],
  }),
  c({
    id: '70b1c2d3e4f5',
    name: 'immich-machine-learning',
    displayName: 'Immich Machine Learning',
    displayIcon: 'sh-immich',
    image: 'immich-app/immich-machine-learning',
    tag: 'v2.0.0-cuda',
    registryType: 'ghcr',
    registryUrl: 'https://ghcr.io',
    group: 'media',
    gpuIndices: [0, 1],
  }),
  lscrMediaContainer({
    id: 'a7b8c9d0e1f2',
    name: 'sonarr',
    displayName: 'Sonarr',
    displayIcon: 'sh-sonarr',
    image: 'linuxserver/sonarr',
    tag: '4.0.10',
    ports: ['8989->8989/tcp'],
    networks: ['media_default'],
    volumes: ['sonarr-config:/config', '/media/tv:/tv', '/media/downloads:/downloads'],
  }),
  lscrMediaContainer({
    id: 'b8c9d0e1f2a3',
    name: 'radarr',
    displayName: 'Radarr',
    displayIcon: 'sh-radarr',
    image: 'linuxserver/radarr',
    tag: '5.14.0',
    ports: ['7878->7878/tcp'],
    networks: ['media_default'],
    volumes: ['radarr-config:/config', '/media/movies:/movies', '/media/downloads:/downloads'],
  }),
  lscrMediaContainer({
    id: 'c9d0e1f2a3b4',
    name: 'prowlarr',
    displayName: 'Prowlarr',
    displayIcon: 'sh-prowlarr',
    image: 'linuxserver/prowlarr',
    tag: '1.25.0',
    newTag: '1.26.1',
    semverDiff: 'minor',
    updateDetectedAt: daysAgo(14),
    ports: ['9696->9696/tcp'],
    networks: ['media_default'],
    volumes: ['prowlarr-config:/config'],
  }),
  c({
    id: 'd0e1f2a3b4c5',
    name: 'traefik',
    displayName: 'Traefik',
    displayIcon: 'sh-traefik',
    image: 'traefik',
    tag: 'v3.2.0',
    registryType: 'hub',
    scanStatus: 'scanned',
    scanSummary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    group: 'infra',
    ports: ['80->80/tcp', '443->443/tcp', '8080->8080/tcp'],
    networks: ['infra_default', 'proxy'],
    volumes: ['/var/run/docker.sock:/var/run/docker.sock:ro', 'traefik-certs:/certs'],
    env: [
      { key: 'CF_API_EMAIL', value: 'admin@example.com' },
      { key: 'CF_DNS_API_TOKEN', value: '********', sensitive: true },
    ],
  }),
  c({
    id: 'e1f2a3b4c5d6',
    name: 'authelia',
    displayName: 'Authelia',
    displayIcon: 'sh-authelia',
    image: 'authelia/authelia',
    tag: '4.38.16',
    registryType: 'ghcr',
    registryUrl: 'https://ghcr.io',
    newTag: '4.39.0',
    semverDiff: 'minor',
    updateDetectedAt: daysAgo(1),
    scanStatus: 'scanned',
    scanSummary: { unknown: 0, low: 1, medium: 0, high: 0, critical: 0 },
    updateScanStatus: 'scanned',
    updateScanSummary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    group: 'infra',
    ports: ['9091->9091/tcp'],
    networks: ['infra_database', 'infra_default', 'proxy'],
    volumes: ['authelia-config:/config'],
    env: [
      { key: 'AUTHELIA_JWT_SECRET', value: '********', sensitive: true },
      { key: 'AUTHELIA_SESSION_SECRET', value: '********', sensitive: true },
    ],
  }),
  c({
    id: 'f2a3b4c5d6e7',
    name: 'vaultwarden',
    displayName: 'Vaultwarden',
    displayIcon: 'sh-vaultwarden',
    image: 'vaultwarden/server',
    tag: '1.32.5',
    registryType: 'hub',
    scanStatus: 'scanned',
    scanSummary: { unknown: 0, low: 2, medium: 1, high: 1, critical: 1 },
    group: 'infra',
    ports: ['8082->80/tcp'],
    networks: ['infra_database', 'proxy'],
    volumes: ['vaultwarden-data:/data'],
    env: [
      { key: 'ADMIN_TOKEN', value: '********', sensitive: true },
      { key: 'DOMAIN', value: 'https://vault.local' },
      { key: 'SIGNUPS_ALLOWED', value: 'false' },
    ],
  }),
  c({
    id: 'a3b4c5d6e7f8',
    name: 'adguard',
    agent: 'nas-agent',
    displayName: 'AdGuard Home',
    displayIcon: 'sh-adguard-home',
    image: 'adguardteam/adguardhome',
    tag: 'v0.107.55',
    registryType: 'hub',
    scanStatus: 'scanned',
    scanSummary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    group: 'infra',
    ports: ['53->53/tcp', '53->53/udp', '3003->3000/tcp'],
    networks: ['bridge'],
    volumes: ['adguard-work:/opt/adguardhome/work', 'adguard-conf:/opt/adguardhome/conf'],
  }),
  c({
    id: 'b4c5d6e7f8a9',
    name: 'drydock',
    displayName: 'Drydock',
    displayIcon: 'sh-drydock',
    image: 'codeswhat/drydock',
    tag: '1.9.0-rc.15',
    registryType: 'ghcr',
    registryUrl: 'https://ghcr.io',
    scanStatus: 'scanned',
    scanSummary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    group: 'self',
    ports: ['3000->3000/tcp'],
    networks: ['proxy', 'self_default'],
    volumes: ['/var/run/docker.sock:/var/run/docker.sock:ro', 'drydock-store:/store'],
    env: [
      { key: 'DD_WATCHER_LOCAL_SOCKET', value: '/var/run/docker.sock' },
      { key: 'DD_REGISTRY_HUB_PUBLIC_AUTH', value: 'anonymous' },
      { key: 'DD_REGISTRY_GHCR_PRIVATE_TOKEN', value: '********', sensitive: true },
    ],
  }),
  {
    ...c({
      id: 'c5d6e7f8a9b0',
      name: 'portainer',
      agent: 'nas-agent',
      displayName: 'Portainer',
      displayIcon: 'sh-portainer',
      image: 'portainer/portainer-ce',
      tag: '2.22.0',
      status: 'stopped',
      registryType: 'hub',
      scanStatus: 'blocked',
      scanSummary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
      group: 'self',
      ports: ['9443->9443/tcp'],
      networks: ['bridge'],
      volumes: ['/var/run/docker.sock:/var/run/docker.sock', 'portainer-data:/data'],
    }),
  },
  c({
    id: 'd6e7f8a9b0c1',
    name: 'authelia-db',
    displayName: 'Authelia Database',
    displayIcon: 'sh-postgresql',
    image: 'library/postgres',
    tag: '16.4-alpine',
    registryType: 'hub',
    health: 'healthy',
    scanStatus: 'scanned',
    scanSummary: noKnownVulnerabilities,
    group: 'infra',
    ports: ['5432/tcp'],
    networks: ['infra_database'],
    volumes: ['authelia-db:/var/lib/postgresql/data'],
    env: [{ key: 'POSTGRES_PASSWORD', value: '********', sensitive: true }],
  }),
  lscrMediaContainer({
    id: 'e7f8a9b0c1d2',
    name: 'qbittorrent',
    displayName: 'qBittorrent',
    displayIcon: 'sh-qbittorrent',
    image: 'linuxserver/qbittorrent',
    tag: '5.0.2',
    newTag: '5.0.4',
    semverDiff: 'patch',
    updateDetectedAt: daysAgo(3),
    networkParent: 'f8a9b0c1d2e3',
    volumes: ['qbittorrent-config:/config', '/media/downloads:/downloads'],
  }),
  c({
    id: 'f8a9b0c1d2e3',
    name: 'gluetun',
    displayName: 'Gluetun VPN',
    displayIcon: 'sh-gluetun',
    image: 'qmcgaw/gluetun',
    tag: 'v3.39.1',
    registryType: 'hub',
    health: 'healthy',
    scanStatus: 'scanned',
    scanSummary: noKnownVulnerabilities,
    group: 'media',
    ports: ['8085->8085/tcp', '8888->8888/tcp'],
    networks: ['media_default'],
    volumes: ['gluetun:/gluetun'],
  }),
  c({
    // A full ID, as the recreate request requires.
    id: 'a9b0c1d2e3f4'.padEnd(64, '0'),
    name: 'searxng',
    displayName: 'SearXNG',
    displayIcon: 'sh-searxng',
    image: 'searxng/searxng',
    tag: '2024.11.1',
    registryType: 'hub',
    scanStatus: 'scanned',
    scanSummary: noKnownVulnerabilities,
    group: 'infra',
    networkParent: 'f8a9b0c1d2e3',
    volumes: ['searxng-config:/etc/searxng'],
  }),
  c({
    id: 'b0c1d2e3f4a5',
    name: 'ofelia',
    displayName: 'Ofelia',
    displayIcon: 'sh-ofelia',
    image: 'mcuadros/ofelia',
    tag: 'v0.3.14',
    registryType: 'hub',
    scanStatus: 'scanned',
    scanSummary: noKnownVulnerabilities,
    group: 'self',
    networks: ['none'],
    volumes: ['/var/run/docker.sock:/var/run/docker.sock:ro'],
  }),
];
