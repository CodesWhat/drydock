import { randomUUID } from 'node:crypto';
import amqp, { type Channel, type ChannelModel, type ConfirmChannel, type Options } from 'amqplib';
import Trigger, { type BatchRuntimeContext, type TriggerConfiguration } from '../Trigger.js';

interface AmqpConfiguration extends TriggerConfiguration {
  url: string;
  exchange: string;
  routingkey: string;
  exchangetype: 'direct' | 'topic' | 'fanout' | 'headers';
  persistent: boolean;
  disabletitle: boolean;
}

// How long to wait for the broker to confirm a publish.
const AMQP_CONFIRM_TIMEOUT_MS = 10_000;
// How long to wait for each step of opening a connection and channel.
const AMQP_SETUP_TIMEOUT_MS = 10_000;
// command-invalid and not-implemented: a broker without publisher confirms.
const AMQP_CONFIRM_REFUSED_CODES = new Set<unknown>([503, 540]);

/**
 * AMQP (RabbitMQ) Trigger implementation.
 * Payload contract adapted from What's up Docker (MIT, Copyright (c) 2019 Manfred Martin).
 */
class Amqp extends Trigger<AmqpConfiguration> {
  private connection?: ChannelModel;
  private channel?: Channel;
  private pendingChannel?: Promise<Channel>;
  private confirmsRefused = false;
  private connectionErrorCode: unknown;
  /** Keyed by message id, so a returned message fails its own send only. */
  private readonly returnListeners = new Map<string, () => void>();

  /**
   * Get the Trigger configuration schema.
   * @returns {*}
   */
  getConfigurationSchema() {
    return this.joi.object().keys({
      url: this.joi
        .string()
        .uri({ scheme: ['amqp', 'amqps'] })
        .required(),
      exchange: this.joi.string().allow('').default(''),
      routingkey: this.joi.string().default('drydock-container'),
      exchangetype: this.joi
        .string()
        .valid('direct', 'topic', 'fanout', 'headers')
        .default('topic'),
      persistent: this.joi.boolean().default(true),
      disabletitle: this.joi.boolean().default(false),
    });
  }

  /**
   * Sanitize sensitive data (the url usually embeds the broker credentials).
   * @returns {*}
   */
  maskConfiguration() {
    return this.maskFields(['url']);
  }

  /**
   * Get or create the AMQP channel, reconnecting after a dropped connection.
   * Concurrent callers share one in-flight open, so a burst of first triggers
   * opens one connection and one channel.
   * @returns {Promise<Channel>}
   */
  async getChannel(): Promise<Channel> {
    if (this.channel) {
      return this.channel;
    }
    this.pendingChannel ??= this.openChannel().finally(() => {
      this.pendingChannel = undefined;
    });
    return this.pendingChannel;
  }

  /** Drop a connection; the next one gets to try publisher confirms again. */
  private forgetConnection(connection: ChannelModel): void {
    if (this.connection === connection) {
      this.connection = undefined;
      this.channel = undefined;
      this.confirmsRefused = false;
    }
  }

