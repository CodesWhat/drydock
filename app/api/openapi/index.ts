import { getVersion } from '../../configuration/index.js';
import { deriveVersionIdentity } from '../../configuration/version-identity.js';
import { SESSION_COOKIE_NAME } from '../session-cookie.js';
import { openApiPaths } from './paths/index.js';
import { openApiSchemas } from './schemas.js';

export const openApiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'Drydock API',
    version: deriveVersionIdentity(getVersion()).version,
    description:
      'Machine-readable API specification for Drydock. Canonical API base path is /api/v1 — the unversioned /api/* alias was removed in v1.6.0 (see DEPRECATIONS.md) and now returns 410 Gone, aside from the flag-gated wud-card compatibility endpoints and a small set of standalone auth aliases documented individually below. Authentication defaults to session cookie auth. Mutating requests using session auth must also satisfy same-origin CSRF checks.',
  },
  'x-drydock-conventions': {
    actionPostEndpoints:
      'Side-effecting command operations use action-oriented POST endpoints under resource paths (e.g., POST /api/v1/containers/:id/scan).',
  },
  servers: [
    {
      url: '/',
      description: 'Current Drydock server',
    },
  ],
  tags: [
    { name: 'System', description: 'Health, metadata, and server endpoints' },
    { name: 'Authentication', description: 'Authentication and session lifecycle endpoints' },
    {
      name: 'API Keys',
      description:
        'Scoped API key management. Reachable with a session, or with a key that holds api-keys:manage.',
    },
    { name: 'Users', description: 'Local user administration. Session only, admin role.' },
    { name: 'Containers', description: 'Container inventory and container-scoped operations' },
    { name: 'Images', description: 'Image inventory and prune operations across image hosts' },
    { name: 'Builds', description: 'Image builds on a Docker host, for signed-in admins' },
    {
      name: 'Volumes',
      description:
        'Docker volume browser: list, download and upload one file through a helper container. Admin only, local watchers only.',
    },
    {
      name: 'Triggers',
      description:
        'Deprecated combined trigger routes. Use Actions and Notification Triggers instead',
    },
    { name: 'Notification Triggers', description: 'Notification trigger discovery and execution' },
    {
      name: 'Actions',
      description:
        'Side-effecting command operations using action-oriented POST endpoints under resource paths.',
    },
    { name: 'Watchers', description: 'Watcher component discovery' },
    { name: 'Registries', description: 'Registry component discovery' },
    { name: 'Authentications', description: 'Authentication component discovery' },
    { name: 'Agents', description: 'Remote agent status and logs' },
    { name: 'Notifications', description: 'Notification rule management' },
    {
      name: 'Group policies',
      description:
        'Drydock-owned update policies keyed by exact group name. Reads need the read scope, writes need admin.',
    },
    { name: 'Audit', description: 'Audit log endpoints' },
    { name: 'Logs', description: 'Application and container logs' },
    { name: 'Icons', description: 'Icon proxy/cache endpoints' },
    { name: 'Realtime', description: 'SSE stream and acknowledgements' },
    { name: 'Webhook', description: 'Token-authenticated webhook endpoints' },
    { name: 'Metrics', description: 'Prometheus metrics endpoint' },
    { name: 'Docs', description: 'API documentation endpoints' },
    {
      name: 'Portwing',
      description:
        'Stable edge-agent key registry — enabled by default; DD_EXPERIMENTAL_PORTWING=false is the emergency disable',
    },
  ],
  security: [{ sessionAuth: [] }],
  components: {
    securitySchemes: {
      sessionAuth: {
        type: 'apiKey',
        in: 'cookie',
        name: SESSION_COOKIE_NAME,
        description:
          'Session cookie authentication. For unsafe methods, requests must also satisfy same-origin CSRF validation (Origin/Referer/Sec-Fetch-Site checks).',
      },
      apiKeyBearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'ddk',
        description:
          'Scoped API key, sent as `Authorization: Bearer ddk_<keyId>_<secret>`. A key authenticates a single request and never establishes a session, so it is not subject to the same-origin CSRF checks that apply to cookie auth. Reachable routes are limited by the scopes the key holds; routes documented as session-only are unreachable with a key at any scope.',
      },
      webhookBearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'Token',
        description:
          'Bearer token configured via webhook settings (shared token or endpoint-specific webhook tokens).',
      },
      registryWebhookSignature: {
        type: 'apiKey',
        in: 'header',
        name: 'x-drydock-signature',
        description:
          'HMAC-SHA256 registry webhook signature (x-drydock-signature). The endpoint also accepts provider-specific signature headers: x-registry-signature, x-hub-signature-256, x-quay-signature, x-harbor-signature, and x-ms-signature.',
      },
      registryWebhookStaticSecret: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'Static secret',
        description:
          'Static registry webhook secret, sent as `Authorization: Bearer <secret>`, as `?secret=<secret>`, or as the last path segment of `/api/v1/webhooks/registry/{provider}/{secret}`. Which of those a provider accepts is set per provider with DD_SERVER_WEBHOOK_REGISTRIES_<PROVIDER>_MODES.',
      },
      metricsBearerAuth: {
        type: 'http',
        scheme: 'bearer',
        description: 'DD_SERVER_METRICS_TOKEN bearer token for /metrics endpoint',
      },
    },
    schemas: openApiSchemas,
  },
  paths: openApiPaths,
} as const;
