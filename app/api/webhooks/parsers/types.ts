export interface RegistryWebhookReference {
  image: string;
  /** Empty for a manifest pushed by digest only. */
  tag: string;
  digest?: string;
  /**
   * The event named no registry host, so `image` is a bare repository path
   * and its first segment is never a host, even when it looks like one.
   */
  hostless?: true;
}

export interface RegistryWebhookParseResult {
  provider: 'dockerhub' | 'ghcr' | 'harbor' | 'quay' | 'acr' | 'ecr' | 'distribution';
  references: RegistryWebhookReference[];
}
