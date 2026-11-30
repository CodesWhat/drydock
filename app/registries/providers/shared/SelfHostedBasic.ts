import BaseRegistry, { type BaseRegistryConfiguration } from '../../BaseRegistry.js';
import { getRegistryAuthority } from './registryAuthority.js';
import { getSelfHostedBasicConfigurationSchema } from './selfHostedBasicConfigurationSchema.js';

export interface SelfHostedBasicConfiguration extends BaseRegistryConfiguration {
  url?: string;
}

/**
 * Generic self-hosted Docker v2 registry with optional basic auth.
 */
class SelfHostedBasic<
  TConfiguration extends SelfHostedBasicConfiguration = SelfHostedBasicConfiguration,
> extends BaseRegistry<TConfiguration> {
  getConfigurationSchema() {
    return getSelfHostedBasicConfigurationSchema(this.joi);
  }

  maskConfiguration() {
    return this.maskFields(['password', 'auth']);
  }

  init() {
    if (!this.configuration.url.toLowerCase().startsWith('http')) {
      this.configuration.url = `https://${this.configuration.url}`;
    }
    this.configuration.url = this.configuration.url.replace(/\/+$/, '');
  }

  match(image) {
    const configuredHost = getRegistryAuthority(this.configuration.url);
    const imageHost = getRegistryAuthority(image.registry.url);
    return configuredHost === imageHost;
  }

  normalizeImage(image) {
    const imageNormalized = {
      ...image,
      registry: {
        ...image.registry,
      },
    };
    imageNormalized.registry.url = `${this.configuration.url}/v2`;
    return imageNormalized;
  }

  async authenticate(_image, requestOptions) {
    return this.authenticateBasic(requestOptions, this.getAuthCredentials());
  }
}

export default SelfHostedBasic;
