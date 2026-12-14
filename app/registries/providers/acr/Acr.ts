import BaseRegistry, { type BaseRegistryConfiguration } from '../../BaseRegistry.js';

// A login server is a host inside azurecr.io, never the bare family itself.
const ACR_LOGIN_SERVER_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.azurecr\.io$/;

interface AcrRegistryConfiguration extends BaseRegistryConfiguration {
  clientid: string;
  clientsecret: string;
  loginserver?: string;
}

/**
 * Azure Container Registry integration.
 */
class Acr extends BaseRegistry<AcrRegistryConfiguration> {
  getConfigurationSchema() {
    return this.joi.object().keys({
      clientid: this.joi.string().required(),
      clientsecret: this.joi.string().required(),
      loginserver: this.joi.string().trim().lowercase().pattern(ACR_LOGIN_SERVER_PATTERN).messages({
        'string.pattern.base':
          '"loginserver" must be a registry host inside azurecr.io, for example myregistry.azurecr.io',
      }),
    });
  }

  /**
   * The registry instance this component is bound to, when the operator pinned
   * its login server. Auth is HTTP Basic with no token exchange, and the request
   * URL comes from the image reference, so nothing else identifies the instance.
   * @returns {string|undefined}
   */
  getInstanceHost(): string | undefined {
    return this.configuration.loginserver;
  }

  /**
   * Sanitize sensitive data
   * @returns {*}
   */
  maskConfiguration() {
    return this.maskFields(['clientsecret']);
  }

  /**
   * Return true if image has not registryUrl.
   * @param image the image
   * @returns {boolean}
   */

  match(image) {
    return this.matchRegistryHost(image, 'azurecr.io');
  }

  /**
   * Normalize image according to AWS ECR characteristics.
   * @param image
   * @returns {*}
   */

  normalizeImage(image) {
    return this.normalizeImageUrl(image);
  }

  async authenticate(image, requestOptions) {
    return this.authenticateBasic(
      {
        ...requestOptions,
        headers: {
          ...(requestOptions?.headers || {}),
        },
      },
      Acr.base64Encode(this.configuration.clientid, this.configuration.clientsecret),
    );
  }

  async getAuthPull() {
    return {
      username: this.configuration.clientid,
      password: this.configuration.clientsecret,
    };
  }
}

export default Acr;
