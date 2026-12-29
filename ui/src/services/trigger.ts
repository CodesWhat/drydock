import { i18n } from '../boot/i18n';
import type { ApiComponentResponse, ApiTriggerSkipsPage } from '../types/api';
import { extractCollectionData, readJsonResponse } from '../utils/api';

interface TriggerDetailPathOptions {
  type: string;
  name: string;
  agent?: string;
}

interface RunTriggerRequest {
  triggerType: string;
  triggerName: string;
  container: unknown;
  triggerAgent?: string;
}

interface TriggerProviderMeta {
  label: string;
  icon: string;
  color: string;
}

const DEFAULT_TRIGGER_PROVIDER_ICON = 'sh-bolt';
const DEFAULT_TRIGGER_PROVIDER_COLOR = '#6B7280';

/** Display metadata for every trigger provider (app/triggers/providers minus mock). */
const TRIGGER_PROVIDER_META: Record<string, TriggerProviderMeta> = {
  amqp: { label: 'AMQP', icon: 'sh-rabbitmq', color: '#FF6600' },
  apprise: { label: 'Apprise', icon: 'sh-apprise', color: '#3B82F6' },
  bark: {
    label: 'Bark',
    icon: DEFAULT_TRIGGER_PROVIDER_ICON,
    color: DEFAULT_TRIGGER_PROVIDER_COLOR,
  },
  command: { label: 'Command', icon: 'sh-terminal', color: '#10B981' },
  discord: { label: 'Discord', icon: 'sh-discord', color: '#5865F2' },
  docker: { label: 'Docker', icon: 'sh-docker', color: '#2496ED' },
  dockercompose: { label: 'Docker Compose', icon: 'sh-docker', color: '#2496ED' },
  githubdispatch: { label: 'GitHub Dispatch', icon: 'sh-github', color: '#181717' },
  gitlabpipeline: { label: 'GitLab Pipeline', icon: 'sh-gitlab', color: '#FC6D26' },
  googlechat: { label: 'Google Chat', icon: 'sh-google-chat', color: '#34A853' },
  gotify: { label: 'Gotify', icon: 'sh-gotify', color: '#00BCD4' },
  http: { label: 'HTTP', icon: 'sh-globe', color: '#0096C7' },
  ifttt: { label: 'IFTTT', icon: 'sh-ifttt', color: '#33CCFF' },
  kafka: { label: 'Kafka', icon: 'sh-apache-kafka', color: '#231F20' },
  matrix: { label: 'Matrix', icon: 'sh-matrix', color: '#0DBD8B' },
  mattermost: { label: 'Mattermost', icon: 'sh-mattermost', color: '#0058CC' },
  mqtt: { label: 'MQTT', icon: 'sh-mqtt', color: '#660066' },
  nats: { label: 'NATS', icon: 'si-natsdotio', color: '#27AAE1' },
  ntfy: { label: 'ntfy', icon: 'sh-ntfy', color: '#57A143' },
  opsgenie: { label: 'Opsgenie', icon: 'si-opsgenie', color: '#172B4D' },
  pagerduty: { label: 'PagerDuty', icon: 'si-pagerduty', color: '#06AC38' },
  portainer: { label: 'Portainer', icon: 'sh-portainer', color: '#13BEF9' },
  prowl: {
    label: 'Prowl',
    icon: DEFAULT_TRIGGER_PROVIDER_ICON,
    color: DEFAULT_TRIGGER_PROVIDER_COLOR,
  },
  pushover: { label: 'Pushover', icon: 'sh-pushover', color: '#249DF1' },
  rocketchat: { label: 'Rocket.Chat', icon: 'sh-rocket-chat', color: '#F5455C' },
  signal: { label: 'Signal', icon: 'sh-signal', color: '#3A76F0' },
  slack: { label: 'Slack', icon: 'sh-slack', color: '#4A154B' },
  smtp: { label: 'SMTP', icon: 'sh-envelope', color: '#EA4335' },
  teams: { label: 'Microsoft Teams', icon: 'sh-microsoft-teams', color: '#6264A7' },
  telegram: { label: 'Telegram', icon: 'sh-telegram', color: '#26A5E4' },
  uptimekuma: { label: 'Uptime Kuma', icon: 'sh-uptime-kuma', color: '#5CDD8B' },
  whatsapp: { label: 'WhatsApp', icon: 'sh-whatsapp', color: '#25D366' },
  xmpp: { label: 'XMPP', icon: 'sh-xmpp', color: '#002B5C' },
  zulip: { label: 'Zulip', icon: 'sh-zulip', color: '#6492FE' },
};

function findTriggerProviderMeta(type: string): TriggerProviderMeta | undefined {
  return Object.hasOwn(TRIGGER_PROVIDER_META, type) ? TRIGGER_PROVIDER_META[type] : undefined;
}

function getTriggerProviderIcon(type: string) {
  return findTriggerProviderMeta(type)?.icon ?? DEFAULT_TRIGGER_PROVIDER_ICON;
}

function getTriggerProviderColor(type: string) {
  return findTriggerProviderMeta(type)?.color ?? DEFAULT_TRIGGER_PROVIDER_COLOR;
}

function getTriggerProviderLabel(type: string) {
  return findTriggerProviderMeta(type)?.label ?? type;
}

