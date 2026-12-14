import { ECRClient, GetAuthorizationTokenCommand } from '@aws-sdk/client-ecr';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { requireAuthString } from '../../../security/auth.js';
import BaseRegistry, { type BaseRegistryConfiguration } from '../../BaseRegistry.js';
import { getRegistryUserAgent } from '../../Registry.js';

const ECR_PUBLIC_GALLERY_HOSTNAME = 'public.ecr.aws';
const PRIVATE_ECR_HOSTNAME_PATTERN =
  /^[a-z0-9-]+\.dkr\.ecr(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/;
const PRIVATE_ECR_AUTH_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const ECR_AUTH_TOKEN_REFRESH_WINDOW_MS = 5 * 60 * 1000;

/**
 * Elastic Container Registry integration.
 */
interface EcrRegistryConfiguration extends BaseRegistryConfiguration {
  accesskeyid?: string;
  secretaccesskey?: string;
  region?: string;
  accountid?: string;
}

interface EcrAuthTokenCacheEntry {
  cacheKey: string;
  expiresAtMs: number;
  token: string;
}

interface EcrAuthTokenFetchEntry {
  cacheKey: string;
  promise: Promise<string | undefined>;
}

// Authority a private ECR credential may be sent to:
// <account>.dkr.ecr[-fips].<region>.amazonaws.com[.cn], captured region.
const PRIVATE_ECR_ORIGIN_HOST_PATTERN =
  /^[a-z0-9-]+\.dkr\.ecr(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/;

class Ecr extends BaseRegistry<EcrRegistryConfiguration> {
  private privateEcrAuthTokenCache?: EcrAuthTokenCacheEntry;

  private privateEcrAuthTokenFetch?: EcrAuthTokenFetchEntry;

  // Registry host AWS reported (proxyEndpoint) the last time this component authenticated.
  // Advisory only: it is not an instance pin.
  private learnedInstanceHost?: string;

  getConfigurationSchema() {
    return this.joi.alternatives([
      this.joi.string().allow(''),
      this.joi.object().keys({
        accesskeyid: this.joi.string().required(),
        secretaccesskey: this.joi.string().required(),
        region: this.joi.string().required(),
        accountid: this.joi.string().pattern(/^\d{12}$/),
      }),
    ]);
  }

  /**
   * The private registry host this component is bound to, built from the
   * configured `accountid` and `region`. Only an explicit account pins it: the
   * account AWS reports at authorization is the caller's own, while containers
   * may legitimately pull cross-account.
   * @returns {string|undefined}
   */
  getInstanceHost(): string | undefined {
    const { accountid, region } = this.configuration;
    if (!accountid || !region) {
      return undefined;
    }
    const regionCode = region.toLowerCase();
    const suffix = regionCode.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
    const configuredHost = `${accountid}.dkr.ecr.${regionCode}.${suffix}`;
    return PRIVATE_ECR_ORIGIN_HOST_PATTERN.test(configuredHost) ? configuredHost : undefined;
  }

  /**
   * The registry host AWS reported as the proxyEndpoint of the last successful
   * authorization. It never scopes anything; it only lets the webhook origin
   * warning suggest the exact `accountid` to pin.
   * @returns {string|undefined}
   */
  getLearnedInstanceHost(): string | undefined {
    return this.learnedInstanceHost;
  }

  /**
   * Sanitize sensitive data
   * @returns {*}
   */
  maskConfiguration() {
    return this.maskFields(['accesskeyid', 'secretaccesskey']);
  }

  /**
   * Return true if image has not registryUrl.
   * @param image the image
   * @returns {boolean}
   */

  match(image) {
    // Judge the parsed hostname, never the raw URL: a path, query or fragment
    // that merely ends in an ECR hostname must not pass.
    const registryHostname = this.getRegistryHostname(image.registry.url);
    return (
      PRIVATE_ECR_HOSTNAME_PATTERN.test(registryHostname) ||
      registryHostname === ECR_PUBLIC_GALLERY_HOSTNAME
    );
  }

  /**
   * Normalize image according to AWS ECR characteristics.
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
    if (
      !imageNormalized.registry.url.startsWith('https://') &&
      !imageNormalized.registry.url.startsWith('http://')
    ) {
      imageNormalized.registry.url = `https://${imageNormalized.registry.url}/v2`;
    }
    return imageNormalized;
  }

  getPrivateEcrAuthTokenCacheKey() {
    return [
      this.configuration.accesskeyid,
      this.configuration.secretaccesskey,
      this.configuration.region,
    ].join('\0');
  }

  getCachedPrivateEcrAuthToken(cacheKey: string) {
    if (!this.privateEcrAuthTokenCache || this.privateEcrAuthTokenCache.cacheKey !== cacheKey) {
      return undefined;
    }
    if (
      Date.now() >=
      this.privateEcrAuthTokenCache.expiresAtMs - ECR_AUTH_TOKEN_REFRESH_WINDOW_MS
    ) {
      return undefined;
    }
    return this.privateEcrAuthTokenCache.token;
  }

  async requestPrivateEcrAuthToken(cacheKey = this.getPrivateEcrAuthTokenCacheKey()) {
    const { accesskeyid, region, secretaccesskey } = this.configuration;
    // The AWS SDK does not read proxy variables, so hand it the same tunnelling
    // agent the registry's own requests use (undefined when no proxy applies).
    const ecrSuffix = region?.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
    // The SDK honours AWS_ENDPOINT_URL_ECR / AWS_ENDPOINT_URL, so match NO_PROXY against
    // the endpoint it will actually contact rather than the public one.
    const sdkEndpoint = process.env.AWS_ENDPOINT_URL_ECR || process.env.AWS_ENDPOINT_URL;
    const httpsAgent = this.applyOutboundProxy({
      url:
        sdkEndpoint && URL.canParse(sdkEndpoint)
          ? sdkEndpoint
          : `https://api.ecr.${region}.${ecrSuffix}`,
      ...this.withTlsRequestOptions({}),
    }).httpsAgent;
    const requestHandler = httpsAgent ? new NodeHttpHandler({ httpsAgent }) : undefined;
    const ecr = new ECRClient({
      credentials: {
        accessKeyId: accesskeyid,
        secretAccessKey: secretaccesskey,
      },
      region,
      customUserAgent: getRegistryUserAgent(),
      ...(requestHandler ? { requestHandler } : {}),
    });
    const command = new GetAuthorizationTokenCommand({});
    const authorizationToken = await ecr.send(command);
    const { authorizationToken: token, proxyEndpoint } = authorizationToken.authorizationData[0];
    if (
      cacheKey === this.getPrivateEcrAuthTokenCacheKey() &&
      this.isApprovedPrivateEcrRequestUrl(proxyEndpoint)
    ) {
      this.learnedInstanceHost = new URL(String(proxyEndpoint)).hostname.toLowerCase();
    }
    if (
      typeof token === 'string' &&
      token.trim().length > 0 &&
      cacheKey === this.getPrivateEcrAuthTokenCacheKey()
    ) {
      this.privateEcrAuthTokenCache = {
        cacheKey,
        expiresAtMs: Date.now() + PRIVATE_ECR_AUTH_TOKEN_TTL_MS,
        token,
      };
    }
    return token;
  }

  async fetchPrivateEcrAuthToken() {
    const cacheKey = this.getPrivateEcrAuthTokenCacheKey();
    const cachedToken = this.getCachedPrivateEcrAuthToken(cacheKey);
    if (cachedToken !== undefined) {
      return cachedToken;
    }
    if (this.privateEcrAuthTokenFetch?.cacheKey === cacheKey) {
      return this.privateEcrAuthTokenFetch.promise;
    }

    const fetchEntry = {
      cacheKey,
      promise: this.requestPrivateEcrAuthToken(cacheKey).finally(() => {
        if (this.privateEcrAuthTokenFetch === fetchEntry) {
          this.privateEcrAuthTokenFetch = undefined;
        }
      }),
    };
    this.privateEcrAuthTokenFetch = fetchEntry;
    return fetchEntry.promise;
  }

  /**
   * True only when the request about to carry the private ECR credential goes
   * over HTTPS, on the default port and without userinfo, to an ECR registry
   * host in the configured region. Judges the parsed URL of the real request,
   * never the stored registry string or any text outside the authority.
   */
  isApprovedPrivateEcrRequestUrl(requestUrl: unknown): boolean {
    if (typeof requestUrl !== 'string') {
      return false;
    }
    let parsed: URL;
    try {
      parsed = new URL(requestUrl);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
      return false;
    }
    const hostMatch = PRIVATE_ECR_ORIGIN_HOST_PATTERN.exec(parsed.hostname);
    const configuredRegion = this.configuration.region?.toLowerCase();
    return (
      hostMatch !== null && configuredRegion !== undefined && hostMatch[1] === configuredRegion
    );
  }

  isPublicGalleryUrl(value: unknown): boolean {
    return (
      typeof value === 'string' && this.getRegistryHostname(value) === ECR_PUBLIC_GALLERY_HOSTNAME
    );
  }

  async authenticate(image, requestOptions) {
    const requestOptionsWithAuth = {
      ...requestOptions,
      headers: {
        ...(requestOptions?.headers || {}),
      },
    };
    // A configured private credential also counts as "credentialed" when the
    // registry is picked, so public gallery images can land here too. Judge
    // that by the real request host, never the stored registry string.
    const isPublicGallery = this.configuration.accesskeyid
      ? this.isPublicGalleryUrl(requestOptions?.url)
      : this.isPublicGalleryUrl(image?.registry?.url);
    if (isPublicGallery) {
      // Public ECR gallery, anonymous bearer exchange
      return this.authenticateBearerFromAuthUrl(
        requestOptionsWithAuth,
        'https://public.ecr.aws/token/',
        undefined,
        undefined,
        `Unable to authenticate registry ${this.getId()}: public ECR token endpoint response does not contain token`,
        'https://public.ecr.aws',
      );
    }
    // Private registry
    if (this.configuration.accesskeyid) {
      // Stored registry URLs can come from an enrolled agent, so bind the
      // credential to the actual request origin before it is even fetched.
      if (!this.isApprovedPrivateEcrRequestUrl(requestOptions?.url)) {
        throw new Error(
          `Unable to authenticate registry ${this.getId()}: request target is not an approved ECR registry origin`,
        );
      }
      const tokenValue = await this.fetchPrivateEcrAuthToken();
      return this.authenticateBasic(
        requestOptionsWithAuth,
        requireAuthString(
          tokenValue,
          `Unable to authenticate registry ${this.getId()}: ECR authorization token is missing`,
        ),
      );
    }
    return this.withTlsRequestOptions(requestOptionsWithAuth);
  }

  /**
   * Pull credentials for the private ECR registry. Every caller must name the
   * registry URL the credential is about to be sent to: it has to pass the same
   * origin check as authenticate() before the credential is even fetched, and
   * a missing target is refused. Stored registry URLs can be agent-reported or
   * come from an image label, so the pull path can't be trusted by default.
   * Public gallery pulls are anonymous and get no credential.
   */
  async getAuthPull(target?: { registryUrl?: unknown }) {
    if (this.configuration.accesskeyid) {
      if (this.isPublicGalleryUrl(target?.registryUrl)) {
        return undefined;
      }
      if (!this.isApprovedPrivateEcrRequestUrl(target?.registryUrl)) {
        throw new Error(
          `Unable to authenticate registry ${this.getId()}: pull target is not an approved ECR registry origin`,
        );
      }
      const tokenValue = requireAuthString(
        await this.fetchPrivateEcrAuthToken(),
        `Unable to authenticate registry ${this.getId()}: ECR authorization token is missing`,
      );
      const decodedToken = Buffer.from(tokenValue, 'base64').toString();
      const auth = decodedToken.split(':');
      if (auth.length !== 2 || !auth[0] || !auth[1]) {
        throw new Error(
          `Unable to authenticate registry ${this.getId()}: ECR authorization token is malformed`,
        );
      }
      return {
        username: auth[0],
        password: auth[1],
      };
    }
    return undefined;
  }
}

export default Ecr;
