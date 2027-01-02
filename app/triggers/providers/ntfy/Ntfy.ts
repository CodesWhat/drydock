import { validateHeaderName, validateHeaderValue } from 'node:http';
import axios, { type AxiosRequestConfig } from 'axios';
import { getOutboundHttpTimeoutMs } from '../../../configuration/runtime-defaults.js';
import type { Container } from '../../../model/container.js';
import { rejectBodyDroppingRedirect } from '../post-redirect-guard.js';
import Trigger, {
  type BatchRuntimeContext,
  getNotificationEvent,
  type TriggerConfiguration,
} from '../Trigger.js';
import { renderSimple } from '../trigger-expression-parser.js';

/**
 * The per-event keys `topics`/`priorities`/action templates can be keyed on.
 * Derived from the notification rule ids the base `Trigger` class dispatches
 * (`update-available`, `update-applied`, `update-failed`, `security-alert`,
 * `container-unhealthy`, `container-resource-threshold`, `maturity-cleared`, `agent-disconnect`,
 * `agent-reconnect`, `gpu-threshold`), stripped of hyphens so each is a single flat env-var
 * segment (`DD_..._TOPICS_UPDATEAVAILABLE` unambiguously maps to
 * `topics.updateavailable`; a hyphen would collide with the underscore used
 * to flatten nested configuration).
 */
const NTFY_EVENT_KEYS = [
  'updateavailable',
  'updateapplied',
  'updatefailed',
  'securityalert',
  'containerunhealthy',
  'containerresourcethreshold',
  'maturitycleared',
  'agentdisconnect',
  'agentreconnect',
  'gputhreshold',
] as const;
type NtfyEventKey = (typeof NTFY_EVENT_KEYS)[number];

function toNtfyEventKey(ruleId: string): NtfyEventKey {
  return ruleId.replaceAll('-', '') as NtfyEventKey;
}

/**
 * Map a batch runtime context's digest event kind (e.g. `security-alert-digest`)
 * to the notification rule id that `resolveTopic`/`resolvePriority` expect
 * (e.g. `security-alert`). Digest event kinds are always the base rule id
 * suffixed with `-digest`, so stripping the suffix recovers it.
 */
function toRuleIdFromEventKind(eventKind: string): string {
  return eventKind.replace(/-digest$/, '');
}

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) as number;
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Split a comma-separated tag list into trimmed tags. Empty items and items
 * with control characters are rejected (`undefined` means invalid).
 */
