import axios, { type AxiosRequestConfig } from 'axios';
import type { ContainerImage } from '../../../model/container.js';
import {
  getRegistryRequestTimeoutMs,
  REGISTRY_METADATA_MAX_RESPONSE_BYTES,
} from '../../configuration.js';
import { withRetry } from '../../http-retry.js';
import type { RegistryLookupOptions } from '../../Registry.js';
import { acquireToken, getBucketForUrl } from '../../token-bucket.js';
import Custom, { type CustomRegistryConfiguration } from '../custom/Custom.js';
import { getTokenAuthConfigurationSchema } from '../shared/tokenAuthConfigurationSchema.js';

interface HubTokenResponse {
  token?: unknown;
}

interface HubTagMetadataResponse {
  last_updated?: unknown;
}

interface HubRegistryConfiguration extends CustomRegistryConfiguration {
  token?: string;
}

/**
 * Docker Hub integration.
 */
class Hub extends Custom<HubRegistryConfiguration> {
  override readonly publishedAtIsPushDate = true;

  protected getTrustedAuthHosts(): string[] {
    return ['auth.docker.io'];
  }

  init() {
    this.configuration.url = 'https://registry-1.docker.io';
    if (this.configuration.token) {
      this.configuration.password = this.configuration.token;
    }
  }

  /**
   * Get the Hub configuration schema.
   * @returns {*}
   */
  getConfigurationSchema() {
    return getTokenAuthConfigurationSchema(this.joi);
  }

  /**
   * Sanitize sensitive data
   * @returns {*}
   */
  maskConfiguration() {
    return this.maskFields(['password', 'token', 'auth']);
  }

  /**
   * Return true if image has no registry url.
   * @param image the image
   * @returns {boolean}
   */

  match(image: ContainerImage) {
    const registryUrl = image?.registry?.url;
    if (!registryUrl) {
      return true;
    }
    // normalizeImage() rewrites the url to its canonical form
    // (https://registry-1.docker.io/v2); match must accept that form too so a
    // second normalization pass keeps the hub provider (#1591).
    const registryHost = registryUrl.replace(/^https:\/\//, '').replace(/\/v2\/?$/, '');
    return (
      registryHost === 'docker.io' ||
      (registryHost.endsWith('.docker.io') && /^[a-zA-Z0-9.-]+$/.test(registryHost))
    );
  }

  /**
   * Normalize images according to Hub characteristics.
   * @param image
   * @returns {*}
   */
  normalizeImage(image: ContainerImage) {
    const imageNormalized = super.normalizeImage(image);
    if (imageNormalized.name) {
      imageNormalized.name = imageNormalized.name.includes('/')
        ? imageNormalized.name
        : `library/${imageNormalized.name}`;
    }
    return imageNormalized;
  }

  /**
   * Authenticate to Hub.
   * @param image
   * @param requestOptions
   * @returns {Promise<*>}
   */
  async authenticate(image: ContainerImage, requestOptions: AxiosRequestConfig) {
    const scope = encodeURIComponent(`repository:${image.name}:pull`);
    const credentials = this.getAuthCredentials();
    return this.authenticateBearerFromAuthUrlWithPublicFallback(
      requestOptions,
      `https://auth.docker.io/token?service=registry.docker.io&scope=${scope}&grant_type=password`,
      credentials || undefined,
      {
        providerLabel: 'Docker Hub',
        tokenFailureMessage: `Unable to authenticate registry ${this.getId()}: Docker Hub token endpoint response does not contain token`,
        tokenExtractor: (response: { data?: HubTokenResponse }) => response.data?.token,
      },
    );
  }

  getImageFullName(image: ContainerImage, tagOrDigest: string) {
    let fullName = super.getImageFullName(image, tagOrDigest);
    fullName = fullName.replaceAll('registry-1.docker.io/', '');
    fullName = fullName.replaceAll('docker.io/', '');
    fullName = fullName.replaceAll('library/', '');
    return fullName;
  }

  async getImagePublishedAt(
    image: ContainerImage,
    tag?: string,
    options?: RegistryLookupOptions,
  ): Promise<string | undefined> {
    const tagToLookup = typeof tag === 'string' && tag.length > 0 ? tag : image.tag?.value;
    if (typeof image.name !== 'string' || image.name.length === 0 || !tagToLookup) {
      return undefined;
    }
    return this.memoizePublishedAt(image, tagToLookup, options, () =>
      this.fetchImagePublishedAt(image, tagToLookup),
    );
  }

  private async fetchImagePublishedAt(
    image: ContainerImage,
    tagToLookup: string,
  ): Promise<string | undefined> {
    const metadataUrl = `https://hub.docker.com/v2/repositories/${image.name}/tags/${encodeURIComponent(
      tagToLookup,
    )}`;
    const request = this.withTlsRequestOptions({
      method: 'GET',
      url: metadataUrl,
      maxRedirects: 0,
      maxContentLength: REGISTRY_METADATA_MAX_RESPONSE_BYTES,
      timeout: getRegistryRequestTimeoutMs(),
      headers: {
        Accept: 'application/json',
      },
    });
    const response = await withRetry<HubTagMetadataResponse>(
      async () => {
        await acquireToken(getBucketForUrl(metadataUrl));
        const result = await axios<HubTagMetadataResponse>(request);
        return {
          status: result.status,
          headers: result.headers as Record<string, string | undefined>,
          data: result.data,
        };
      },
      {
        logger: this.log,
        requestLabel: `Docker Hub metadata ${metadataUrl}`,
      },
    );
    const publishedAt = response.data?.last_updated;
    if (typeof publishedAt !== 'string') {
      return undefined;
    }
    return Number.isNaN(Date.parse(publishedAt)) ? undefined : publishedAt;
  }
}

export default Hub;
