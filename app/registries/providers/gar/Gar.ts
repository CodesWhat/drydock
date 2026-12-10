import BaseRegistry, { type BaseRegistryConfiguration } from '../../BaseRegistry.js';

interface GarRegistryConfiguration extends BaseRegistryConfiguration {
  clientemail?: string;
  privatekey?: string;
}

interface GarTokenResponse {
  access_token?: unknown;
  token?: unknown;
}

/**
 * Google Artifact Registry integration.
 */
class Gar extends BaseRegistry<GarRegistryConfiguration> {
  private getServiceAccountCredentials(): string | undefined {
    /* v8 ignore next 3 -- GAR object config requires clientemail; absence is an anonymous fallback. */
    if (!this.configuration.clientemail) {
      return undefined;
    }

    return Gar.base64Encode(
      '_json_key',
      JSON.stringify({
        client_email: this.configuration.clientemail,
        private_key: this.configuration.privatekey,
      }),
    );
  }

  private extractToken(response: { data?: GarTokenResponse }): unknown {
    return response.data?.token || response.data?.access_token;
  }

  protected override getBearerChallengeAuthOptions() {
    return {
      credentials: this.getServiceAccountCredentials(),
      tokenExtractor: (response: { data?: GarTokenResponse }) => this.extractToken(response),
      tokenFailureMessage: `Unable to authenticate registry ${this.getId()}: GAR token endpoint response does not contain token`,
    };
  }

  getConfigurationSchema() {
    return this.joi
      .alternatives([
        this.joi.string().valid(''),
        this.joi.object().keys({
          clientemail: this.joi.string().required(),
          privatekey: this.joi.string().required(),
        }),
      ])
      .messages({
        'alternatives.match':
          'GAR configuration must be an empty value (anonymous) or an object with "clientemail" and "privatekey" (service account)',
        'alternatives.types':
          'GAR configuration must be an empty value (anonymous) or an object with "clientemail" and "privatekey" (service account)',
      });
  }

  maskConfiguration() {
    return this.maskFields(['privatekey']);
  }

  match(image) {
    const registryHostname = this.getRegistryHostname(image.registry?.url || '');
    return /^(?:[a-z0-9-]+\.)*[a-z0-9-]+-docker\.pkg\.dev$/i.test(registryHostname);
  }

  normalizeImage(image) {
    return this.normalizeImageUrl(image);
  }

  async authenticate(image, requestOptions) {
    if (!this.configuration.clientemail) {
      return this.withTlsRequestOptions(requestOptions);
    }

    const registryHostname = this.getRegistryHostname(image.registry?.url || '');
    if (!registryHostname) {
      throw new Error(`Unable to authenticate registry ${this.getId()}: image has no registry url`);
    }
    const tokenUrl = new URL('/v2/token', `https://${registryHostname}`);
    tokenUrl.searchParams.set('scope', `repository:${image.name}:pull`);
    tokenUrl.searchParams.set('service', registryHostname);

    return this.authenticateBearerFromAuthUrl(
      requestOptions,
      tokenUrl.toString(),
      this.getServiceAccountCredentials(),
      (response) => this.extractToken(response),
      `Unable to authenticate registry ${this.getId()}: GAR token endpoint response does not contain token`,
      `https://${registryHostname}`,
    );
  }

  async getAuthPull() {
    if (!this.configuration.clientemail || !this.configuration.privatekey) {
      return undefined;
    }
    return {
      username: '_json_key',
      password: JSON.stringify({
        client_email: this.configuration.clientemail,
        private_key: this.configuration.privatekey,
      }),
    };
  }
}

export default Gar;
