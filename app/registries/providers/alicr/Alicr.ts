import type { AxiosRequestConfig } from 'axios';
import BaseRegistry from '../../BaseRegistry.js';
import { getBasicAuthConfigurationSchema } from '../shared/basicAuthConfigurationSchema.js';

const ALICR_AUTH_HOST_PATTERN =
  /^(?:dockerauth(?:-intl)?(?:-vpc)?\.[a-z0-9-]+\.aliyuncs\.com|(?:[a-z0-9-]+\.)*cr\.aliyuncs\.com(?:\.cn)?)$/;

/**
 * Alibaba Cloud Container Registry integration.
 */
class Alicr extends BaseRegistry {
  getConfigurationSchema() {
    return getBasicAuthConfigurationSchema(this.joi);
  }

  maskConfiguration() {
    return this.maskFields(['password', 'auth']);
  }

  match(image) {
    const registryHostname = this.getRegistryHostname(image.registry.url);
    return (
      /^registry(?:-intl)?\.[a-z0-9-]+\.aliyuncs\.com$/i.test(registryHostname) ||
      /^(?:[a-z0-9-]+\.)*cr\.aliyuncs\.com(?:\.cn)?$/i.test(registryHostname)
    );
  }

  normalizeImage(image) {
    return this.normalizeImageUrl(image);
  }

  /**
   * Alibaba Cloud answers 401s with a Bearer challenge whose realm lives on a
   * different host than the registry (e.g. dockerauth.<region>.aliyuncs.com),
   * so the registry-host-only trust check would reject every challenge.
   * Accept https realms on Alibaba's own auth and instance domains.
   */
  protected override validateAuthUrlHost(
    authUrl: string,
    requestOptions: AxiosRequestConfig,
  ): void {
    let authHost = '';
    let authProtocol = '';
    try {
      const parsed = new URL(authUrl);
      authHost = parsed.hostname.toLowerCase();
      authProtocol = parsed.protocol;
    } catch {
      // Unparseable URL: let the base check produce its failure.
    }
    if (authProtocol === 'https:' && ALICR_AUTH_HOST_PATTERN.test(authHost)) {
      return;
    }
    super.validateAuthUrlHost(authUrl, requestOptions);
  }

  async authenticate(_image, requestOptions) {
    return this.authenticateBasic(requestOptions, this.getAuthCredentials());
  }
}

export default Alicr;
