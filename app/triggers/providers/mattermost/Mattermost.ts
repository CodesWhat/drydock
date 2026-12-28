import axios from 'axios';
import { getOutboundHttpTimeoutMs } from '../../../configuration/runtime-defaults.js';
import { rejectBodyDroppingRedirect } from '../post-redirect-guard.js';
import Trigger, { type BatchRuntimeContext, type TriggerConfiguration } from '../Trigger.js';

type MattermostMessageBody = {
  text: string;
  channel?: string;
  username?: string;
  icon_emoji?: string;
  icon_url?: string;
};

interface MattermostConfiguration extends TriggerConfiguration {
  url: string;
  channel?: string;
  username?: string;
  iconemoji?: string;
  iconurl?: string;
}

/**
 * Mattermost Trigger implementation
 */
class Mattermost extends Trigger<MattermostConfiguration> {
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
      channel: this.joi.string(),
      username: this.joi.string().default('drydock'),
      iconemoji: this.joi.string(),
      iconurl: this.joi.string().uri({
        scheme: ['http', 'https'],
      }),
      disabletitle: this.joi.boolean().default(false),
    });
  }

  /**
   * Sanitize sensitive data
   * @returns {*}
   */
  maskConfiguration() {
    return this.maskFields(['url']);
  }

  /**
   * Compose title/body in a markdown-friendly format for Mattermost.
   */
  formatTitleAndBody(title, body) {
    return `**${title}**\n\n${body}`;
  }

  async trigger(container) {
    return this.postMessage(this.composeMessage(container));
  }

  async triggerBatch(containers, runtimeContext?: BatchRuntimeContext) {
    return this.postMessage(this.composeBatchMessage(containers, runtimeContext));
  }

  buildMessageBody(text) {
    const body: MattermostMessageBody = { text };
    if (this.configuration.channel) {
      body.channel = this.configuration.channel;
    }
    if (this.configuration.username) {
      body.username = this.configuration.username;
    }
    if (this.configuration.iconemoji) {
      body.icon_emoji = this.configuration.iconemoji;
    }
    if (this.configuration.iconurl) {
      body.icon_url = this.configuration.iconurl;
    }
    return body;
  }

  async postMessage(text) {
    return axios.post(this.configuration.url, this.buildMessageBody(text), {
      headers: {
        'content-type': 'application/json',
      },
      timeout: getOutboundHttpTimeoutMs(),
      beforeRedirect: rejectBodyDroppingRedirect,
    });
  }
}

export default Mattermost;
