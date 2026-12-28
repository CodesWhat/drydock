import { i18n } from '../boot/i18n';

/**
 * The env-file image tag change an interpolated compose image would get
 * (`compose.envTag` in the preview): the change and the services that share
 * the variable, or why it is refused.
 */
export type ContainerComposeEnvTagPreview =
  | {
      ok: true;
      summary: string;
      variable: string;
      envFile: string;
      currentValue: string;
      nextValue: string;
      services: string[];
    }
  | { ok: false; code: string; reason: string };

export interface ContainerComposePreview {
  files: string[];
  service?: string;
  writableFile?: string;
  willWrite?: boolean;
  patch?: string;
  envTag?: ContainerComposeEnvTagPreview;
}

export interface ContainerPreviewPayload extends Record<string, unknown> {
  compose?: ContainerComposePreview;
}

export interface PreviewErrorAction {
  code: 'open-registry-settings' | 'open-trigger-settings';
  href: '/registries' | '/triggers';
}

export class PreviewRequestError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  readonly action?: PreviewErrorAction;

  constructor(options: {
    code: string;
    message: string;
    status: number;
    details?: Record<string, unknown>;
    action?: PreviewErrorAction;
  }) {
    super(options.message);
    this.name = 'PreviewRequestError';
    this.code = options.code;
    this.status = options.status;
    this.details = options.details;
    this.action = options.action;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

export function getPreviewUpdateKind(updateKind: unknown): unknown {
  return asRecord(updateKind)?.kind || updateKind;
}

function normalizeStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return [];
    }
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return normalizeStringList(parsed);
        }
      } catch {
        // Keep fallback split behavior for non-JSON values.
      }
    }
    return trimmed
      .split(/[\n,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
}

function pickFirstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== 'string') {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return undefined;
}

function pickFirstBoolean(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === 'boolean') {
      return value;
    }
  }
  return undefined;
}

function normalizePatch(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.trim().length > 0 ? value : undefined;
  }
  if (Array.isArray(value)) {
    const lines = value
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trimEnd())
      .filter((entry) => entry.length > 0);
    if (lines.length > 0) {
      return lines.join('\n');
    }
  }
  return undefined;
}

export function normalizeComposeEnvTagPreview(
  value: unknown,
): ContainerComposeEnvTagPreview | undefined {
  const envTag = asRecord(value);
  if (!envTag) {
    return undefined;
  }
  if (envTag.ok === true) {
    const summary = pickFirstString(envTag.summary);
    const variable = pickFirstString(envTag.variable);
    const envFile = pickFirstString(envTag.envFile);
    const currentValue = pickFirstString(envTag.currentValue);
    const nextValue = pickFirstString(envTag.nextValue);
    if (!summary || !variable || !envFile || !currentValue || !nextValue) {
      return undefined;
    }
    return {
      ok: true,
      summary,
      variable,
      envFile,
      currentValue,
      nextValue,
      services: normalizeStringList(envTag.services),
    };
  }
  if (envTag.ok === false) {
    const code = pickFirstString(envTag.code);
    const reason = pickFirstString(envTag.reason);
    return code && reason ? { ok: false, code, reason } : undefined;
  }
  return undefined;
}

