/**
 * Runs image builds and pushes: who may start, what reaches the daemon, how a run
 * ends and what is remembered about it.
 */
import { randomUUID } from 'node:crypto';
import type Dockerode from 'dockerode';
import { recordAuditEvent } from '../api/audit-events.js';
import {
  areContainerActionsEnabled,
  CONTAINER_ACTIONS_DISABLED_MESSAGE,
} from '../api/container-update-dispatch.js';
import { API_ERROR_CODES } from '../api/error-codes.js';
import { readPullStream } from '../docker/pull-stream.js';
import logger from '../log/index.js';
import type { AuditEntry } from '../model/audit.js';
import { getContainer } from '../store/container.js';
import * as store from '../store/image-build.js';
import {
  type BuildRecreateOutcome,
  requestBuildRecreate,
} from '../updates/request-build-recreate.js';
import { getErrorMessage } from '../util/error.js';
import { checkBase, collectBases, type Platform } from './bases.js';
import { withDeadline } from './deadline.js';
import {
  cancelBuild,
  DOCKER_REQUEST_MS,
  dockerEndpoint,
  inspectImage,
  listImageUsers,
  pushImage,
  readDaemonId,
  removeImageName,
  startBuild,
  tagImage,
} from './docker-api.js';
import { parseDockerfile } from './dockerfile.js';
import { BuildError, badRequest, conflict, notFound, unsupported } from './errors.js';
import { type BuildOutput, createBuildOutput } from './events.js';
import {
  describeHost,
  detectBuilder,
  HOST_REASONS,
  type HostCapability,
  type HostWatcher,
  listHostWatchers,
} from './hosts.js';
import { BuildJournal } from './journal.js';
import { type BuildRecreatePlan, validateBuildRecreate } from './recreate.js';
import { canonicalName, parseAuthority } from './reference.js';
import {
  findCredentialOwner,
  getLogin,
  hasCredentials,
  listPushRegistries,
  type RegistryComponent,
  type RegistryLogin,
  resolvePushDestination,
} from './registry-access.js';
import {
  type BuildRequest,
  type GitAuth,
  OWNED_REPOSITORY,
  type PushRequest,
  type RebuildRequest,
  type RecreateRequest,
} from './request.js';
import { type BuildSession, openBuildSession, type SessionServices } from './session.js';
import { onImageBuildShutdown } from './shutdown.js';
import { createTar } from './tar.js';
import { Redactor } from './text.js';
import {
  ACTIVE_STATUSES,
  type BuilderKind,
  type BuildPush,
  type BuildRecord,
  type BuildStatus,
  type BuildStep,
  LIMITS,
} from './types.js';

const log = logger.child({ component: 'image-builds' });

export const CANCEL_CONFIRM_MS = 10_000;
export const CANCEL_HOLD_MS = 30_000;
const SHUTDOWN_WAIT_MS = 5_000;
const DAEMON_ID_MS = 3_000;

export const MESSAGES = {
  disabled: 'Image builds are disabled. Set DD_SERVER_FEATURE_IMAGEBUILDS=true to enable them',
  busy: 'A build or push is already running on this host, or two are running in all',
  cancelUnconfirmed: 'Docker did not confirm the cancel, so it may still be finishing on the host',
  tagMoved: 'The tag changed during the push, check the registry',
  noImage: 'The builder did not report a usable image',
  noDigest: 'The push ended without a digest, check the registry',
  interrupted: 'Drydock stopped before the operation finished',
  noSession: 'Could not open the build session, which secrets and Git logins need',
  anonymous: 'Could not open a build session, so base images are pulled anonymously',
} as const;

export interface BuildManagerState {
  watcher: Record<string, unknown>;
  registry: Record<string, unknown>;
}

export interface BuildSettings {
  enabled: boolean;
  timeoutMinutes: number;
  history: number;
}

interface Allowed {
  allowed: boolean;
  reason: string | null;
}

export interface BuildActions {
  cancel: Allowed;
  push: Allowed;
  tag: Allowed;
  delete: Allowed;
  rebuild: Allowed;
  recreate: Allowed;
}

type StopReason = 'cancel' | 'timeout' | 'shutdown';

type HostKey = string | Dockerode;

interface BuildSlot {
  endpoint: HostKey;
  daemon?: HostKey;
  buildId?: string;
}

interface Operation {
  kind: 'build' | 'push';
  /** The build ID, or the push ID for a push. */
  id: string;
  buildId: string;
  slot: BuildSlot;
  docker: Dockerode;
  journal: BuildJournal;
  abort: AbortController;
  stop?: StopReason;
  /** Settles once the daemon has answered the stop, or has not. */
  stopping?: Promise<void>;
  unconfirmed?: boolean;
  /** Past the point where the result can be abandoned. */
  committing?: boolean;
  done?: Promise<void>;
}

const allow: Allowed = { allowed: true, reason: null };
const refuse = (reason: string): Allowed => ({ allowed: false, reason });

function recreateReason(imageReason: string | null, tagged: boolean): string | null {
  if (!areContainerActionsEnabled()) {
    return CONTAINER_ACTIONS_DISABLED_MESSAGE;
  }
  return imageReason ?? (tagged ? null : 'The tag no longer points to the built image');
}

function splitTag(reference: string): [repository: string, tag: string] {
  const at = reference.lastIndexOf(':');
  return [reference.slice(0, at), reference.slice(at + 1)];
}

function gitContext(source: Extract<BuildRequest['source'], { type: 'git' }>): string {
  const { url, ref, subdirectory } = source;
  if (ref === null && subdirectory === null) {
    return url;
  }
  return `${url}#${ref ?? ''}${subdirectory === null ? '' : `:${subdirectory}`}`;
}

