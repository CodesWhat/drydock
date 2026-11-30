import BaseRegistry, { type BaseRegistryConfiguration } from '../../BaseRegistry.js';
import { getRegistryAuthority } from '../shared/registryAuthority.js';
import { getSelfHostedBasicConfigurationSchema } from '../shared/selfHostedBasicConfigurationSchema.js';

export interface CustomRegistryConfiguration extends BaseRegistryConfiguration {
  url?: string;
}

/**
 * Docker Custom Registry V2 integration.
 */
class Custom<
  TConfiguration extends CustomRegistryConfiguration = CustomRegistryConfiguration,
> extends BaseRegistry<TConfiguration> {
  getConfigurationSchema() {
    return this.joi
      .alternatives()
      .try(this.joi.string().allow(''), getSelfHostedBasicConfigurationSchema(this.joi));
  }

  maskConfiguration() {
    return this.maskFields(['password', 'auth']);
  }

  /**
   * Return true when the image registry is the configured registry, compared by
   * host and port. A substring comparison would let a partial or lookalike URL
   * claim this registry and its credentials.
   * @param image the image
   * @returns {boolean}
   */
  match(image) {
    const configuredUrl = this.configuration?.url;
    const imageUrl = image?.registry?.url;
    if (typeof configuredUrl !== 'string' || typeof imageUrl !== 'string') {
      return false;
    }
    const configuredAuthority = getRegistryAuthority(configuredUrl);
    return configuredAuthority !== '' && configuredAuthority === getRegistryAuthority(imageUrl);
  }

  /**
   * Normalize images according to Custom characteristics.
   * @param image
   * @returns {*}
   */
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

  async authenticate(image, requestOptions) {
    return this.authenticateBasic(requestOptions, this.getAuthCredentials());
  }
}

export default Custom;