function normalizeComposePreview(
  payload: Record<string, unknown>,
): ContainerComposePreview | undefined {
  const compose = asRecord(payload.compose);
  const composePreview = asRecord(payload.composePreview);
  const composeContext = asRecord(payload.composeContext);

  const files = [
    ...new Set([
      ...normalizeStringList(compose?.files),
      ...normalizeStringList(compose?.paths),
      ...normalizeStringList(compose?.composeFiles),
      ...normalizeStringList(compose?.composePaths),
      ...normalizeStringList(compose?.file),
      ...normalizeStringList(compose?.composeFile),
      ...normalizeStringList(composePreview?.files),
      ...normalizeStringList(composePreview?.paths),
      ...normalizeStringList(composePreview?.composeFiles),
      ...normalizeStringList(composePreview?.composePaths),
      ...normalizeStringList(composePreview?.file),
      ...normalizeStringList(composePreview?.composeFile),
      ...normalizeStringList(composeContext?.files),
      ...normalizeStringList(composeContext?.paths),
      ...normalizeStringList(composeContext?.composeFiles),
      ...normalizeStringList(composeContext?.composePaths),
      ...normalizeStringList(composeContext?.file),
      ...normalizeStringList(composeContext?.composeFile),
      ...normalizeStringList(payload.composeFiles),
      ...normalizeStringList(payload.composePaths),
      ...normalizeStringList(payload.compose_paths),
      ...normalizeStringList(payload.composeFile),
      ...normalizeStringList(payload.compose_file),
    ]),
  ];

  const service = pickFirstString(
    compose?.service,
    compose?.serviceName,
    compose?.composeService,
    composePreview?.service,
    composePreview?.serviceName,
    composePreview?.composeService,
    composeContext?.service,
    composeContext?.serviceName,
    composeContext?.composeService,
    payload.composeService,
    payload.compose_service,
  );

  const writableFile = pickFirstString(
    compose?.writableFile,
    compose?.writeFile,
    compose?.targetFile,
    compose?.targetPath,
    composePreview?.writableFile,
    composePreview?.writeFile,
    composePreview?.targetFile,
    composePreview?.targetPath,
    composeContext?.writableFile,
    composeContext?.writeFile,
    composeContext?.targetFile,
    composeContext?.targetPath,
    payload.composeWritableFile,
    payload.composeWriteFile,
    payload.composeTargetFile,
    payload.composeTargetPath,
  );

  const patch = normalizePatch(
    compose?.patch ??
      compose?.patchPreview ??
      compose?.diff ??
      composePreview?.patch ??
      composePreview?.patchPreview ??
      composePreview?.diff ??
      composeContext?.patch ??
      composeContext?.patchPreview ??
      composeContext?.diff ??
      payload.composePatch ??
      payload.composePatchPreview ??
      payload.composeDiff ??
      payload.patchPreview,
  );

  let willWrite = pickFirstBoolean(
    compose?.willWrite,
    compose?.write,
    compose?.shouldWrite,
    composePreview?.willWrite,
    composePreview?.write,
    composePreview?.shouldWrite,
    composeContext?.willWrite,
    composeContext?.write,
    composeContext?.shouldWrite,
    payload.composeWillWrite,
    payload.composeWrite,
  );

  const envTag = normalizeComposeEnvTagPreview(compose?.envTag);

  const hasComposeDetails = files.length > 0 || !!service || !!writableFile || !!patch;
  if (willWrite === undefined && hasComposeDetails && typeof payload.dryRun === 'boolean') {
    willWrite = !payload.dryRun;
  }

  if (!hasComposeDetails && willWrite === undefined && !envTag) {
    return undefined;
  }

  return {
    files,
    ...(service ? { service } : {}),
    ...(writableFile ? { writableFile } : {}),
    ...(willWrite !== undefined ? { willWrite } : {}),
    ...(patch ? { patch } : {}),
    ...(envTag ? { envTag } : {}),
  };
}

export function normalizePreviewPayload(payload: unknown): ContainerPreviewPayload {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {};
  }
  const source = payload as Record<string, unknown>;
  const normalized = { ...source };
  const compose = normalizeComposePreview(source);
  if (compose) {
    normalized.compose = compose;
  } else {
    delete normalized.compose;
  }
  return normalized;
}

function normalizePreviewErrorAction(value: unknown): PreviewErrorAction | undefined {
  const action = asRecord(value);
  if (action?.href !== '/registries' && action?.href !== '/triggers') {
    return undefined;
  }
  const expectedCode =
    action.href === '/registries' ? 'open-registry-settings' : 'open-trigger-settings';
  if (
    (action.code === undefined &&
      (typeof action.label !== 'string' || action.label.trim().length === 0)) ||
    (action.code !== undefined && action.code !== expectedCode)
  ) {
    return undefined;
  }
  return { code: expectedCode, href: action.href };
}

async function buildPreviewRequestError(response: Response): Promise<PreviewRequestError> {
  let payload: Record<string, unknown> | undefined;
  try {
    payload = asRecord(await response.json());
  } catch {
    payload = undefined;
  }

  const code =
    typeof payload?.code === 'string' && payload.code.trim() !== ''
      ? payload.code
      : 'preview-http-error';
  const fallbackStatus = `(HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`;
  const message =
    typeof payload?.message === 'string' && payload.message.trim() !== ''
      ? payload.message
      : `${i18n.global.t('containerComponents.preview.toasts.failedDetail')} ${fallbackStatus}`;
  const details = asRecord(payload?.details);
  const action = normalizePreviewErrorAction(payload?.action);

  return new PreviewRequestError({
    code,
    message,
    status: response.status,
    ...(details ? { details } : {}),
    ...(action ? { action } : {}),
  });
}

export async function previewContainer(id: string): Promise<ContainerPreviewPayload> {
  const response = await fetch(`/api/v1/containers/${id}/preview`, {
    method: 'POST',
    credentials: 'include',
  });
  if (!response.ok) {
    throw await buildPreviewRequestError(response);
  }
  const payload = await response.json();
  return normalizePreviewPayload(payload);
}
