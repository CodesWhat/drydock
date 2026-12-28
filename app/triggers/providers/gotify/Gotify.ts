import http from 'node:http';
import https from 'node:https';
import axios, { type AxiosRequestConfig } from 'axios';
import { getOutboundHttpTimeoutMs } from '../../../configuration/runtime-defaults.js';
import { rejectBodyDroppingRedirect } from '../post-redirect-guard.js';
import Trigger, { type BatchRuntimeContext, type TriggerConfiguration } from '../Trigger.js';

interface GotifyConfiguration extends TriggerConfiguration {
  url: string;
  token: string;
  clientcredential?: string;
  priority?: number;
}

/**
 * Gotify Trigger implementation
 */
class Gotify extends Trigger<GotifyConfiguration> {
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
        .required(),
      token: this.joi.string().required(),
      // An unset Compose variable arrives as an empty string.
      clientcredential: this.joi.string().allow(''),
      priority: this.joi.number().integer().min(0),
    });
  }

  /**
   * Sanitize sensitive data
   * @returns {*}
   */
  maskConfiguration() {
    return this.maskFields(['token', 'clientcredential']);
  }

  /**
   * Init trigger.
   */
  initTrigger() {
    if (this.configuration.resolvenotifications && !this.configuration.clientcredential) {
      this.log.warn(
        'RESOLVENOTIFICATIONS is on without CLIENTCREDENTIAL; Gotify messages will not be deleted',
      );
    }
  }

  /** True when NODE_USE_ENV_PROXY (or --use-env-proxy) routes Node's own agents. */
  private usesNodeEnvProxy(): boolean {
    const { globalAgent } = new URL(this.configuration.url).protocol === 'https:' ? https : http;
    return Boolean((globalAgent as { options?: { proxyEnv?: unknown } }).options?.proxyEnv);
  }

  private requestOptions(credential: string): AxiosRequestConfig {
    return {
      headers: { 'X-Gotify-Key': credential },
      timeout: getOutboundHttpTimeoutMs(),
      // Like the fetch() Gotify was sent with before: HTTP_PROXY applies only with Node's
      // env proxy on, so LAN servers stay reachable.
      proxy: this.usesNodeEnvProxy() ? undefined : false,
      beforeRedirect: rejectBodyDroppingRedirect,
    };
  }

  private getMessageUrl(): string {
    return `${this.configuration.url.replace(/\/$/, '')}/message`;
  }

  /** An axios error holds the request headers, and the base class logs errors. */
  private static rethrowWithoutRequest(error: Error): never {
    throw new Error(error.message);
  }

  private async createMessage(title: string, message: string): Promise<unknown> {
    const response = await axios
      .post(
        this.getMessageUrl(),
        { title, message, priority: this.configuration.priority },
        this.requestOptions(this.configuration.token),
      )
      .catch(Gotify.rethrowWithoutRequest);
    // A login page or a wrong sub-path can answer 200 too.
    if (typeof response.data?.id !== 'number') {
      throw new Error('Gotify did not return a message id; check that URL is the Gotify server');
    }
    return response.data;
  }

  /**
   * Send an HTTP Request to Gotify.
   * @param container the container
   * @returns {Promise<void>}
   */
  async trigger(container) {
    return this.createMessage(this.renderSimpleTitle(container), this.renderSimpleBody(container));
  }

  /**
   * Dismiss a previously sent Gotify notification.
   * @param containerId the container identifier
   * @param triggerResult the message returned by Gotify, containing its id
   */
  async dismiss(containerId, triggerResult) {
    // Only a client credential may delete; the app one gets a 401.
    const { clientcredential } = this.configuration;
    if (triggerResult?.id && clientcredential) {
      this.log.info(`Deleting Gotify message ${triggerResult.id} for container ${containerId}`);
      await axios
        .delete(`${this.getMessageUrl()}/${triggerResult.id}`, {
          ...this.requestOptions(clientcredential),
          // A redirect would carry X-Gotify-Key to wherever it points.
          maxRedirects: 0,
          // 404: the message is already gone.
          validateStatus: (status) => (status >= 200 && status < 300) || status === 404,
        })
        .catch(Gotify.rethrowWithoutRequest);
    }
  }

  /**
   * Send an HTTP Request to Gotify.
   * @param containers
   * @returns {Promise<*>}
   */
  async triggerBatch(containers, runtimeContext?: BatchRuntimeContext) {
    return this.createMessage(
      this.renderBatchTitle(containers, runtimeContext),
      this.renderBatchBody(containers, runtimeContext),
    );
  }
}

export default Gotify;