function parseNtfyTags(value: string): string[] | undefined {
  const tags = value.split(',').map((tag) => tag.trim());
  if (tags.some((tag) => tag === '' || hasControlCharacter(tag))) {
    return undefined;
  }
  return tags;
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

const RESERVED_HEADERS = new Set([
  '__proto__',
  'authorization',
  'common',
  'connection',
  'constructor',
  'content-encoding',
  'content-length',
  'content-type',
  'cookie',
  'delete',
  'expect',
  'get',
  'head',
  'host',
  'http2-settings',
  'keep-alive',
  'options',
  'patch',
  'post',
  'prototype',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'put',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function parseCustomHeaders(raw: string): Record<string, string> | undefined {
  try {
    const headers: unknown = JSON.parse(raw);
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
      return undefined;
    }
    const usedNames = new Set(RESERVED_HEADERS);
    for (const [name, value] of Object.entries(headers)) {
      const lowerName = name.toLowerCase();
      if (usedNames.has(lowerName) || typeof value !== 'string') {
        return undefined;
      }
      validateHeaderName(name);
      validateHeaderValue(name, value);
      usedNames.add(lowerName);
    }
    return headers as Record<string, string>;
  } catch {
    return undefined;
  }
}

const rejectNtfyHeaderRedirect: NonNullable<AxiosRequestConfig['beforeRedirect']> = (
  options,
  response,
  request,
) => {
  rejectBodyDroppingRedirect(options, response, request);
  if (new URL(request.url).origin !== new URL(String(options.href)).origin) {
    throw new Error(
      `HTTP ${response.statusCode} redirect would send ntfy headers to another origin; set the URL to the final address`,
    );
  }
};

interface NtfyAction {
  action: 'view' | 'http';
  label: string;
  url: string;
  method?: string;
  body?: string;
  clear?: boolean;
}

interface NtfyConfiguration extends TriggerConfiguration {
  url: string;
  topic?: string;
  priority?: number;
  topics?: Partial<Record<NtfyEventKey, string>>;
  priorities?: Partial<Record<NtfyEventKey, number>>;
  actions?: NtfyAction[];
  markdown?: boolean;
  tags?: string[];
  icon?: string;
  click?: string;
  auth?: {
    user?: string;
    password?: string;
    token?: string;
    headers?: Record<string, string>;
  };
}

/**
 * Ntfy Trigger implementation
 */
class Ntfy extends Trigger<NtfyConfiguration> {
  /**
   * Get the Trigger configuration schema.
   * @returns {*}
   */
  getConfigurationSchema() {
    return this.joi.object().keys({
      url: this.joi
        .string()
        .uri({
          scheme: ['http', 'https'],
        })
        .default('https://ntfy.sh'),
      topic: this.joi.string(),
      priority: this.joi.number().integer().min(0).max(5),
      topics: this.joi
        .object()
        .keys(Object.fromEntries(NTFY_EVENT_KEYS.map((key) => [key, this.joi.string()]))),
      priorities: this.joi
        .object()
        .keys(
          Object.fromEntries(
            NTFY_EVENT_KEYS.map((key) => [key, this.joi.number().integer().min(0).max(5)]),
          ),
        ),
      actions: this.joi
        .array()
        .max(3)
        .items(
          this.joi.object({
            action: this.joi.string().valid('view', 'http').required(),
            label: this.joi.string().required(),
            url: this.joi.string().required(),
            method: this.joi.string(),
            body: this.joi.string(),
            clear: this.joi.boolean(),
          }),
        ),
      markdown: this.joi.boolean(),
      tags: this.joi
        .string()
        .custom((value, helpers) => parseNtfyTags(value) ?? helpers.error('any.invalid')),
      // Templates may contain `$`-variables, so only the rendered result is
      // checked as an http(s) URL (at send time).
      icon: this.joi.string(),
      click: this.joi.string(),
      auth: this.joi.object({
        user: this.joi.string(),
        password: this.joi.string(),
        token: this.joi.string(),
        headers: this.joi
          .string()
          .custom((value, helpers) => parseCustomHeaders(value) ?? helpers.error('any.invalid')),
      }),
    });
  }

  /**
   * Sanitize sensitive data
   * @returns {*}
   */
  maskConfiguration() {
    return {
      ...this.configuration,
      auth: this.configuration.auth
        ? {
            user: Ntfy.mask(this.configuration.auth.user),
            password: Ntfy.mask(this.configuration.auth.password),
            token: Ntfy.mask(this.configuration.auth.token),
            ...(this.configuration.auth.headers ? { headers: '[REDACTED]' } : {}),
          }
        : undefined,
    };
  }

  /**
   * Resolve the topic for an event kind, falling back to the static `topic`.
   * @param ruleId the notification rule id (e.g. `update-available`)
   * @returns {string|undefined}
   */
  resolveTopic(ruleId: string): string | undefined {
    return this.configuration.topics?.[toNtfyEventKey(ruleId)] ?? this.configuration.topic;
  }

  /**
   * Resolve the priority for an event kind, falling back to the static `priority`.
   * @param ruleId the notification rule id (e.g. `update-available`)
   * @returns {number|undefined}
   */
  resolvePriority(ruleId: string): number | undefined {
    return this.configuration.priorities?.[toNtfyEventKey(ruleId)] ?? this.configuration.priority;
  }

  /**
   * Render the configured action buttons against a container, so `$`-style
   * template expressions in `label`/`url`/`body` resolve the same way
   * `simpletitle`/`simplebody` do.
   * @param container the container providing template variables
   * @returns {*}
   */
  renderActions(container: Container) {
    if (!this.configuration.actions?.length) {
      return undefined;
    }
    const templateContainer = this.getTemplateContainer(container);
    return this.configuration.actions.map((action) => ({
      action: action.action,
      label: renderSimple(action.label, templateContainer),
      url: renderSimple(action.url, templateContainer),
      ...(action.method ? { method: action.method } : {}),
      ...(action.body ? { body: renderSimple(action.body, templateContainer) } : {}),
      ...(action.clear !== undefined ? { clear: action.clear } : {}),
    }));
  }

  /**
   * Render a templated URL field (`icon`/`click`) against a container with the
   * same `$`-variable rendering the actions use. A rendered value that isn't an
   * http(s) URL is dropped with a warning so the notification still goes out.
   * @param field the configuration field name
   * @param container the container providing template variables
   * @returns {string|undefined}
   */
  renderUrlField(field: 'icon' | 'click', container: Container): string | undefined {
    const template = this.configuration[field];
    if (!template) {
      return undefined;
    }
    const rendered = renderSimple(template, this.getTemplateContainer(container));
    if (!isHttpUrl(rendered)) {
      this.log.warn(`Ntfy ${field} "${rendered}" is not a valid http(s) URL; omitting it`);
      return undefined;
    }
    return rendered;
  }

  /**
   * Build the optional rich-notification fields. Unset fields are left out so
   * the payload is unchanged when none are configured.
   * @param container the container providing template variables
   * @returns {*}
   */
  renderRichFields(container: Container | undefined) {
    const icon = container ? this.renderUrlField('icon', container) : undefined;
    const click = container ? this.renderUrlField('click', container) : undefined;
    return {
      ...(this.configuration.markdown ? { markdown: true } : {}),
      ...(this.configuration.tags ? { tags: this.configuration.tags } : {}),
      ...(icon ? { icon } : {}),
      ...(click ? { click } : {}),
    };
  }

  /**
   * Send an HTTP Request to Ntfy.
   * @param container the container
   * @returns {Promise<void>}
   */
  async trigger(container: Container) {
    const ruleId = getNotificationEvent(container)?.kind ?? 'update-available';
    return this.sendHttpRequest({
      topic: this.resolveTopic(ruleId),
      title: this.renderSimpleTitle(container),
      message: this.renderSimpleBody(container),
      priority: this.resolvePriority(ruleId),
      actions: this.renderActions(container),
      ...this.renderRichFields(container),
    });
  }

  /**
   * Send an HTTP Request to Ntfy.
   * @param containers
   * @returns {Promise<*>}
   */
  async triggerBatch(containers: Container[], runtimeContext?: BatchRuntimeContext) {
    const ruleId = runtimeContext?.eventKind
      ? toRuleIdFromEventKind(runtimeContext.eventKind)
      : (getNotificationEvent(containers[0])?.kind ?? 'update-available');
    return this.sendHttpRequest({
      topic: this.resolveTopic(ruleId),
      title: this.renderBatchTitle(containers, runtimeContext),
      message: this.renderBatchBody(containers, runtimeContext),
      priority: this.resolvePriority(ruleId),
      actions: containers.length > 0 ? this.renderActions(containers[0]) : undefined,
      ...this.renderRichFields(containers[0]),
    });
  }

  /**
   * Send http request to Ntfy.
   * @param body
   * @returns {Promise<*>}
   */
  async sendHttpRequest(body) {
    const auth = this.configuration.auth;
    const customHeaders = auth?.headers;
    const options: AxiosRequestConfig = {
      method: 'POST',
      url: this.configuration.url,
      headers: {
        ...customHeaders,
        'Content-Type': 'application/json',
      },
      data: body,
      timeout: getOutboundHttpTimeoutMs(),
      beforeRedirect: customHeaders ? rejectNtfyHeaderRedirect : rejectBodyDroppingRedirect,
    };
    if (auth?.user && auth.password) {
      options.auth = {
        username: auth.user,
        password: auth.password,
      };
    }
    if (auth?.token) {
      options.headers.Authorization = `Bearer ${auth.token}`;
    }
    const response = await axios(options);
    // A published message comes back with its id; a web page or proxy does not.
    if (typeof response.data?.id !== 'string' || !response.data.id) {
      throw new Error('Ntfy did not confirm the message; check that URL is the ntfy server root');
    }
    return response.data;
  }
}

export default Ntfy;
