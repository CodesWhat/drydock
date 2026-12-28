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

/** The part of an incoming stanza read here. @xmpp/client ships no types. */
interface XmppStanza {
  name?: string;
  attrs: { id?: string; type?: string };
  children: Array<string | XmppStanza>;
  getChild: (name: string) => XmppStanza | undefined;
}

/** The condition named in a bounced message's error element. */
function getBounceCondition(stanza: XmppStanza): string {
  const condition = stanza
    .getChild('error')
    ?.children.find((child) => typeof child !== 'string' && child.name !== 'text');
  return (condition as XmppStanza | undefined)?.name ?? 'unknown error';
}

/** Sends one chat message over its own session and waits for the server to take it. */
class XmppDelivery {
  private readonly messageId = randomUUID();
  private readonly pingId = randomUUID();
  private readonly xmpp: ReturnType<typeof client>;
  private settled = false;
  private sending = false;
  private sent = false;
  /** The session timeout, then the wait for a reply once the message is out. */
  private timer: NodeJS.Timeout | undefined;
  private resolve!: () => void;
  private reject!: (error: Error) => void;

  constructor(
    private readonly configuration: XmppConfiguration,
    private readonly log: Pick<Xmpp['log'], 'error'>,
    private readonly text: string,
  ) {
    this.xmpp = client({
      service: configuration.service,
      domain: configuration.domain,
      username: configuration.user,
      password: configuration.password,
    });
  }

  run(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
      this.timer = setTimeout(() => {
        const error = new Error(`XMPP session timed out after ${this.configuration.timeout}ms`);
        this.log.error(error.message);
        void this.finish(error);
      }, this.configuration.timeout);
      this.xmpp.on('error', (error: Error & { condition?: unknown }) => this.onError(error));
      this.xmpp.on('stanza', (stanza) => this.onStanza(stanza));
      this.xmpp.on('online', (address) => this.onOnline(address?.domain));
      this.xmpp.start().catch((error: Error) => {
        this.log.error(`XMPP start error (${error.message})`);
        void this.finish(error);
      });
    });
  }

  /**
   * Settle once and stop the client. @xmpp/client reconnects after every disconnect
   * until stopped, and a reconnect after a failure must not send the message late.
   */
  private async finish(error?: Error): Promise<void> {
    if (!this.settled) {
      this.settled = true;
      clearTimeout(this.timer);
      if (error) {
        this.reject(error);
      } else {
        this.resolve();
      }
    }
    await this.xmpp.stop().catch(() => undefined);
  }

  private onError(error: Error & { condition?: unknown }): void {
    this.log.error(`XMPP error (${error.message})`);
    // Once the message is out, failing on a lost connection would only make
    // the retry send it twice. A refusal by the server still fails.
    const isDelivered = this.sent && !XMPP_REJECTION_CONDITIONS.has(error.condition);
    void this.finish(isDelivered ? undefined : error);
  }

  private onStanza(stanza: XmppStanza): void {
    const { id, type } = stanza.attrs;
    if (id === this.messageId && type === 'error') {
      const error = new Error(
        `XMPP message to ${this.configuration.to} was not delivered (${getBounceCondition(stanza)})`,
      );
      this.log.error(error.message);
      void this.finish(error);
    } else if (id === this.pingId) {
      // Any reply will do: a server without ping support answers with an error.
      void this.finish();
    }
  }

  private async onOnline(serverDomain: string | undefined): Promise<void> {
    if (this.settled) {
      await this.finish();
      return;
    }
    // A reconnect while waiting for a reply must not send the message again.
    if (this.sending) {
      return;
    }
    this.sending = true;
    try {
      await this.xmpp.send(
        xml(
          'message',
          { id: this.messageId, type: 'chat', to: this.configuration.to },
          xml('body', {}, this.text),
        ),
      );
    } catch (error: unknown) {
      await this.finish(error as Error);
      return;
    }
    this.sent = true;
    if (!this.settled) {
      await this.waitForReply(serverDomain ?? this.configuration.domain);
    }
  }

  /**
   * The server handles stanzas in order, so a bounce it raises itself arrives
   * before the reply to this ping (XEP-0199).
   */
  private async waitForReply(serverDomain: string): Promise<void> {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.finish(), XMPP_REPLY_WAIT_MS);
    try {
      await this.xmpp.send(
        xml(
          'iq',
          { id: this.pingId, type: 'get', to: serverDomain },
          xml('ping', { xmlns: 'urn:xmpp:ping' }),
        ),
      );
    } catch {
      await this.finish();
    }
  }
}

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
    return new XmppDelivery(this.configuration, this.log, `${title}\n\n${body}`).run();
  }
}

export default Xmpp;
