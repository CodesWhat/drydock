/**
 * `DD_GPU_{name}_*`: the GPU exporters the controller scrapes, one source per
 * exporter, and `DD_GPU_INTERVAL` for all of them.
 *
 * Errors are written here rather than taken from Joi, so no message can repeat a
 * value: several of these settings are credentials.
 */
import joi from 'joi';
import { ddEnvVars, get } from '../configuration/index.js';

const DEFAULT_GPU_INTERVAL_SECONDS = 15;
const MIN_GPU_INTERVAL_SECONDS = 5;
const DEFAULT_GPU_ALERT_FOR_SECONDS = 300;

export interface GpuAlertSettings {
  utilization?: number;
  memory?: number;
  temperature?: number;
  forSeconds: number;
}

export interface GpuSourceConfiguration {
  name: string;
  url: string;
  watcher: string;
  agent?: string;
  user?: string;
  password?: string;
  bearer?: string;
  cafile?: string;
  alerts: GpuAlertSettings;
}

export interface GpuConfiguration {
  intervalSeconds: number;
  sources: GpuSourceConfiguration[];
}

export class GpuConfigurationError extends Error {
  /** Shaped like a Joi error, so `config validate` can point at the setting. */
  readonly details: Array<{ path: string[] }>;

  constructor(message: string, path: string[]) {
    super(`Invalid GPU source configuration: ${message}`);
    this.name = 'GpuConfigurationError';
    this.details = [{ path }];
  }
}

/** 0 turns a limit off; unset takes the default. */
const percentSchema = joi.number().min(0).max(100);

const sourceSchema = joi
  .object({
    url: joi
      .string()
      .uri({ scheme: ['http', 'https'] })
      .required(),
    watcher: joi.string().lowercase().default('local'),
    agent: joi.string(),
    user: joi.string(),
    password: joi.string(),
    bearer: joi.string(),
    cafile: joi.string(),
    alert: joi
      .object({
        utilization: percentSchema,
        memory: percentSchema,
        temperature: joi.number().min(0).max(200),
        for: joi.number().integer().min(0).default(DEFAULT_GPU_ALERT_FOR_SECONDS),
      })
      .default(),
  })
  .and('user', 'password')
  .nand('bearer', 'user');

const intervalSchema = joi
  .number()
  .integer()
  .min(MIN_GPU_INTERVAL_SECONDS)
  .default(DEFAULT_GPU_INTERVAL_SECONDS);

const SOURCE_NAME_PATTERN = /^[a-z0-9-]{1,63}$/;

function envKey(path: string[]): string {
  return ['DD_GPU', ...path].join('_').toUpperCase();
}

function describe(detail: joi.ValidationErrorItem, path: string[]): string {
  const key = envKey(path);
  switch (detail.type) {
    case 'any.required':
      return `${key} is required`;
    case 'string.uriCustomScheme':
      return `${key} must be an http or https URL`;
    case 'number.base':
      return `${key} must be a number`;
    case 'number.integer':
      return `${key} must be a whole number`;
    case 'number.min':
      return `${key} must be at least ${(detail.context as { limit: number }).limit}`;
    case 'number.max':
      return `${key} must be at most ${(detail.context as { limit: number }).limit}`;
    case 'object.unknown':
      return `${key} is not a known setting`;
    case 'object.and':
      return `${key} needs both _USER and _PASSWORD`;
    case 'object.nand':
      return `${key} takes _BEARER or _USER and _PASSWORD, not both`;
    default:
      return `${key} is not valid, expected DD_GPU_{name}_URL and its settings`;
  }
}

function check<T>(schema: joi.Schema, value: unknown, path: string[]): T {
  const result = schema.validate(value);
  if (result.error) {
    const detail = result.error.details[0];
    const fullPath = [...path, ...detail.path.map(String)];
    throw new GpuConfigurationError(describe(detail, fullPath), fullPath);
  }
  return result.value as T;
}

interface ValidatedSource extends Omit<GpuSourceConfiguration, 'name' | 'alerts'> {
  alert: Omit<GpuAlertSettings, 'forSeconds'> & { for: number };
}

function readSource(name: string, raw: unknown): GpuSourceConfiguration {
  if (!SOURCE_NAME_PATTERN.test(name)) {
    throw new GpuConfigurationError(
      `${envKey([name])}: a source name may use letters, digits and hyphens`,
      [name],
    );
  }
  const { alert, url, ...rest } = check<ValidatedSource>(sourceSchema, raw, [name]);
  const parsed = new URL(url);
  if (parsed.username !== '' || parsed.password !== '') {
    throw new GpuConfigurationError(
      `${envKey([name, 'url'])} must not carry a user name or password, use ${envKey([name, 'user'])} and ${envKey([name, 'password'])}`,
      [name, 'url'],
    );
  }
  const { for: forSeconds, ...limits } = alert;
  return { name, url, ...rest, alerts: { ...limits, forSeconds } };
}

/**
 * The configured sources, ordered by name.
 * @throws GpuConfigurationError when a setting is wrong
 */
export function getGpuConfiguration(
  env: Record<string, string | undefined> = ddEnvVars,
): GpuConfiguration {
  const gpuEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => key.startsWith('DD_GPU_')),
  );
  const { interval, ...sources } = get('dd.gpu', gpuEnv) as Record<string, unknown>;
  if (typeof interval === 'object') {
    throw new GpuConfigurationError('interval is a reserved name, not a source name', ['interval']);
  }
  return {
    intervalSeconds: check<number>(intervalSchema, interval, ['interval']),
    sources: Object.keys(sources)
      .sort()
      .map((name) => readSource(name, sources[name])),
  };
}
