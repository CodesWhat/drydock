/**
 * Machine-readable error codes carried in the `code` field of every API error
 * response. Wire format is lowercase kebab-case. Values are stable: clients
 * switch on them, so never rename or reuse one.
 *
 * Status-level codes are the default for a response sent without an explicit
 * code. The specific codes tell apart cases a status alone can't.
 */
export const API_ERROR_CODES = {
  // Status defaults
  BAD_REQUEST: 'bad-request',
  UNAUTHORIZED: 'unauthorized',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not-found',
  CONFLICT: 'conflict',
  GONE: 'gone',
  PAYLOAD_TOO_LARGE: 'payload-too-large',
  UNSUPPORTED_MEDIA_TYPE: 'unsupported-media-type',
  UNPROCESSABLE: 'unprocessable',
  LOCKED: 'locked',
  PRECONDITION_REQUIRED: 'precondition-required',
  RATE_LIMITED: 'rate-limited',
  INTERNAL: 'internal-error',
  NOT_IMPLEMENTED: 'not-implemented',
  BAD_GATEWAY: 'bad-gateway',
  SERVICE_UNAVAILABLE: 'service-unavailable',
  GATEWAY_TIMEOUT: 'gateway-timeout',

  // Specific codes
  STALE_REVISION: 'stale-revision',
  DEPENDENCY_CHAIN_CHANGED: 'dependency-chain-changed',
  IMAGE_NOT_PINNED: 'image-not-pinned',

  // Update preview
  CONTAINER_NOT_FOUND: 'container-not-found',
  CONTAINER_RUNTIME_NOT_FOUND: 'container-runtime-not-found',
  MANIFEST_FETCH_FAILED: 'manifest-fetch-failed',
  NO_TRIGGER_CONFIGURED: 'no-trigger-configured',
  PREVIEW_RUNTIME_ERROR: 'preview-runtime-error',
  REGISTRY_AUTH_FAILED: 'registry-auth-failed',
  REGISTRY_NETWORK_ERROR: 'registry-network-error',
  REGISTRY_NOT_FOUND: 'registry-not-found',

  // Image builds
  IMAGE_TAG_EXISTS: 'image-tag-exists',
  IMAGE_BUILD_BUSY: 'image-build-busy',
  IMAGE_BUILD_UNSUPPORTED: 'image-build-unsupported',
  IMAGE_BUILD_IMAGE_MISSING: 'image-build-image-missing',
  IMAGE_BUILD_ARGS_REQUIRED: 'image-build-args-required',
  IMAGE_BUILD_SECRETS_REQUIRED: 'image-build-secrets-required',
  IMAGE_BUILD_GIT_AUTH_REQUIRED: 'image-build-git-auth-required',
} as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[keyof typeof API_ERROR_CODES];

export type PreviewErrorCode =
  | typeof API_ERROR_CODES.CONTAINER_NOT_FOUND
  | typeof API_ERROR_CODES.CONTAINER_RUNTIME_NOT_FOUND
  | typeof API_ERROR_CODES.MANIFEST_FETCH_FAILED
  | typeof API_ERROR_CODES.NO_TRIGGER_CONFIGURED
  | typeof API_ERROR_CODES.PREVIEW_RUNTIME_ERROR
  | typeof API_ERROR_CODES.REGISTRY_AUTH_FAILED
  | typeof API_ERROR_CODES.REGISTRY_NETWORK_ERROR
  | typeof API_ERROR_CODES.REGISTRY_NOT_FOUND;

const STATUS_DEFAULT_CODES: Readonly<Record<number, ApiErrorCode>> = {
  400: API_ERROR_CODES.BAD_REQUEST,
  401: API_ERROR_CODES.UNAUTHORIZED,
  403: API_ERROR_CODES.FORBIDDEN,
  404: API_ERROR_CODES.NOT_FOUND,
  409: API_ERROR_CODES.CONFLICT,
  410: API_ERROR_CODES.GONE,
  413: API_ERROR_CODES.PAYLOAD_TOO_LARGE,
  415: API_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
  422: API_ERROR_CODES.UNPROCESSABLE,
  423: API_ERROR_CODES.LOCKED,
  428: API_ERROR_CODES.PRECONDITION_REQUIRED,
  429: API_ERROR_CODES.RATE_LIMITED,
  500: API_ERROR_CODES.INTERNAL,
  501: API_ERROR_CODES.NOT_IMPLEMENTED,
  502: API_ERROR_CODES.BAD_GATEWAY,
  503: API_ERROR_CODES.SERVICE_UNAVAILABLE,
  504: API_ERROR_CODES.GATEWAY_TIMEOUT,
};

/**
 * Default code for an HTTP status. A status with no entry of its own (some
 * callers forward an upstream status) falls back to the generic code of its
 * class: bad-request for 4xx, internal-error for everything else.
 */
export function defaultErrorCodeForStatus(statusCode: number): ApiErrorCode {
  return (
    STATUS_DEFAULT_CODES[statusCode] ??
    (statusCode >= 400 && statusCode < 500 ? API_ERROR_CODES.BAD_REQUEST : API_ERROR_CODES.INTERNAL)
  );
}