const TRIGGER_TYPE_BADGE_TINTS: Record<string, { bg: string; text: string }> = {
  slack: { bg: 'var(--dd-info-muted)', text: 'var(--dd-info-text)' },
  discord: { bg: 'var(--dd-alt-muted)', text: 'var(--dd-alt-text)' },
  smtp: { bg: 'var(--dd-success-muted)', text: 'var(--dd-success-text)' },
  http: { bg: 'var(--dd-warning-muted)', text: 'var(--dd-warning-text)' },
  telegram: { bg: 'var(--dd-primary-muted)', text: 'var(--dd-primary-text)' },
  mqtt: { bg: 'var(--dd-caution-muted)', text: 'var(--dd-caution-text)' },
  docker: { bg: 'var(--dd-info-muted)', text: 'var(--dd-info-text)' },
  dockercompose: { bg: 'var(--dd-info-muted)', text: 'var(--dd-info-text)' },
};
const NEUTRAL_TRIGGER_TYPE_BADGE_TINT = {
  bg: 'var(--dd-neutral-muted)',
  text: 'var(--dd-neutral-text)',
};

function getTriggerTypeBadge(type: string): { bg: string; text: string; label: string } {
  const tint = Object.hasOwn(TRIGGER_TYPE_BADGE_TINTS, type)
    ? TRIGGER_TYPE_BADGE_TINTS[type]
    : NEUTRAL_TRIGGER_TYPE_BADGE_TINT;
  return { ...tint, label: getTriggerProviderLabel(type) };
}

const ACTION_TRIGGER_TYPES = new Set(['docker', 'dockercompose', 'portainer', 'command']);
const CI_DISPATCH_TRIGGER_TYPES = new Set(['githubdispatch', 'gitlabpipeline']);

/**
 * The scope the server demands to fire a trigger by hand. Mirrors
 * `requiresActionScope` in `app/triggers/trigger-category.ts`: action
 * providers and the CI dispatch adapters take `containers:update`, every
 * other (notification) type takes `triggers:test`.
 */
function getTriggerTestScope(type: string): 'containers:update' | 'triggers:test' {
  const normalized = type.toLowerCase();
  return ACTION_TRIGGER_TYPES.has(normalized) || CI_DISPATCH_TRIGGER_TYPES.has(normalized)
    ? 'containers:update'
    : 'triggers:test';
}

const ACTIONS_PATH = '/api/v1/actions';
const NOTIFICATION_TRIGGERS_PATH = '/api/v1/notification-triggers';

function getTriggerCollectionPath(type: string) {
  return ACTION_TRIGGER_TYPES.has(type.toLowerCase()) ? ACTIONS_PATH : NOTIFICATION_TRIGGERS_PATH;
}

async function fetchTriggerCollection(path: string) {
  const response = await fetch(path, { credentials: 'include' });
  if (!response.ok) {
    throw new Error(
      `${i18n.global.t('triggersView.loadError')} (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`,
    );
  }
  const payload = await readJsonResponse(response);
  return extractCollectionData<ApiComponentResponse>(payload);
}

async function getAllTriggers() {
  const [actions, notificationTriggers] = await Promise.all([
    fetchTriggerCollection(ACTIONS_PATH),
    fetchTriggerCollection(NOTIFICATION_TRIGGERS_PATH),
  ]);
  return [...actions, ...notificationTriggers].sort(
    (a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name),
  );
}

function buildTriggerDetailPath({ type, name, agent }: TriggerDetailPathOptions) {
  const segments = [getTriggerCollectionPath(type)];
  segments.push(encodeURIComponent(type), encodeURIComponent(name));
  if (agent) {
    segments.push(encodeURIComponent(agent));
  }
  return segments.join('/');
}

async function getTrigger({ type, name, agent }: TriggerDetailPathOptions) {
  const response = await fetch(buildTriggerDetailPath({ type, name, agent }), {
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(`Failed to get trigger: ${response.statusText}`);
  }
  return readJsonResponse<ApiComponentResponse>(response);
}

interface TriggerSkipsOptions extends TriggerDetailPathOptions {
  limit?: number;
  offset?: number;
}

async function getTriggerSkips({ type, name, agent, limit, offset }: TriggerSkipsOptions) {
  const query = new URLSearchParams();
  if (limit !== undefined) query.set('limit', String(limit));
  if (offset !== undefined) query.set('offset', String(offset));
  const suffix = query.size > 0 ? `?${query.toString()}` : '';
  const response = await fetch(`${buildTriggerDetailPath({ type, name, agent })}/skips${suffix}`, {
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(`Failed to get trigger skips: ${response.statusText}`);
  }
  return readJsonResponse<ApiTriggerSkipsPage>(response);
}

async function runTrigger({
  triggerType,
  triggerName,
  container,
  triggerAgent,
}: RunTriggerRequest) {
  const path = buildTriggerDetailPath({
    type: triggerType,
    name: triggerName,
    agent: triggerAgent,
  });
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(container),
  });
  const json = await readJsonResponse<{ error?: unknown } & Record<string, unknown>>(response);
  if (response.status !== 200) {
    const message = json?.error;
    throw new Error(
      typeof message === 'string' && message.trim()
        ? message
        : `${i18n.global.t('triggersView.test.defaultError')} (HTTP ${response.status})`,
    );
  }
  return json;
}

export {
  getAllTriggers,
  getTrigger,
  getTriggerProviderColor,
  getTriggerProviderIcon,
  getTriggerProviderLabel,
  getTriggerSkips,
  getTriggerTestScope,
  getTriggerTypeBadge,
  runTrigger,
  TRIGGER_PROVIDER_META,
};
