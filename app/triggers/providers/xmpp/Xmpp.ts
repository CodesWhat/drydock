import { randomUUID } from 'node:crypto';
import { client, xml } from '@xmpp/client';
import Trigger, { type BatchRuntimeContext, type TriggerConfiguration } from '../Trigger.js';

interface XmppConfiguration extends TriggerConfiguration {
  service: string;
  domain?: string;
  user: string;
  password: string;
  to: string;
  timeout: number;
}

// How long to wait, after sending, for a bounce or the ping reply.
const XMPP_REPLY_WAIT_MS = 3_000;
// Stream errors (RFC 6120 4.9.3) that refuse what was sent, not just the connection.
const XMPP_REJECTION_CONDITIONS = new Set<unknown>([
  'bad-format',
  'improper-addressing',
  'invalid-from',
  'invalid-xml',
  'not-well-formed',
  'policy-violation',
  'restricted-xml',
  'unsupported-stanza-type',
]);

/**
 * XMPP Trigger implementation. Opens a session per message, sends one chat
 * message and closes the session.
 * Session flow adapted from What's up Docker (MIT, Copyright (c) 2019 Manfred Martin).
 */
class Xmpp extends Trigger<XmppConfiguration> {
  /**
   * Get the Trigger configuration schema.
   * @returns {*}
   */
  getConfigurationSchema() {
    return this.joi.object().keys({
      service: this.joi
        .string()
        .uri({ scheme: ['xmpp', 'xmpps', 'ws', 'wss'] })
        .required(),
      domain: this.joi.string(),
      user: this.joi.string().required(),
      password: this.joi.string().required(),
      to: this.joi.string().required(),
      timeout: this.joi.number().greater(0).default(10_000),
    });
  }

  /**
   * Sanitize sensitive data
   * @returns {*}
   */
  maskConfiguration() {
    return this.maskFields(['password']);
  }

  /**
   * Send an XMPP message with new container version details.
   * @param container the container
   * @returns {Promise<void>}
   */
  async trigger(container) {
    return this.sendMessage(this.renderSimpleTitle(container), this.renderSimpleBody(container));
  }

  /**
   * Send an XMPP message with new container versions details.
   * @param containers
   * @returns {Promise<void>}
   */
  async triggerBatch(containers, runtimeContext?: BatchRuntimeContext) {
    return this.sendMessage(
      this.renderBatchTitle(containers, runtimeContext),
      this.renderBatchBody(containers, runtimeContext),
    );
  }

  /**
   * Post a chat message to the configured recipient.
   * @param title the title to post
   * @param body the body to post
   * @returns {Promise<void>}
   */
  async sendMessage(title: string, body: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const { to } = this.configuration;
      const messageId = randomUUID();
      const pingId = randomUUID();
      let settled = false;
      let sending = false;
      let sent = false;
      let replyHandle: NodeJS.Timeout | undefined;
      const xmpp = client({
        service: this.configuration.service,
        domain: this.configuration.domain,
        username: this.configuration.user,
        password: this.configuration.password,
      });
      const stop = () => xmpp.stop().catch(() => undefined);

      const settle = (error?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeoutHandle);
        clearTimeout(replyHandle);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      const timeoutHandle = setTimeout(() => {
        const error = new Error(`XMPP session timed out after ${this.configuration.timeout}ms`);
        this.log.error(error.message);
        settle(error);
        stop();
      }, this.configuration.timeout);

      // @xmpp/client reconnects after every disconnect until stopped, so every
      // failure path stops the client, and a reconnect that comes online after
      // the delivery already failed must not send it late.
      xmpp.on('error', (error: Error & { condition?: unknown }) => {
        this.log.error(`XMPP error (${error.message})`);
        // Once the message is out, failing on a lost connection would only make
        // the retry send it twice. A refusal by the server still fails.
        settle(sent && !XMPP_REJECTION_CONDITIONS.has(error.condition) ? undefined : error);
        stop();
      });

      xmpp.on('stanza', (stanza) => {
        const { id, type } = stanza.attrs;
        if (id === messageId && type === 'error') {
          const condition = stanza
            .getChild('error')
            ?.children.find((child) => typeof child !== 'string' && child.name !== 'text');
          const error = new Error(
            `XMPP message to ${to} was not delivered (${(condition as { name?: string } | undefined)?.name ?? 'unknown error'})`,
          );
          this.log.error(error.message);
          settle(error);
          stop();
        } else if (id === pingId) {
          // Any reply will do: a server without ping support answers with an error.
          settle();
          stop();
        }
      });

      xmpp.on('online', async (address) => {
        if (settled) {
          await stop();
          return;
        }
        // A reconnect while waiting for a reply must not send the message again.
        if (sending) {
          return;
        }
        sending = true;
        try {
          await xmpp.send(
            xml(
              'message',
              { id: messageId, type: 'chat', to },
              xml('body', {}, `${title}\n\n${body}`),
            ),
          );
        } catch (error: unknown) {
          settle(error as Error);
          await stop();
          return;
        }
        sent = true;
        if (settled) {
          return;
        }
        clearTimeout(timeoutHandle);
        replyHandle = setTimeout(() => {
          settle();
          stop();
        }, XMPP_REPLY_WAIT_MS);
        // The server handles stanzas in order, so a bounce it raises itself
        // arrives before its ping reply (XEP-0199).
        try {
          await xmpp.send(
            xml(
              'iq',
              { id: pingId, type: 'get', to: address?.domain ?? this.configuration.domain },
              xml('ping', { xmlns: 'urn:xmpp:ping' }),
            ),
          );
        } catch {
          settle();
          await stop();
        }
      });

      xmpp.start().catch((error: Error) => {
        this.log.error(`XMPP start error (${error.message})`);
        settle(error);
        stop();
      });
    });
  }
}

export default Xmpp;
