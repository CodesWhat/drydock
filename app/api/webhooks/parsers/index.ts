import { parseAcrWebhookPayload } from './acr.js';
import { isDistributionEnvelope, parseDistributionWebhookPayload } from './distribution.js';
import { parseDockerHubWebhookPayload } from './docker-hub.js';
import { parseEcrEventBridgePayload } from './ecr.js';
import { parseGhcrWebhookPayload } from './ghcr.js';
import { parseHarborWebhookPayload } from './harbor.js';
import { parseQuayWebhookPayload } from './quay.js';
import type { RegistryWebhookParseResult, RegistryWebhookReference } from './types.js';

interface RegistryWebhookParser {
  provider: RegistryWebhookParseResult['provider'];
  parse: (payload: unknown) => RegistryWebhookReference[];
  /**
   * Recognizes a well-formed payload of this provider that carries nothing to
   * check (a pull event, say). Such a payload gets no references but is not
   * an unsupported payload either.
   */
  recognizes?: (payload: unknown) => boolean;
}

const parsers: RegistryWebhookParser[] = [
  {
    provider: 'dockerhub',
    parse: parseDockerHubWebhookPayload,
  },
  {
    provider: 'ghcr',
    parse: parseGhcrWebhookPayload,
  },
  {
    provider: 'harbor',
    parse: parseHarborWebhookPayload,
  },
  {
    provider: 'quay',
    parse: parseQuayWebhookPayload,
  },
  {
    provider: 'acr',
    parse: parseAcrWebhookPayload,
  },
  {
    provider: 'ecr',
    parse: parseEcrEventBridgePayload,
  },
  {
    provider: 'distribution',
    parse: parseDistributionWebhookPayload,
    recognizes: isDistributionEnvelope,
  },
];

export function parseRegistryWebhookPayload(
  payload: unknown,
): RegistryWebhookParseResult | undefined {
  for (const parser of parsers) {
    const references = parser.parse(payload);
    if (references.length > 0) {
      return {
        provider: parser.provider,
        references,
      };
    }
  }

  const recognizing = parsers.find((parser) => parser.recognizes?.(payload));
  if (recognizing) {
    return { provider: recognizing.provider, references: [] };
  }

  return undefined;
}
