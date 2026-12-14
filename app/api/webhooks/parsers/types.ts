export interface RegistryWebhookReference {
  image: string;
  /** Empty for a manifest pushed by digest only. */
  tag: string;
  digest?: string;
}

export interface RegistryWebhookParseResult {
  provider: 'dockerhub' | 'ghcr' | 'harbor' | 'quay' | 'acr' | 'ecr' | 'distribution';
  references: RegistryWebhookReference[];
}