  /**
   * Bound a setup call: a broker that stops answering would otherwise block every
   * later send. Destroying the socket also fails the call still waiting on it.
   */
  private async withinSetupTimeout<T>(connection: ChannelModel, step: Promise<T>): Promise<T> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        step,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            const error = new Error(
              `AMQP broker did not answer channel setup within ${AMQP_SETUP_TIMEOUT_MS}ms`,
            );
            reject(error);
            this.forgetConnection(connection);
            // amqplib has no public way to drop a connection that stopped answering.
            const { connection: transport } = connection as unknown as {
              connection?: { stream?: { destroy: (reason: Error) => void } };
            };
            transport?.stream?.destroy(error);
          }, AMQP_SETUP_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async getConnection(): Promise<ChannelModel> {
    if (!this.connection) {
      // The socket timeout covers connecting and the opening handshake.
      const connection = await amqp.connect(this.configuration.url, {
        timeout: AMQP_SETUP_TIMEOUT_MS,
      });
      connection.on('error', (error: Error & { code?: unknown }) => {
        this.connectionErrorCode = error.code;
        this.log.warn(`AMQP connection error (${error.message})`);
      });
      connection.on('close', () => this.forgetConnection(connection));
      this.connection = connection;
    }
    return this.connection;
  }

  /**
   * Open a confirm channel, or a plain one when the broker does not do confirms.
   */
  private async createChannel(): Promise<Channel> {
    const connection = await this.getConnection();
    if (!this.confirmsRefused) {
      this.connectionErrorCode = undefined;
      try {
        return await this.withinSetupTimeout(connection, connection.createConfirmChannel());
      } catch (error: unknown) {
        const code = (error as { code?: unknown }).code ?? this.connectionErrorCode;
        if (!AMQP_CONFIRM_REFUSED_CODES.has(code)) {
          throw error;
        }
        this.confirmsRefused = true;
        this.log.warn(
          `AMQP broker refused publisher confirms (${(error as Error).message}); publishing without them, so undelivered messages are not detected`,
        );
        // The refusal closes the channel or the whole connection: start again.
        this.connection = undefined;
        await this.withinSetupTimeout(connection, connection.close()).catch(() => undefined);
      }
    }
    const plain = await this.getConnection();
    return this.withinSetupTimeout(plain, plain.createChannel());
  }

  private async openChannel(): Promise<Channel> {
    const channel = await this.createChannel();
    // The broker closes a channel on a failed assertExchange or a publish to a
    // deleted exchange, and amqplib emits that as 'error'. With no listener the
    // EventEmitter throws and takes the process down, so listen before the
    // first call that can fail, and drop the closed channel so the next
    // trigger opens a fresh one.
    channel.on('error', (error: Error) => {
      this.log.warn(`AMQP channel error (${error.message})`);
    });
    channel.on('close', () => {
      if (this.channel === channel) {
        this.channel = undefined;
      }
    });
    channel.on('return', (message: { properties: { messageId?: string } }) => {
      this.returnListeners.get(String(message.properties.messageId))?.();
    });
    if (this.configuration.exchange) {
      await this.withinSetupTimeout(
        this.connection as ChannelModel,
        Promise.resolve(
          channel.assertExchange(this.configuration.exchange, this.configuration.exchangetype, {
            durable: true,
          }),
        ),
      );
    }
    this.channel = channel;
    return channel;
  }

  /**
   * Publish a single container update to the broker.
   * @param container the container
   * @returns {Promise<boolean>}
   */
  async trigger(container) {
    return this.publishMessage({
      title: this.configuration.disabletitle ? '' : this.renderSimpleTitle(container),
      message: this.renderSimpleBody(container),
      mode: 'simple',
      container,
    });
  }

  /**
   * Publish a batch of container updates to the broker.
   * @param containers
   * @returns {Promise<boolean>}
   */
  async triggerBatch(containers, runtimeContext?: BatchRuntimeContext) {
    return this.publishMessage({
      title: this.configuration.disabletitle
        ? ''
        : this.renderBatchTitle(containers, runtimeContext),
      message: this.renderBatchBody(containers, runtimeContext),
      mode: 'batch',
      eventKind: runtimeContext?.eventKind,
      count: containers.length,
      containers,
    });
  }

  /**
   * Publish a payload to the configured exchange and routing key.
   * @param message the payload
   * @returns {Promise<boolean>}
   */
  async publishMessage(message: Record<string, unknown>) {
    const channel = await this.getChannel();
    const content = Buffer.from(JSON.stringify(message));
    const options = {
      persistent: this.configuration.persistent,
      contentType: 'application/json',
    };
    if (this.confirmsRefused) {
      return channel.publish(
        this.configuration.exchange,
        this.configuration.routingkey,
        content,
        options,
      );
    }
    return this.publishConfirmed(channel as ConfirmChannel, content, options);
  }

  /**
   * Publish and wait for the broker to take the message.
   */
  private publishConfirmed(
    channel: ConfirmChannel,
    content: Buffer,
    options: Options.Publish,
  ): Promise<boolean> {
    const { exchange, routingkey } = this.configuration;
    // Only the default exchange has to route the message. On a named exchange,
    // having no bound queue is ordinary pub/sub.
    const messageId = exchange ? '' : randomUUID();
    return new Promise<boolean>((resolve, reject) => {
      let returned = false;
      let timeout: NodeJS.Timeout | undefined;
      const settle = (error?: unknown) => {
        clearTimeout(timeout);
        this.returnListeners.delete(messageId);
        if (error) {
          reject(error);
        } else {
          resolve(true);
        }
      };
      timeout = setTimeout(() => {
        settle(
          new Error(`AMQP broker did not confirm the message within ${AMQP_CONFIRM_TIMEOUT_MS}ms`),
        );
      }, AMQP_CONFIRM_TIMEOUT_MS);
      if (messageId) {
        this.returnListeners.set(messageId, () => {
          returned = true;
        });
      }
      try {
        channel.publish(
          exchange,
          routingkey,
          content,
          messageId ? { ...options, mandatory: true, messageId } : options,
          // The broker returns an unroutable message before it confirms it.
          (error: unknown) => {
            settle(
              error ??
                (returned
                  ? new Error(
                      `AMQP message was returned as unroutable: check that queue "${routingkey}" exists`,
                    )
                  : undefined),
            );
          },
        );
      } catch (error: unknown) {
        settle(error);
      }
    });
  }

  /**
   * Close the channel and connection on deregistration.
   */
  async deregisterComponent(): Promise<void> {
    await super.deregisterComponent();
    const { channel, connection } = this;
    this.channel = undefined;
    this.connection = undefined;
    try {
      await channel?.close();
      await connection?.close();
    } catch (error: unknown) {
      this.log.debug(`Error closing AMQP connection (${(error as Error).message})`);
    }
  }
}

export default Amqp;
