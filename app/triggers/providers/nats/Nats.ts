import {
  type ConnectionOptions,
  connect,
  ErrorCode,
  Events,
  type NatsConnection,
  nkeyAuthenticator,
  type Status,
} from 'nats';
import Trigger, { type BatchRuntimeContext, type TriggerConfiguration } from '../Trigger.js';

interface NatsConfiguration extends TriggerConfiguration {
  servers: string;
  subject: string;
  user?: string;
  password?: string;
  token?: string;
  /** NKey seed (starts with `SU`). */
  nkey?: string;
  disabletitle: boolean;
}

const encoder = new TextEncoder();

/**
 * NATS Trigger implementation.
 * Payload contract adapted from What's up Docker (MIT, Copyright (c) 2019 Manfred Martin).
 */
class Nats extends Trigger<NatsConfiguration> {
  private connection?: NatsConnection;
  private pendingConnection?: Promise<NatsConnection>;
  /** Sends waiting on the server, so a permission error can fail them. */
  private readonly pendingSends = new Set<{ denied: boolean }>();

  /**
   * Get the Trigger configuration schema.
   * @returns {*}
   */
  getConfigurationSchema() {
    return this.joi.object().keys({
      servers: this.joi.string().required(),
      subject: this.joi.string().default('drydock.container'),
      user: this.joi.string(),
      password: this.joi.string(),
      token: this.joi.string(),
      nkey: this.joi.string(),
      disabletitle: this.joi.boolean().default(false),
    });
  }

  /**
   * Sanitize sensitive data
   * @returns {*}
   */
  maskConfiguration() {
    return this.maskFields(['password', 'token', 'nkey']);
  }

  /**
   * Get the active NATS connection, reconnecting when it was closed.
   * @returns {Promise<NatsConnection>}
   */
  async getConnection(): Promise<NatsConnection> {
    if (this.connection && !this.connection.isClosed()) {
      return this.connection;
    }
    // Concurrent sends share one attempt, so they all see the same server.
    this.pendingConnection ??= this.openConnection().finally(() => {
      this.pendingConnection = undefined;
    });
    return this.pendingConnection;
  }

  private async openConnection(): Promise<NatsConnection> {
    const options: ConnectionOptions = {
      servers: this.configuration.servers
        .split(',')
        .map((server) => server.trim())
        .filter((server) => server.length > 0),
    };
    if (this.configuration.user && this.configuration.password) {
      options.user = this.configuration.user;
      options.pass = this.configuration.password;
    } else if (this.configuration.token) {
      options.token = this.configuration.token;
    } else if (this.configuration.nkey) {
      options.authenticator = nkeyAuthenticator(encoder.encode(this.configuration.nkey));
    }
    const connection = await connect(options);
    this.watchStatus(connection).catch((error: unknown) => {
      this.log.debug(`NATS status monitoring stopped (${(error as Error).message})`);
    });
    this.connection = connection;
    return connection;
  }

  /**
   * Read the errors the server reports. A denied publish only shows up here:
   * flush() still resolves. The iterator ends when the connection closes.
   */
  private async watchStatus(connection: NatsConnection): Promise<void> {
    for await (const status of connection.status()) {
      if (status.type === Events.Error) {
        this.handleStatusError(status);
      }
    }
  }

  private handleStatusError({ data, permissionContext }: Status): void {
    const detail = permissionContext
      ? `: ${permissionContext.operation} on ${permissionContext.subject}`
      : '';
    this.log.warn(`NATS server error (${data}${detail})`);
    // The context is missing when the client cannot parse the server's wording,
    // so a violation without one counts against the publish too.
    const deniesPublish =
      data === ErrorCode.PermissionsViolation &&
      (!permissionContext ||
        (permissionContext.operation === 'publish' &&
          permissionContext.subject === this.configuration.subject));
    if (deniesPublish) {
      for (const send of this.pendingSends) {
        send.denied = true;
      }
    }
  }

  /**
   * Publish a single container update to the NATS subject.
   * @param container the container
   * @returns {Promise<void>}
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
   * Publish a batch of container updates to the NATS subject.
   * @param containers
   * @returns {Promise<void>}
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
   * Publish a payload to the configured subject and flush it to the server.
   * @param message the payload
   * @returns {Promise<void>}
   */
  async publishMessage(message: Record<string, unknown>): Promise<void> {
    const connection = await this.getConnection();
    const send = { denied: false };
    this.pendingSends.add(send);
    try {
      connection.publish(this.configuration.subject, encoder.encode(JSON.stringify(message)));
      await connection.flush();
      // The server's error precedes the flush reply, but the status iterator
      // delivers it asynchronously.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      this.pendingSends.delete(send);
    }
    if (send.denied) {
      throw new Error(
        `NATS server denied publishing to subject "${this.configuration.subject}" (permissions violation)`,
      );
    }
  }

  /**
   * Drain and close the NATS connection on deregistration.
   */
  async deregisterComponent(): Promise<void> {
    await super.deregisterComponent();
    const connection = this.connection;
    this.connection = undefined;
    try {
      if (connection && !connection.isClosed()) {
        await connection.drain();
      }
    } catch (error: unknown) {
      this.log.debug(`Error draining NATS connection (${(error as Error).message})`);
    }
  }
}

export default Nats;
