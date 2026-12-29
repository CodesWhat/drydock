import { once } from 'node:events';
import http2 from 'node:http2';
import net from 'node:net';
import type Dockerode from 'dockerode';
import { openSessionSocket } from './docker-api.js';
import { decodeFields, encodeBytesField, getNumber, getString } from './protobuf.js';
import { openBuildSession, type SessionServices, serveSession } from './session.js';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn, debug: vi.fn(), error: vi.fn() }) },
}));

vi.mock('./docker-api.js', () => ({ openSessionSocket: vi.fn() }));

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

/** Two ends of a real connection: the daemon's and Drydock's. */
async function connection() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const daemon = net.connect((listener.address() as net.AddressInfo).port, '127.0.0.1');
  const [drydock] = (await once(listener, 'connection')) as [net.Socket];
  cleanups.push(() => {
    daemon.destroy();
    drydock.destroy();
    listener.close();
  });
  return { daemon, drydock };
}

function daemonClient(socket: net.Socket) {
  const client = http2.connect('http://session', { createConnection: () => socket });
  client.on('error', () => undefined);
  cleanups.push(() => client.destroy());
  return client;
}

function frame(message: Buffer): Buffer {
  const prefix = Buffer.alloc(5);
  prefix.writeUInt32BE(message.length, 1);
  return Buffer.concat([prefix, message]);
}

async function call(client: http2.ClientHttp2Session, path: string, body: Buffer) {
  const stream = client.request({ ':method': 'POST', ':path': path, te: 'trailers' });
  const chunks: Buffer[] = [];
  let status: unknown;
  stream.on('response', (headers) => {
    status = headers['grpc-status'];
  });
  stream.on('trailers', (trailers) => {
    status = trailers['grpc-status'];
  });
  stream.on('data', (chunk) => chunks.push(chunk));
  stream.on('error', () => undefined);
  stream.end(body);
  // `once` would reject on the stream's error event, which a reset raises.
  await new Promise((resolve) => stream.on('close', resolve));
  return { status, fields: decodeFields(Buffer.concat(chunks).subarray(5)), reset: stream.rstCode };
}

const services: SessionServices = {
  credentials: async (host) => {
    if (host === 'boom.test') {
      throw new Error('lookup broke');
    }
    return host === 'r.test' ? { username: 'bob', password: 'hunter2!' } : undefined;
  },
  secret: (id) => (id === 'npm' ? Buffer.from('s3cret') : undefined),
};

async function start() {
  const { daemon, drydock } = await connection();
  const close = serveSession(drydock, services);
  return { client: daemonClient(daemon), close, drydock };
}

const CREDENTIALS = '/moby.filesync.v1.Auth/Credentials';
const SECRETS = '/moby.buildkit.secrets.v1.Secrets/GetSecret';

describe('build session services', () => {
  test('answers the health check as serving', async () => {
    const { client } = await start();

    const reply = await call(client, '/grpc.health.v1.Health/Check', frame(Buffer.alloc(0)));

    expect(reply.status).toBe('0');
    expect(getNumber(reply.fields, 1)).toBe(1);
  });

  test('answers a login only when there is one for the host', async () => {
    const { client } = await start();

    const known = await call(client, CREDENTIALS, frame(encodeBytesField(1, 'r.test')));
    const unknown = await call(client, CREDENTIALS, frame(encodeBytesField(1, 'evil.test')));

    expect([getString(known.fields, 1), getString(known.fields, 2)]).toEqual(['bob', 'hunter2!']);
    expect(unknown.status).toBe('0');
    expect(unknown.fields).toEqual([]);
  });

  test('gives a secret by id and reports an unknown one as not found', async () => {
    const { client } = await start();

    const found = await call(client, SECRETS, frame(encodeBytesField(1, 'npm')));
    const missing = await call(client, SECRETS, frame(encodeBytesField(1, 'other')));

    expect(getString(found.fields, 1)).toBe('s3cret');
    expect(missing.status).toBe('5');
  });

  test.each([
    '/moby.filesync.v1.FileSync/DiffCopy',
    '/moby.filesync.v1.Auth/FetchToken',
    '/moby.sshforward.v1.SSH/ForwardAgent',
  ])('refuses %s as unimplemented', async (path) => {
    const { client } = await start();

    await expect(call(client, path, frame(Buffer.alloc(0)))).resolves.toMatchObject({
      status: '12',
    });
  });

  test.each([
    ['too short', Buffer.from([0, 0])],
    ['compressed', Buffer.from([1, 0, 0, 0, 0])],
    ['the wrong length', Buffer.from([0, 0, 0, 0, 9])],
  ])('answers internal for a request that is %s', async (_name, body) => {
    const { client } = await start();

    await expect(call(client, CREDENTIALS, body)).resolves.toMatchObject({ status: '13' });
  });

  test('answers internal when a service fails', async () => {
    const { client } = await start();

    const reply = await call(client, CREDENTIALS, frame(encodeBytesField(1, 'boom.test')));

    expect(reply.status).toBe('13');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('lookup broke'));
  });

  test('resets an oversized request', async () => {
    const { client } = await start();

    const reply = await call(client, CREDENTIALS, Buffer.alloc(70 * 1024));

    expect(reply.status).toBeUndefined();
    expect(reply.reset).toBe(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM);
  });

  test('drops the reply when the daemon has given up on the call', async () => {
    const { daemon, drydock } = await connection();
    let release: () => void = () => undefined;
    const asked = vi.fn();
    cleanups.push(
      serveSession(drydock, {
        ...services,
        credentials: () =>
          new Promise((resolve) => {
            asked();
            release = () => resolve(undefined);
          }),
      }),
    );
    const client = daemonClient(daemon);
    const stream = client.request({ ':method': 'POST', ':path': CREDENTIALS });
    stream.on('error', () => undefined);
    stream.end(frame(Buffer.alloc(0)));
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    stream.close(http2.constants.NGHTTP2_CANCEL);
    await once(stream, 'close');
    await new Promise((resolve) => setTimeout(resolve, 20));

    release();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(client.destroyed).toBe(false);
  });

  test('closing ends the connection', async () => {
    const { client, close, drydock } = await start();
    await call(client, '/grpc.health.v1.Health/Check', frame(Buffer.alloc(0)));

    drydock.emit('error', new Error('reset by daemon'));
    close();
    await new Promise((resolve) => client.on('close', resolve));

    expect(drydock.destroyed).toBe(true);
  });

  test('opens a session naming the services it answers', async () => {
    const { drydock } = await connection();
    vi.mocked(openSessionSocket).mockResolvedValue(drydock);
    const docker = {} as Dockerode;

    const session = await openBuildSession(docker, services, 'drydock', 50);
    session.close();

    expect(session.id).toMatch(/^[0-9a-f]{32}$/);
    expect(openSessionSocket).toHaveBeenCalledWith(
      docker,
      expect.objectContaining({
        Upgrade: 'h2c',
        'X-Docker-Expose-Session-Uuid': session.id,
        'X-Docker-Expose-Session-Grpc-Method': [
          '/grpc.health.v1.Health/Check',
          CREDENTIALS,
          SECRETS,
        ],
      }),
      50,
    );
  });
});