function gitHeader(auth: GitAuth): string {
  return `basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
}

function buildQuery(
  id: string,
  builder: BuilderKind,
  request: BuildRequest,
  session: BuildSession | undefined,
): Record<string, unknown> {
  const { source, buildArgs, target, noCache, pull } = request;
  const query: Record<string, unknown> = {
    t: `${OWNED_REPOSITORY}:${id}`,
    version: builder === 'buildkit' ? '2' : '1',
    buildid: id,
    rm: '1',
    forcerm: '1',
  };
  if (source.type === 'git') {
    query.remote = gitContext(source);
    if (source.dockerfilePath !== null) {
      query.dockerfile = source.dockerfilePath;
    }
  }
  if (Object.keys(buildArgs).length > 0) {
    query.buildargs = buildArgs;
  }
  if (target !== null) {
    query.target = target;
  }
  if (noCache) {
    query.nocache = '1';
  }
  if (pull) {
    query.pull = '1';
  }
  if (session) {
    query.session = session.id;
  }
  return query;
}

function readable(error: unknown): string {
  return getErrorMessage(error).replace('image pull', 'output stream').trim();
}

export class BuildManager {
  private readonly operations = new Map<string, Operation>();

  private readonly slots = new Set<BuildSlot>();

  private readonly holds = new Map<HostKey, number>();

  private readonly daemonIds = new Map<HostKey, HostKey>();

  private readonly ownedCleanup = new Map<string, { hostId: string; after: number }>();

  private checks: Promise<void> = Promise.resolve();

  private closing = false;

  readonly dispose: () => void;

  constructor(
    private readonly getState: () => BuildManagerState,
    private readonly getSettings: () => BuildSettings,
  ) {
    this.dispose = onImageBuildShutdown(() => this.shutdown());
  }

  /** Startup: nothing that was running survived. */
  recover(): void {
    try {
      const { builds, pushes } = store.recoverInterrupted(new Date().toISOString());
      for (const build of store.listAllBuilds()) {
        if (build.status === 'interrupted') {
          this.ownedCleanup.set(build.id, { hostId: build.hostId, after: 0 });
        }
      }
      if (builds + pushes > 0) {
        log.warn(`Marked ${builds} build(s) and ${pushes} push(es) as interrupted`);
      }
    } catch (error: unknown) {
      log.warn(`Unable to mark unfinished builds (${getErrorMessage(error)})`);
    }
  }

  private requireEnabled(): void {
    if (!this.getSettings().enabled) {
      throw new BuildError(403, API_ERROR_CODES.FORBIDDEN, MESSAGES.disabled);
    }
  }

  private requireOpen(): void {
    if (this.closing) {
      throw new BuildError(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, 'Drydock is shutting down');
    }
  }

  private registries(): RegistryComponent[] {
    return Object.values(this.getState().registry) as RegistryComponent[];
  }

  private findHost(hostId: string): HostWatcher | undefined {
    return listHostWatchers(this.getState().watcher).find((host) => host.id === hostId)?.watcher;
  }

  private getHost(hostId: string): HostWatcher & { dockerApi: Dockerode } {
    const watcher = this.findHost(hostId);
    if (!watcher) {
      throw notFound('Host');
    }
    if (watcher.agent || !watcher.dockerApi) {
      throw unsupported(HOST_REASONS.agent);
    }
    return watcher as HostWatcher & { dockerApi: Dockerode };
  }

  private async connect(watcher: HostWatcher): Promise<BuilderKind> {
    try {
      return await detectBuilder(watcher);
    } catch (error: unknown) {
      log.debug(`Unable to reach the builder (${getErrorMessage(error)})`);
      throw new BuildError(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, HOST_REASONS.unreachable);
    }
  }

  private assertSlotAvailable(endpoint: HostKey, daemon?: HostKey, own?: BuildSlot): void {
    const now = Date.now();
    for (const [key, until] of this.holds) {
      if (until <= now) this.holds.delete(key);
    }
    const held = this.holds.has(endpoint) || (daemon !== undefined && this.holds.has(daemon));
    const onHost = [...this.slots].some(
      (slot) =>
        slot !== own &&
        (slot.endpoint === endpoint || (daemon !== undefined && slot.daemon === daemon)),
    );
    if (held || onHost || (!own && this.slots.size >= LIMITS.activeTotal)) {
      throw new BuildError(409, API_ERROR_CODES.IMAGE_BUILD_BUSY, MESSAGES.busy);
    }
  }

  /** Claim a slot before preflight and keep it until the Docker mutation has settled. */
  private reserve(docker: Dockerode, buildId?: string): BuildSlot {
    this.requireOpen();
    const endpoint = dockerEndpoint(docker) ?? docker;
    const daemon = this.daemonIds.get(endpoint);
    this.assertSlotAvailable(endpoint, daemon);
    const slot = { endpoint, daemon, buildId };
    this.slots.add(slot);
    return slot;
  }

  private async identifyHost(docker: Dockerode, slot: BuildSlot): Promise<void> {
    // /info may not be exposed by a socket proxy. Endpoint locking still covers aliases
    // that use identical connection settings.
    const id = await withDeadline(DAEMON_ID_MS, (signal) => readDaemonId(docker, signal)).catch(
      () => undefined,
    );
    if (id) {
      const daemon = JSON.stringify(['daemon', id]);
      this.daemonIds.set(slot.endpoint, daemon);
      this.assertSlotAvailable(slot.endpoint, daemon, slot);
      slot.daemon = daemon;
    }
  }

  private holdSlot({ endpoint, daemon }: BuildSlot): void {
    const until = Date.now() + CANCEL_HOLD_MS;
    this.holds.set(endpoint, until);
    if (daemon !== undefined) this.holds.set(daemon, until);
  }

  private async cleanupOwnedImage(docker: Dockerode, id: string): Promise<void> {
    try {
      await removeImageName(docker, `${OWNED_REPOSITORY}:${id}`);
    } catch (error: unknown) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
    }
  }

  private deferCleanup(build: Pick<BuildRecord, 'id' | 'hostId'>): void {
    this.ownedCleanup.set(build.id, { hostId: build.hostId, after: Date.now() + CANCEL_HOLD_MS });
  }

  private async tagExists(docker: Dockerode, reference: string, imageId: string) {
    return new BuildError(
      409,
      API_ERROR_CODES.IMAGE_TAG_EXISTS,
      `The tag ${reference} already names another image`,
      {
        reference,
        imageId,
        containers: await withDeadline(DOCKER_REQUEST_MS, (signal) =>
          listImageUsers(docker, reference, signal),
        ),
      },
    );
  }

  private async assertTagFree(
    docker: Dockerode,
    reference: string,
    allowed: (string | null)[],
  ): Promise<void> {
    const current = await inspectImage(docker, reference);
    if (current && !allowed.includes(current.Id)) {
      throw await this.tagExists(docker, reference, current.Id);
    }
  }

  private audit(
    action: AuditEntry['action'],
    build: BuildRecord,
    status: AuditEntry['status'],
    details: string,
  ): void {
    recordAuditEvent({
      action,
      status,
      containerName: build.tag,
      containerImage: build.tag,
      details: `host=${build.hostName} ${details}`,
    });
  }

  async capabilities() {
    if (!this.getSettings().enabled) {
      return { enabled: false, reason: MESSAGES.disabled, hosts: [], registries: [] };
    }
    const registries = listPushRegistries(this.registries());
    const hosts: HostCapability[] = await Promise.all(
      listHostWatchers(this.getState().watcher).map(({ id, watcher }) =>
        describeHost(id, watcher, registries.length > 0),
      ),
    );
    return { enabled: true, reason: null, hosts, registries };
  }

  async start(
    request: BuildRequest,
    actor: string,
    parentId: string | null = null,
  ): Promise<BuildRecord> {
    this.requireEnabled();
    const watcher = this.getHost(request.hostId);
    const slot = this.reserve(watcher.dockerApi, parentId ?? undefined);
    try {
      const builder = await this.connect(watcher);
      await this.identifyHost(watcher.dockerApi, slot);
      if (builder === 'classic' && request.source.type === 'git') {
        throw unsupported(HOST_REASONS.git);
      }
      if (builder === 'classic' && request.secrets.length > 0) {
        throw unsupported(HOST_REASONS.secrets);
      }
      await this.assertTagFree(watcher.dockerApi, request.tag, [request.replaceImageId]);
      this.requireOpen();
      const record = this.createRecord(request, watcher, builder, actor, parentId);
      store.insertBuild(record);
      slot.buildId = record.id;
      const operation = this.open(
        { kind: 'build', id: record.id },
        record,
        slot,
        watcher.dockerApi,
        [
          ...Object.values(request.buildArgs),
          ...request.secrets.map((secret) => secret.value),
          ...(request.gitAuth
            ? [request.gitAuth.password, gitHeader(request.gitAuth).slice('basic '.length)]
            : []),
        ],
      );
      this.launch(operation, () => this.runBuild(operation, record, request, watcher));
      return record;
    } catch (error: unknown) {
      this.slots.delete(slot);
      throw error;
    }
  }

  private createRecord(
    request: BuildRequest,
    watcher: HostWatcher,
    builder: BuilderKind,
    actor: string,
    parentId: string | null,
  ): BuildRecord {
    const { source } = request;
    const inline = source.type === 'dockerfile' ? source : undefined;
    const git = source.type === 'git' ? source : undefined;
    return {
      id: randomUUID(),
      hostId: request.hostId,
      hostName: watcher.name,
      builder,
      sourceType: source.type,
      dockerfile: inline?.dockerfile ?? null,
      files: inline?.files ?? [],
      gitUrl: git?.url ?? null,
      gitRef: git?.ref ?? null,
      gitSubdirectory: git?.subdirectory ?? null,
      dockerfilePath: git?.dockerfilePath ?? null,
      gitCommit: null,
      tag: request.tag,
      target: request.target,
      noCache: request.noCache,
      pull: request.pull,
      argNames: Object.keys(request.buildArgs),
      argValues: request.rememberArgs ? request.buildArgs : null,
      rememberArgs: request.rememberArgs,
      secretNames: request.secrets.map((secret) => secret.id),
      gitAuth: request.gitAuth !== null,
      parentId,
      replaceImageId: request.replaceImageId,
      status: 'queued',
      error: null,
      errorLines: null,
      imageId: null,
      imageSize: null,
      tagState: null,
      tagCurrentImageId: null,
      steps: [],
      bases: [],
      actor,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      lastSeq: 0,
      trimmedSeq: 0,
      logBytes: 0,
      logLines: 0,
      logTruncated: false,
    };
  }

  private open(
    { kind, id }: Pick<Operation, 'kind' | 'id'>,
    build: BuildRecord,
    slot: BuildSlot,
    docker: Dockerode,
    secretValues: string[],
  ): Operation {
    const operation: Operation = {
      kind,
      id,
      buildId: build.id,
      slot,
      docker,
      journal: new BuildJournal(build, new Redactor(secretValues)),
      abort: new AbortController(),
    };
    this.operations.set(build.id, operation);
    return operation;
  }

  private launch(operation: Operation, run: () => Promise<void>): void {
    const timer = setTimeout(
      () => void this.stop(operation, 'timeout'),
      this.getSettings().timeoutMinutes * 60_000,
    );
    operation.done = run()
      .catch((error: unknown) => {
        const reason = operation.journal.clean(getErrorMessage(error));
        log.error(`Image ${operation.kind} ${operation.id} failed (${reason})`);
      })
      .finally(() => {
        clearTimeout(timer);
        operation.journal.close();
        this.operations.delete(operation.buildId);
        this.slots.delete(operation.slot);
      });
  }

  private throwIfStopped(operation: Operation): void {
    if (operation.stop) {
      throw new Error('stopped');
    }
  }

  private outcomeOf(operation: Operation, error: unknown) {
    if (operation.stop === 'cancel') {
      return {
        status: 'cancelled' as const,
        error: operation.unconfirmed ? MESSAGES.cancelUnconfirmed : null,
      };
    }
    if (operation.stop === 'timeout') {
      const minutes = this.getSettings().timeoutMinutes;
      return { status: 'failed' as const, error: `Stopped after the ${minutes} minute limit` };
    }
    if (operation.stop === 'shutdown') {
      return { status: 'interrupted' as const, error: MESSAGES.interrupted };
    }
    return { status: 'failed' as const, error: operation.journal.clean(readable(error)) };
  }

  private loginOffer(journal: BuildJournal, redactor: (value: string) => void) {
    const noted = new Set<string>();
    const note = (line: string) => {
      if (!noted.has(line)) {
        noted.add(line);
        journal.system(line);
      }
    };
    return async (requested: string): Promise<RegistryLogin | undefined> => {
      const authority = parseAuthority(requested);
      if (authority === undefined) {
        note('Refused a login request for a malformed registry host');
        return undefined;
      }
      const owner = findCredentialOwner(this.registries(), authority);
      if ('refused' in owner) {
        if (owner.refused !== 'none') {
          const why =
            owner.refused === 'ambiguous'
              ? 'more than one configured registry uses that host'
              : 'the configured registry is limited to a path';
          note(`No login offered to ${authority}: ${why}`);
        }
        return undefined;
      }
      const login = await getLogin(owner.component, authority);
      if (login) {
        redactor(login.password);
        note(`Using the ${owner.component.getId()} login for ${authority}`);
      }
      return login;
    };
  }

  private async openSession(
    operation: Operation,
    secrets: Map<string, Buffer>,
    redactor: (value: string) => void,
  ): Promise<BuildSession | undefined> {
    const services: SessionServices = {
      credentials: this.loginOffer(operation.journal, redactor),
      secret: (id) => secrets.get(id),
    };
    try {
      return await openBuildSession(operation.docker, services, 'drydock');
    } catch (error: unknown) {
      log.debug(`Unable to open a build session (${getErrorMessage(error)})`);
      if (secrets.size > 0) {
        throw new Error(MESSAGES.noSession);
      }
      operation.journal.system(MESSAGES.anonymous);
      return undefined;
    }
  }

  private async cleanupFailedBuild(
    operation: Operation,
    record: BuildRecord,
    output: BuildOutput | undefined,
  ) {
    const { docker } = operation;
    // Docker can commit the owned name before sending the final image ID.
    let retry = operation.unconfirmed || !output?.imageId;
    try {
      await this.cleanupOwnedImage(docker, record.id);
    } catch (error: unknown) {
      retry = true;
      log.warn(`Unable to remove the build name of ${record.id} (${getErrorMessage(error)})`);
    }
    if (retry) this.deferCleanup(record);
  }

  private async runBuild(
    operation: Operation,
    record: BuildRecord,
    request: BuildRequest,
    watcher: HostWatcher,
  ): Promise<void> {
    const { journal, docker } = operation;
    const { builder } = record;
    const secrets = buildSecrets(request);
    let session: BuildSession | undefined;
    let output: BuildOutput | undefined;
    let requestedDockerBuild = false;
    try {
      store.transitionBuild(record.id, ['queued'], { status: 'running' });
      journal.status({ kind: 'build', id: record.id, status: 'running' });
      journal.system(
        `Building ${record.tag} on ${watcher.name} with ${builder === 'buildkit' ? 'BuildKit' : 'the classic builder'}`,
      );
      const instructions = parseDockerfile(record.dockerfile ?? '');
      output = createBuildOutput(builder, journal, instructions);
      if (builder === 'buildkit') {
        session = await this.openSession(operation, secrets, (value) =>
          journal.addRedaction(value),
        );
      }
      const context =
        request.source.type === 'dockerfile'
          ? createTar([
              { path: 'Dockerfile', content: request.source.dockerfile },
              ...request.source.files,
            ])
          : Buffer.alloc(0);
      this.throwIfStopped(operation);
      requestedDockerBuild = true;
      const stream = await startBuild(
        docker,
        buildQuery(record.id, builder, request, session),
        context,
        operation.abort.signal,
      );
      const reader = output;
      await readPullStream(stream, (event) => reader.handle(event));
      this.throwIfStopped(operation);
      output.finish(false);
      const image = output.imageId
        ? await inspectImage(docker, output.imageId, operation.abort.signal)
        : undefined;
      if (!image || image.Id !== output.imageId) {
        throw new Error(MESSAGES.noImage);
      }
      const bases = await collectBases(
        docker,
        builder,
        output.bases,
        { instructions, buildArgs: request.buildArgs },
        operation.abort.signal,
      );
      this.throwIfStopped(operation);
      operation.committing = true;
      const promoted = await this.promote(
        operation.docker,
        record,
        image.Id,
        record.replaceImageId,
      );
      if (promoted.tagState === 'conflict') {
        journal.system(
          `${record.tag} now names another image, so the new image was not tagged. Replace the tag to finish`,
        );
      }
      this.finishBuild(operation, 'succeeded', {
        imageId: image.Id,
        imageSize: image.Size ?? null,
        bases,
        gitCommit: output.gitCommit,
        ...promoted,
      });
    } catch (error: unknown) {
      await operation.stopping;
      output?.finish(true);
      if (requestedDockerBuild) {
        await this.cleanupFailedBuild(operation, record, output);
      }
      const outcome = this.outcomeOf(operation, error);
      if (outcome.error !== null) {
        journal.system(outcome.error);
      }
      this.finishBuild(operation, outcome.status, {
        error: outcome.error,
        errorLines: output?.errorLines ?? null,
        gitCommit: output?.gitCommit ?? null,
      });
    } finally {
      secrets.clear();
      session?.close();
    }
  }

  /** Give the built image its real name, unless that name has moved since the request. */
  private async promote(
    docker: Dockerode,
    build: BuildRecord,
    imageId: string,
    replaceImageId: string | null,
  ): Promise<Pick<BuildRecord, 'tagState' | 'tagCurrentImageId'>> {
    const current = (await inspectImage(docker, build.tag))?.Id;
    if (current && current !== imageId && current !== replaceImageId) {
      return { tagState: 'conflict', tagCurrentImageId: current };
    }
    await tagImage(docker, imageId, ...splitTag(build.tag));
    try {
      await this.cleanupOwnedImage(docker, build.id);
    } catch (error: unknown) {
      this.deferCleanup(build);
      log.warn(`Unable to remove the build name of ${build.id} (${getErrorMessage(error)})`);
    }
    return { tagState: 'tagged', tagCurrentImageId: null };
  }

  private finishBuild(
    operation: Operation,
    status: BuildStatus,
    patch: Partial<BuildRecord>,
  ): void {
    // Only an unfinished build can be finished, so one outcome wins.
    const build = store.transitionBuild(operation.buildId, ACTIVE_STATUSES, {
      ...patch,
      status,
      finishedAt: new Date().toISOString(),
    });
    if (!build) {
      return;
    }
    operation.journal.status({
      kind: 'build',
      id: build.id,
      status,
      error: build.error,
      imageId: build.imageId,
      tagState: build.tagState,
    });
    operation.journal.close();
    const results = { succeeded: 'success', cancelled: 'info' } as const;
    this.audit(
      'image-build',
      build,
      results[status as keyof typeof results] ?? 'error',
      `result=${status}`,
    );
    store.enforceLogBudget();
    store.pruneHistory(
      this.getSettings().history,
      new Set([...this.slots].flatMap(({ buildId }) => (buildId === undefined ? [] : [buildId]))),
    );
  }

  /** Stop a running operation: ask the daemon, then drop the request. */
  private stop(operation: Operation, reason: StopReason): Promise<void> {
    if (!operation.stop && !operation.committing) {
      operation.stop = reason;
      operation.stopping = this.interrupt(operation).catch((error: unknown) => {
        log.warn(`Unable to stop ${operation.kind} ${operation.id} (${getErrorMessage(error)})`);
        operation.abort.abort();
      });
    }
    return operation.stopping ?? Promise.resolve();
  }

  private async interrupt(operation: Operation): Promise<void> {
    const { kind, id, journal, docker, slot } = operation;
    const from: BuildStatus[] = ['queued', 'running'];
    if (kind === 'build') {
      store.transitionBuild(id, from, { status: 'cancelling' });
    } else {
      store.transitionPush(id, from, { status: 'cancelling' });
    }
    journal.status({ kind, id, status: 'cancelling' });
    if (kind === 'build') {
      try {
        await withDeadline(CANCEL_CONFIRM_MS, (signal) => cancelBuild(docker, id, signal));
      } catch (error: unknown) {
        log.warn(`Docker did not confirm the cancel of build ${id} (${getErrorMessage(error)})`);
        operation.unconfirmed = true;
        this.holdSlot(slot);
        journal.system(MESSAGES.cancelUnconfirmed);
      }
    }
    operation.abort.abort();
  }

  private getBuild(id: string): BuildRecord {
    const build = store.getBuild(id);
    if (!build) {
      throw notFound('Build');
    }
    return build;
  }

  async validateRecreate(
    id: string,
    containerIds: readonly string[],
    expectedDockerApi?: object,
  ): Promise<BuildRecreatePlan> {
    this.requireEnabled();
    this.requireOpen();
    const build = this.getBuild(id);
    const host = this.getHost(build.hostId);
    if (expectedDockerApi !== undefined && host.dockerApi !== expectedDockerApi) {
      throw conflict('The build host has changed');
    }
    return validateBuildRecreate(build, host, containerIds, getContainer);
  }

  /** Recreate the selected containers from the image this build produced. */
  async recreate(
    id: string,
    { imageId, containers }: RecreateRequest,
    actor: string,
  ): Promise<BuildRecreateOutcome[]> {
    this.requireEnabled();
    if (this.getBuild(id).imageId !== imageId) {
      throw conflict('The build result is not the image that was confirmed');
    }
    if ([...this.slots].some((slot) => slot.buildId === id)) {
      throw conflict('Something is running for this build');
    }
    // The whole selection is checked before any container is restarted.
    const plan = await this.validateRecreate(id, containers);
    return requestBuildRecreate({
      plan,
      validate: (buildId, ids, dockerApi) => this.validateRecreate(buildId, ids, dockerApi),
      actor,
    });
  }

  cancel(id: string): void {
    this.requireEnabled();
    const build = this.getBuild(id);
    const operation = this.operations.get(id);
    if (!operation) {
      throw conflict('Nothing is running for this build');
    }
    if (operation.committing) {
      throw conflict('The image is built and can no longer be cancelled');
    }
    if (!operation.stop) {
      this.audit('image-build-cancel', build, 'info', `operation=${operation.kind}`);
      void this.stop(operation, 'cancel');
    }
  }

  async rebuild(id: string, request: RebuildRequest, actor: string): Promise<BuildRecord> {
    this.requireEnabled();
    const parent = this.getBuild(id);
    if (ACTIVE_STATUSES.includes(parent.status)) {
      throw conflict('The build is still running');
    }
    const unknown = Object.keys(request.argValues).find((name) => !parent.argNames.includes(name));
    if (unknown !== undefined) {
      throw badRequest(`The build has no argument called ${unknown}`);
    }
    const buildArgs = { ...parent.argValues, ...request.argValues };
    const missing = parent.argNames.filter((name) => !Object.hasOwn(buildArgs, name));
    if (missing.length > 0) {
      throw new BuildError(
        422,
        API_ERROR_CODES.IMAGE_BUILD_ARGS_REQUIRED,
        'This build did not remember its argument values',
        { names: missing },
      );
    }
    const given = new Set(request.secrets.map((secret) => secret.id));
    const missingSecrets = parent.secretNames.filter((name) => !given.has(name));
    if (missingSecrets.length > 0) {
      throw new BuildError(
        422,
        API_ERROR_CODES.IMAGE_BUILD_SECRETS_REQUIRED,
        'Secrets are never stored, so they are needed again',
        { names: missingSecrets },
      );
    }
    if (parent.gitAuth && !request.gitAuth) {
      throw new BuildError(
        422,
        API_ERROR_CODES.IMAGE_BUILD_GIT_AUTH_REQUIRED,
        'The Git login is never stored, so it is needed again',
      );
    }
    if (request.gitAuth && parent.sourceType !== 'git') {
      throw badRequest('gitAuth only applies to a Git source');
    }
    const source: BuildRequest['source'] =
      parent.sourceType === 'dockerfile'
        ? { type: 'dockerfile', dockerfile: parent.dockerfile as string, files: parent.files }
        : {
            type: 'git',
            url: parent.gitUrl as string,
            ref: parent.gitRef,
            subdirectory: parent.gitSubdirectory,
            dockerfilePath: parent.dockerfilePath,
          };
    return this.start(
      {
        hostId: parent.hostId,
        source,
        tag: parent.tag,
        buildArgs,
        target: parent.target,
        noCache: parent.noCache,
        pull: request.pull,
        replaceImageId: request.replaceImageId,
        rememberArgs: parent.rememberArgs,
        secrets: request.secrets,
        gitAuth: request.gitAuth,
      },
      actor,
      parent.id,
    );
  }

  /** Finish a build whose tag had moved, now that the client has seen where it points. */
  async tag(id: string, replaceImageId: string | null): Promise<void> {
    this.requireEnabled();
    const build = this.getBuild(id);
    if (build.tagState !== 'conflict' || build.imageId === null) {
      throw conflict('The build has no tag waiting to be replaced');
    }
    const { imageId } = build;
    const watcher = this.getHost(build.hostId);
    const docker = watcher.dockerApi;
    const slot = this.reserve(docker, build.id);
    try {
      await this.connect(watcher);
      await this.identifyHost(docker, slot);
      if (!(await inspectImage(docker, imageId))) {
        throw this.imageMissing();
      }
      this.requireOpen();
      const promoted = await this.promote(docker, build, imageId, replaceImageId);
      if (promoted.tagState === 'conflict') {
        store.updateBuild(id, promoted);
        throw await this.tagExists(docker, build.tag, promoted.tagCurrentImageId as string);
      }
      store.updateBuild(id, promoted);
      this.audit('image-build', build, 'success', 'result=tagged');
    } finally {
      this.slots.delete(slot);
    }
  }

  private imageMissing(): BuildError {
    return new BuildError(
      409,
      API_ERROR_CODES.IMAGE_BUILD_IMAGE_MISSING,
      'The built image is no longer on the host',
    );
  }

  async push(id: string, request: PushRequest, actor: string): Promise<BuildPush> {
    this.requireEnabled();
    const build = this.getBuild(id);
    const { imageId } = build;
    if (build.status !== 'succeeded' || imageId === null) {
      throw conflict('Only a successful build can be pushed');
    }
    if (store.listPushes(id).length >= LIMITS.pushes) {
      throw conflict(`A build can be pushed ${LIMITS.pushes} times`);
    }
    const component = this.registries().find(
      (candidate) =>
        candidate.getId() === request.registryId && !candidate.agent && hasCredentials(candidate),
    );
    if (!component) {
      throw notFound('Registry');
    }
    const destination = resolvePushDestination(component, request.repository, request.tag);
    if ('error' in destination) {
      throw badRequest(destination.error);
    }
    const watcher = this.getHost(build.hostId);
    const docker = watcher.dockerApi;
    const slot = this.reserve(docker, build.id);
    try {
      await this.connect(watcher);
      await this.identifyHost(docker, slot);
      if (!(await inspectImage(docker, imageId))) {
        throw this.imageMissing();
      }
      const name = `${destination.repository}:${destination.tag}`;
      await this.assertTagFree(docker, name, [imageId, request.replaceImageId]);
      const login = await withDeadline(DOCKER_REQUEST_MS, () =>
        getLogin(component, destination.host),
      );
      if (!login) {
        throw unsupported('The registry has no login for that host');
      }
      this.requireOpen();
      const push: BuildPush = {
        id: randomUUID(),
        buildId: id,
        registryId: request.registryId,
        destination: name,
        status: 'running',
        digest: null,
        error: null,
        actor,
        startedAt: new Date().toISOString(),
        finishedAt: null,
      };
      store.insertPush(push);
      const operation = this.open({ kind: 'push', id: push.id }, build, slot, docker, [
        ...Object.values(build.argValues ?? {}),
        login.password,
      ]);
      this.launch(operation, () =>
        this.runPush(operation, build, push, {
          ...destination,
          imageId,
          replaceImageId: request.replaceImageId,
          login: { ...login, serveraddress: destination.host },
        }),
      );
      return push;
    } catch (error: unknown) {
      this.slots.delete(slot);
      throw error;
    }
  }

  private async runPush(
    operation: Operation,
    build: BuildRecord,
    push: BuildPush,
    target: {
      repository: string;
      tag: string;
      imageId: string;
      replaceImageId: string | null;
      login: RegistryLogin & { serveraddress: string };
    },
  ): Promise<void> {
    const { journal, docker } = operation;
    const step: BuildStep = {
      id: `push-${push.id}`,
      name: `Push ${push.destination}`,
      state: 'running',
      startedAt: push.startedAt,
      finishedAt: null,
      error: null,
      lines: null,
      warnings: [],
    };
    journal.setStep(step);
    journal.status({ kind: 'push', id: push.id, status: 'running' });
    const { signal } = operation.abort;
    const holdsImage = async () =>
      (await inspectImage(docker, push.destination, signal))?.Id === target.imageId;
    let outcome: Pick<BuildPush, 'status' | 'digest' | 'error'>;
    try {
      const current = (await inspectImage(docker, push.destination, signal))?.Id;
      if (current && current !== target.imageId && current !== target.replaceImageId) {
        throw new Error(`${push.destination} changed before the push`);
      }
      this.throwIfStopped(operation);
      await tagImage(docker, target.imageId, target.repository, target.tag);
      if (!(await holdsImage())) {
        throw new Error(MESSAGES.tagMoved);
      }
      this.throwIfStopped(operation);
      const stream = await pushImage(
        docker,
        target.repository,
        target.tag,
        target.login,
        operation.abort.signal,
      );
      let pushed: string | undefined;
      await readPullStream(stream, (event) => {
        const { status, id, aux, progressDetail } = event as Record<string, any>;
        pushed = aux?.Digest ?? pushed;
        if (typeof status === 'string' && !Object.keys(progressDetail ?? {}).length) {
          journal.system(id ? `${id}: ${status}` : status, step.id);
        }
      });
      this.throwIfStopped(operation);
      if (!(await holdsImage())) {
        throw new Error(MESSAGES.tagMoved);
      }
      if (!pushed) {
        throw new Error(MESSAGES.noDigest);
      }
      outcome = { status: 'succeeded', digest: pushed, error: null };
    } catch (error: unknown) {
      await operation.stopping;
      const failed = this.outcomeOf(operation, error);
      outcome = {
        status: failed.status,
        digest: null,
        error: operation.stop
          ? `${failed.error ?? 'Cancelled'}. The registry may or may not have the image`
          : failed.error,
      };
      journal.system(outcome.error as string, step.id);
    }
    const finishedAt = new Date().toISOString();
    store.transitionPush(push.id, ACTIVE_STATUSES, { ...outcome, finishedAt });
    journal.setStep({
      ...step,
      state: outcome.status === 'succeeded' ? 'done' : 'failed',
      finishedAt,
      error: outcome.error,
    });
    journal.status({ kind: 'push', id: push.id, ...outcome });
    journal.close();
    this.audit(
      'image-push',
      build,
      outcome.status === 'succeeded' ? 'success' : 'error',
      `destination=${push.destination} result=${outcome.status}`,
    );
    store.enforceLogBudget();
  }

  remove(id: string): void {
    this.requireEnabled();
    this.getBuild(id);
    if ([...this.slots].some((slot) => slot.buildId === id) || !store.deleteBuild(id)) {
      throw conflict('The build is running');
    }
  }

  /** The live journal while a build or push of this build runs. */
  journal(buildId: string): BuildJournal | undefined {
    return this.operations.get(buildId)?.journal;
  }

  private pushReason(pushes: readonly BuildPush[]) {
    if (listPushRegistries(this.registries()).length === 0) {
      return HOST_REASONS.push;
    }
    return pushes.length >= LIMITS.pushes ? 'This build has been pushed too often' : null;
  }

  private async actions(build: BuildRecord, pushes: readonly BuildPush[]): Promise<BuildActions> {
    const { enabled } = this.getSettings();
    const operation = this.operations.get(build.id);
    const watcher = this.findHost(build.hostId);
    const host = watcher && (await describeHost(build.hostId, watcher, true));
    const hostReason = host?.supported ? null : (host?.reason ?? 'The host is not configured');
    const succeeded = build.status === 'succeeded' && build.imageId !== null;
    const present =
      succeeded && host?.supported
        ? (await inspectImage(watcher?.dockerApi as Dockerode, build.imageId as string).catch(
            () => undefined,
          )) !== undefined
        : false;
    const running = [...this.slots].some((slot) => slot.buildId === build.id)
      ? 'Something is running for this build'
      : null;
    const imageReason = () => {
      if (!succeeded) {
        return 'The build did not produce an image';
      }
      return hostReason ?? (present ? running : 'The built image is no longer on the host');
    };
    // The tag can have been superseded or be waiting on a conflict, and every recreation
    // would then be refused.
    const tagged =
      present &&
      (await inspectImage(watcher?.dockerApi as Dockerode, build.tag).catch(() => undefined))
        ?.Id === build.imageId;
    const decide = (reason: string | null): Allowed => {
      if (!enabled) {
        return refuse(MESSAGES.disabled);
      }
      return reason === null ? allow : refuse(reason);
    };
    return {
      cancel: decide(
        operation && !operation.committing && !operation.stop ? null : 'Nothing is running',
      ),
      push: decide(imageReason() ?? this.pushReason(pushes)),
      tag: decide(
        build.tagState === 'conflict' ? imageReason() : 'The tag is not waiting to be replaced',
      ),
      delete: decide(running),
      rebuild: decide(rebuildReason(build, host, hostReason)),
      recreate: decide(recreateReason(imageReason(), tagged)),
    };
  }

  /** Everything about one build, as the API sends it. */
  async view(id: string) {
    const build = this.getBuild(id);
    const pushes = store.listPushes(id);
    const actions = await this.actions(build, pushes);
    // Read the live side after the awaits, so the cursor matches the steps.
    const latest = this.getBuild(id);
    const journal = this.journal(id);
    const { argValues: _argValues, lastSeq, trimmedSeq, logBytes, logLines, ...visible } = latest;
    return {
      ...visible,
      steps: journal?.getSteps() ?? latest.steps,
      pushes: store.listPushes(id),
      actions,
      cursor: journal?.cursor ?? lastSeq,
      oldestSeq: Math.max(trimmedSeq, journal?.trimmedSeq ?? 0) + 1,
    };
  }

  list(limit: number, offset: number) {
    const { builds, total } = store.listBuilds(limit, offset);
    return {
      data: builds.map((build) => ({
        id: build.id,
        hostId: build.hostId,
        hostName: build.hostName,
        sourceType: build.sourceType,
        gitUrl: build.gitUrl,
        tag: build.tag,
        status: build.status,
        tagState: build.tagState,
        imageId: build.imageId,
        parentId: build.parentId,
        actor: build.actor,
        startedAt: build.startedAt,
        finishedAt: build.finishedAt,
        baseChanged: build.bases.some((base) => base.changed === true),
        lastPush: store.listPushes(build.id).at(-1) ?? null,
      })),
      total,
      hasMore: offset + builds.length < total,
    };
  }

  log(id: string) {
    const build = this.getBuild(id);
    const journal = this.journal(id);
    return {
      data: [...store.listLogLines(id), ...(journal?.pendingLogLines() ?? [])],
      truncated: build.logTruncated || (journal?.trimmedSeq ?? 0) > 0,
    };
  }

  /** The kept log as a plain text file, with a heading wherever the step changes. */
  logText(id: string): string {
    const build = this.getBuild(id);
    const steps = this.journal(id)?.getSteps() ?? build.steps;
    const names = new Map(steps.map((step) => [step.id, step.name]));
    let current: string | null = null;
    let text = '';
    for (const line of this.log(id).data) {
      if (line.step !== current) {
        current = line.step;
        if (current !== null) {
          text += `==> ${names.get(current) ?? current}\n`;
        }
      }
      text += `${line.text}\n`;
    }
    return text;
  }

  /** After a host's watcher scan, see whether any build's base images have moved. */
  checkBases(watcher: unknown): Promise<void> {
    const host = listHostWatchers(this.getState().watcher).find(
      (candidate) => candidate.watcher === watcher,
    );
    if (host && this.getSettings().enabled) {
      this.checks = this.checks
        .then(() => this.runBaseCheck(host.id, host.watcher))
        .catch((error: unknown) => {
          log.warn(`Unable to check build base images on ${host.id} (${getErrorMessage(error)})`);
        });
    }
    return this.checks;
  }

  private async runBaseCheck(hostId: string, watcher: HostWatcher): Promise<void> {
    if (watcher.agent || !watcher.dockerApi) return;
    const { dockerApi } = watcher;
    await withDeadline(DOCKER_REQUEST_MS, async () => watcher.ensureRemoteAuthHeaders?.());
    for (const [id, cleanup] of this.ownedCleanup) {
      if (cleanup.hostId !== hostId || cleanup.after > Date.now()) continue;
      try {
        await this.cleanupOwnedImage(dockerApi, id);
        this.ownedCleanup.delete(id);
      } catch (error: unknown) {
        log.warn(`Unable to remove the build name of ${id} (${getErrorMessage(error)})`);
      }
    }

    const latest = new Map<string | undefined, BuildRecord>();
    for (const build of store.listAllBuilds()) {
      const tag = canonicalName(build.tag);
      if (build.hostId === hostId && build.status === 'succeeded' && !latest.has(tag)) {
        latest.set(tag, build);
      }
    }
    const builds = [...latest.values()].filter((build) => build.bases.length > 0);
    if (builds.length === 0) {
      return;
    }
    const version = await withDeadline(DOCKER_REQUEST_MS, () => dockerApi.version());
    const platform: Platform = { architecture: version.Arch, os: version.Os };
    for (const build of builds) {
      const bases = [];
      for (const base of build.bases) {
        bases.push(await checkBase(base, this.registries(), platform));
      }
      store.updateBuild(build.id, { bases });
    }
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const running = [...this.operations.values()];
    if (running.length === 0) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(
        running.map(async (operation) => {
          await this.stop(operation, 'shutdown');
          await operation.done;
        }),
      ),
      new Promise((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }
}

function buildSecrets(request: BuildRequest) {
  // Held in memory for this build only.
  const secrets = new Map(request.secrets.map(({ id, value }) => [id, Buffer.from(value)]));
  if (request.gitAuth && request.source.type === 'git') {
    const { host } = new URL(request.source.url);
    secrets.set(`GIT_AUTH_HEADER.${host}`, Buffer.from(gitHeader(request.gitAuth)));
  }
  return secrets;
}

function rebuildReason(
  build: BuildRecord,
  host: Awaited<ReturnType<typeof describeHost>> | undefined,
  hostReason: string | null,
) {
  if (ACTIVE_STATUSES.includes(build.status)) {
    return 'The build is still running';
  }
  if (build.sourceType === 'git' && !host?.git.supported) {
    return host?.git.reason ?? hostReason;
  }
  if (build.secretNames.length > 0 && !host?.secrets.supported) {
    return host?.secrets.reason ?? hostReason;
  }
  return hostReason;
}
