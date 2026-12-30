import { findCosignTrustLabel, isCosignLabelKey } from '../../../security/cosign-policy.js';
import { isHookLabelKey } from '../../hooks/hook-labels.js';
import { resolveFunctionDependencies } from './dependency-constructor.js';
import { isDockerReadTimeout, readWithDeadline } from './docker-read-deadline.js';
import { isGateOffLabel, parseGateMode } from './security-gate-label.js';

const RUNTIME_PROCESS_FIELDS = ['Entrypoint', 'Cmd'] as const;
const HEALTHCHECK_FIELDS = [
  'Test',
  'Interval',
  'Timeout',
  'StartPeriod',
  'StartInterval',
  'Retries',
] as const;
const RUNTIME_ORIGIN_EXPLICIT = 'explicit';
const RUNTIME_ORIGIN_INHERITED = 'inherited';
const RUNTIME_ORIGIN_UNKNOWN = 'unknown';
type RuntimeProcessField = (typeof RUNTIME_PROCESS_FIELDS)[number];
type RuntimeFieldOrigin =
  | typeof RUNTIME_ORIGIN_EXPLICIT
  | typeof RUNTIME_ORIGIN_INHERITED
  | typeof RUNTIME_ORIGIN_UNKNOWN;
type RuntimeFieldOrigins = Partial<Record<RuntimeProcessField, RuntimeFieldOrigin>>;

type RuntimeConfigLogger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  debug?: (message: string) => void;
  child?: (bindings?: Record<string, unknown>) => RuntimeConfigLogger | undefined;
};

type RuntimeConfigObject = {
  Entrypoint?: unknown;
  Cmd?: unknown;
  Env?: unknown;
  Healthcheck?: unknown;
  Image?: string;
  Labels?: Record<string, string>;
  [key: string]: unknown;
};

/**
 * Where a container's `dd.hook.*` labels can have come from. Only looked up
 * for a container that carries at least one such label.
 */
type HookLabelProvenance = {
  /**
   * Labels of the image the container was created from, read by image ID.
   * Undefined when that image could not be inspected, which leaves the
   * container's hook labels unverifiable.
   */
  sourceImageLabels: Record<string, string> | undefined;
};

type ImageInspectApi = {
  getImage?: (
    imageRef: string,
  ) => { inspect?: () => Promise<{ Id?: string; Config?: RuntimeConfigObject }> } | undefined;
};

type HookLabelProvenanceContainerSpec = {
  Name?: string;
  Image?: string;
  Config?: { Image?: string; Labels?: Record<string, string> | null };
};

export type RuntimeConfigOptions = {
  sourceImageConfig?: RuntimeConfigObject;
  targetImageConfig?: RuntimeConfigObject;
  targetImageId?: string;
  runtimeFieldOrigins?: RuntimeFieldOrigins;
  defaultRuntime?: string;
  hookLabelProvenance?: HookLabelProvenance;
  /**
   * MAC addresses the operator explicitly configured per runtime network name
   * (for Compose, resolved from the service definition). Inspect cannot tell
   * these from daemon-generated MACs, so they are the only addresses pinned
   * onto a recreated endpoint besides the legacy primary-network fallback.
   */
  explicitEndpointMacAddresses?: Record<string, string>;
  logContainer?: RuntimeConfigLogger;
};

type ClonedRuntimeFieldEvaluationContext = Pick<
  RuntimeConfigOptions,
  'sourceImageConfig' | 'targetImageConfig' | 'runtimeFieldOrigins' | 'logContainer'
>;

type RuntimeConfigManagerDependencies = {
  getPreferredLabelValue: (
    labels: Record<string, string> | undefined,
    ddKey: string,
    logger?: RuntimeConfigLogger,
  ) => string | undefined;
  getLogger: () => RuntimeConfigLogger | undefined;
};

type RuntimeConfigManagerConstructorOptions = Omit<
  RuntimeConfigManagerDependencies,
  'getLogger'
> & {
  getLogger?: RuntimeConfigManagerDependencies['getLogger'];
};

const REQUIRED_RUNTIME_CONFIG_MANAGER_DEPENDENCY_KEYS = ['getPreferredLabelValue'] as const;

type EndpointConfig = {
  IPAMConfig?: unknown;
  Links?: unknown;
  DriverOpts?: unknown;
  MacAddress?: unknown;
  // Not currently returned by `docker inspect` / GET /containers/{id}/json — see
  // the sanitizeEndpointConfig comment below. Typed here only so a future Docker
  // Engine API version that does expose it is picked up automatically.
  DesiredMacAddress?: unknown;
  Aliases?: string[];
  [key: string]: unknown;
};

const RUNTIME_FIELD_ORIGIN_LABELS = {
  Entrypoint: 'dd.runtime.entrypoint.origin',
  Cmd: 'dd.runtime.cmd.origin',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEnvEntry(envEntry: unknown): { name: string; value: string } | undefined {
  if (typeof envEntry !== 'string') {
    return undefined;
  }
  const separatorIndex = envEntry.indexOf('=');
  if (separatorIndex <= 0) {
    return undefined;
  }
  return {
    name: envEntry.slice(0, separatorIndex),
    value: envEntry.slice(separatorIndex + 1),
  };
}

function buildEnvValueMap(env: unknown): Map<string, string> {
  const envValueMap = new Map<string, string>();
  if (!Array.isArray(env)) {
    return envValueMap;
  }
  for (const envEntry of env) {
    const parsedEnv = parseEnvEntry(envEntry);
    if (parsedEnv) {
      envValueMap.set(parsedEnv.name, parsedEnv.value);
    }
  }
  return envValueMap;
}

function isRuntimeConfigOptions(
  runtimeOptionsOrLogContainer: RuntimeConfigOptions | RuntimeConfigLogger | undefined,
): runtimeOptionsOrLogContainer is RuntimeConfigOptions {
  if (!runtimeOptionsOrLogContainer) {
    return false;
  }

  return (
    Object.hasOwn(runtimeOptionsOrLogContainer, 'sourceImageConfig') ||
    Object.hasOwn(runtimeOptionsOrLogContainer, 'targetImageConfig') ||
    Object.hasOwn(runtimeOptionsOrLogContainer, 'runtimeFieldOrigins') ||
    Object.hasOwn(runtimeOptionsOrLogContainer, 'defaultRuntime') ||
    Object.hasOwn(runtimeOptionsOrLogContainer, 'hookLabelProvenance') ||
    Object.hasOwn(runtimeOptionsOrLogContainer, 'explicitEndpointMacAddresses') ||
    Object.hasOwn(runtimeOptionsOrLogContainer, 'logContainer')
  );
}

/**
 * Labels whose trust depends on where they came from: hook labels, the
 * gate-off label and cosign trust labels. One predicate so the provenance
 * lookup and the recreate sanitizer can't disagree.
 */
function isProvenanceCheckedLabel(key: string, value: string): boolean {
  return isHookLabelKey(key) || isCosignLabelKey(key) || isGateOffLabel(key, value);
}

class ContainerRuntimeConfigManager {
  getPreferredLabelValue: RuntimeConfigManagerDependencies['getPreferredLabelValue'];

  getLogger: RuntimeConfigManagerDependencies['getLogger'];

  constructor(options: RuntimeConfigManagerConstructorOptions) {
    const dependencies = resolveFunctionDependencies<RuntimeConfigManagerDependencies>(options, {
      requiredKeys: REQUIRED_RUNTIME_CONFIG_MANAGER_DEPENDENCY_KEYS,
      defaults: {
        getLogger: () => undefined,
      },
      componentName: 'ContainerRuntimeConfigManager',
    });
    Object.assign(this, dependencies);
  }

  sanitizeEndpointConfig(
    endpointConfig: EndpointConfig | null | undefined,
    currentContainerId: string,
    legacyContainerMacAddress?: unknown,
  ) {
    if (!endpointConfig) {
      return {};
    }

    const sanitizedEndpointConfig: EndpointConfig = {};

    if (endpointConfig.IPAMConfig) {
      sanitizedEndpointConfig.IPAMConfig = endpointConfig.IPAMConfig;
    }
    if (endpointConfig.Links) {
      sanitizedEndpointConfig.Links = endpointConfig.Links;
    }
    if (endpointConfig.DriverOpts) {
      sanitizedEndpointConfig.DriverOpts = endpointConfig.DriverOpts;
    }
    // `endpointConfig.MacAddress` from `docker inspect` is operational data —
    // the daemon auto-assigns a MAC per endpoint when none was requested, and
    // that generated value is indistinguishable from an explicit one in this
    // field alone. Forwarding it unconditionally on recreate re-pins the OLD
    // container's (possibly stale, possibly daemon-generated) MAC onto the
    // replacement, and trips MAC-denying socket proxies (e.g. sockguard) that
    // reject explicit endpoint MacAddress by default. Only forward a MAC when
    // there is a real signal of explicit user intent:
    //   1. `endpointConfig.DesiredMacAddress` — the per-endpoint field Docker's
    //      daemon uses internally to distinguish a configured MAC from a
    //      generated one (added in the DesiredMacAddress/MAC-persistence fix,
    //      moby#47304 / moby#47233). CONFIRMED as of this writing: this field
    //      is persisted daemon-side but is NOT included in `docker inspect` /
    //      GET /containers/{id}/json output — it exists only in the daemon's
    //      internal wrapped EndpointSettings. Checked here anyway in case a
    //      future Engine API version starts exposing it; today this branch is
    //      effectively unreachable from inspect data.
    //   2. `Config.MacAddress` — the deprecated container-wide field (API
    //      1.44+ deprecated it in favor of per-network config). Since Docker
    //      26.0.0 (moby#47233, following the 25.0.0/25.0.1 regression in
    //      moby#47228 where it briefly leaked the generated address) this
    //      field is populated in inspect output ONLY when the MAC was
    //      explicitly configured on the container's primary/default network,
    //      so it's a reliable (if narrower — it can't represent an explicit
    //      MAC on a non-default network of a multi-network container) signal
    //      of intent. Passed in by the caller since it lives on the
    //      container-level Config, not the per-endpoint config this method
    //      receives.
    // Otherwise the MacAddress is dropped entirely rather than forwarded.
    if (endpointConfig.DesiredMacAddress) {
      sanitizedEndpointConfig.MacAddress = endpointConfig.DesiredMacAddress;
    } else if (
      typeof legacyContainerMacAddress === 'string' &&
      legacyContainerMacAddress.length > 0
    ) {
      sanitizedEndpointConfig.MacAddress = legacyContainerMacAddress;
    }
    if (endpointConfig.Aliases?.length > 0) {
      sanitizedEndpointConfig.Aliases = endpointConfig.Aliases.filter(
        (alias) => !currentContainerId.startsWith(alias),
      );
    }

    return sanitizedEndpointConfig;
  }

  getPrimaryNetworkName(
    containerToCreate: { HostConfig?: { NetworkMode?: string } } | undefined,
    networkNames: string[],
  ) {
    const networkMode = containerToCreate?.HostConfig?.NetworkMode;
    if (networkMode && networkNames.includes(networkMode)) {
      return networkMode;
    }
    // A container created on the default bridge network reports
    // `HostConfig.NetworkMode: "default"` in `docker inspect`, not "bridge" —
    // moby itself special-cases this at create time
    // (`if nwm.IsDefault() { name = daemon.netController.Config().DefaultNetwork }`,
    // daemon/create.go). Without this translation the exact-match branch
    // above misses and we'd fall through to networkNames[0], which for a
    // bridge+macvlan container is whichever network name sorts first
    // alphabetically — sometimes the macvlan network.
    if (networkMode === 'default' && networkNames.includes('bridge')) {
      return 'bridge';
    }
    return networkNames[0];
  }

  normalizeContainerProcessArgs(processArgs: unknown) {
    if (processArgs === undefined || processArgs === null) {
      return undefined;
    }
    if (Array.isArray(processArgs)) {
      return processArgs.map((arg) => String(arg));
    }
    return [String(processArgs)];
  }

  areContainerProcessArgsEqual(left: unknown, right: unknown) {
    const leftNormalized = this.normalizeContainerProcessArgs(left);
    const rightNormalized = this.normalizeContainerProcessArgs(right);

    if (leftNormalized === undefined && rightNormalized === undefined) {
      return true;
    }
    if (leftNormalized === undefined || rightNormalized === undefined) {
      return false;
    }
    if (leftNormalized.length !== rightNormalized.length) {
      return false;
    }
    return leftNormalized.every((value, index) => value === rightNormalized[index]);
  }

  normalizeRuntimeFieldOrigin(origin: unknown): RuntimeFieldOrigin {
    const normalizedOrigin = String(origin || '').toLowerCase();
    if (
      normalizedOrigin === RUNTIME_ORIGIN_EXPLICIT ||
      normalizedOrigin === RUNTIME_ORIGIN_INHERITED
    ) {
      return normalizedOrigin;
    }
    return RUNTIME_ORIGIN_UNKNOWN;
  }

  getRuntimeFieldOrigin(
    containerConfig: RuntimeConfigObject | undefined,
    runtimeField: RuntimeProcessField,
  ) {
    const runtimeOriginLabels = RUNTIME_FIELD_ORIGIN_LABELS[runtimeField];
    const originFromLabel = this.getPreferredLabelValue(
      containerConfig?.Labels,
      runtimeOriginLabels,
      this.getLogger(),
    );
    const normalizedOrigin = this.normalizeRuntimeFieldOrigin(originFromLabel);
    if (normalizedOrigin !== RUNTIME_ORIGIN_UNKNOWN) {
      return normalizedOrigin;
    }

    if (containerConfig?.[runtimeField] === undefined) {
      return RUNTIME_ORIGIN_INHERITED;
    }
    return RUNTIME_ORIGIN_UNKNOWN;
  }

  getRuntimeFieldOrigins(containerConfig: RuntimeConfigObject | undefined): RuntimeFieldOrigins {
    return RUNTIME_PROCESS_FIELDS.reduce<RuntimeFieldOrigins>(
      (runtimeFieldOrigins, runtimeField) => {
        runtimeFieldOrigins[runtimeField] = this.getRuntimeFieldOrigin(
          containerConfig,
          runtimeField,
        );
        return runtimeFieldOrigins;
      },
      {},
    );
  }

  annotateClonedRuntimeFieldOrigins(
    containerConfig: RuntimeConfigObject | undefined,
    runtimeFieldOrigins: RuntimeFieldOrigins | undefined,
    targetImageConfig: RuntimeConfigObject | undefined,
    sourceImageConfig?: RuntimeConfigObject,
  ) {
    const labels = { ...(containerConfig?.Labels || {}) };

    for (const runtimeField of RUNTIME_PROCESS_FIELDS) {
      const runtimeValue = containerConfig?.[runtimeField];
      let nextRuntimeOrigin = RUNTIME_ORIGIN_INHERITED;

      if (runtimeValue !== undefined) {
        const currentRuntimeOrigin = this.normalizeRuntimeFieldOrigin(
          runtimeFieldOrigins?.[runtimeField],
        );
        // A field with no origin label that matches the image the container
        // was created from is inherited, the same call
        // shouldDropClonedRuntimeField makes. Stamping it explicit because the
        // target happens to keep the value would pin it against every later
        // image that changes it.
        const inherited =
          currentRuntimeOrigin === RUNTIME_ORIGIN_INHERITED ||
          (currentRuntimeOrigin === RUNTIME_ORIGIN_UNKNOWN &&
            sourceImageConfig !== undefined &&
            this.areContainerProcessArgsEqual(runtimeValue, sourceImageConfig[runtimeField]));
        nextRuntimeOrigin =
          inherited &&
          this.areContainerProcessArgsEqual(runtimeValue, targetImageConfig?.[runtimeField])
            ? RUNTIME_ORIGIN_INHERITED
            : RUNTIME_ORIGIN_EXPLICIT;
      }

      labels[RUNTIME_FIELD_ORIGIN_LABELS[runtimeField]] = nextRuntimeOrigin;
    }

    return {
      ...(containerConfig || {}),
      Labels: labels,
    };
  }

  buildCloneRuntimeConfigOptions(
    runtimeOptionsOrLogContainer: RuntimeConfigOptions | RuntimeConfigLogger | undefined,
  ): RuntimeConfigOptions {
    if (isRuntimeConfigOptions(runtimeOptionsOrLogContainer)) {
      return runtimeOptionsOrLogContainer;
    }

    if (!runtimeOptionsOrLogContainer) {
      return {};
    }

    // Backward compatibility for existing callsites that passed logContainer
    return { logContainer: runtimeOptionsOrLogContainer };
  }

  shouldDropClonedRuntimeField(
    runtimeField: RuntimeProcessField,
    clonedValue: unknown,
    evaluationContext: ClonedRuntimeFieldEvaluationContext,
  ) {
    if (clonedValue === undefined) {
      return false;
    }

    const { sourceImageConfig, targetImageConfig, runtimeFieldOrigins, logContainer } =
      evaluationContext;
    const runtimeOrigin = this.normalizeRuntimeFieldOrigin(runtimeFieldOrigins?.[runtimeField]);
    const inheritedFromSource = this.areContainerProcessArgsEqual(
      clonedValue,
      sourceImageConfig?.[runtimeField],
    );
    const sourceImageKnown = sourceImageConfig !== undefined;
    if (
      !this.isInheritedRuntimeField(
        runtimeField,
        runtimeOrigin,
        inheritedFromSource,
        sourceImageKnown,
        logContainer,
      )
    ) {
      return false;
    }

    return !this.areContainerProcessArgsEqual(clonedValue, targetImageConfig?.[runtimeField]);
  }

  isInheritedRuntimeField(
    runtimeField: RuntimeProcessField,
    runtimeOrigin: RuntimeFieldOrigin,
    inheritedFromSource: boolean,
    sourceImageKnown: boolean,
    logContainer: RuntimeConfigLogger | undefined,
  ) {
    if (runtimeOrigin === RUNTIME_ORIGIN_INHERITED) {
      return inheritedFromSource;
    }

    if (runtimeOrigin === RUNTIME_ORIGIN_UNKNOWN && inheritedFromSource) {
      if (sourceImageKnown) {
        logContainer?.debug?.(
          `Treating ${runtimeField} as inherited (origin unknown but matches source image default and source image is known)`,
        );
        return true;
      }
      logContainer?.debug?.(
        `Preserving ${runtimeField}: origin unknown and source image unavailable`,
      );
    }

    return false;
  }

  sanitizeClonedRuntimeConfig(
    containerConfig: RuntimeConfigObject | undefined,
    sourceImageConfig: RuntimeConfigObject | undefined,
    targetImageConfig: RuntimeConfigObject | undefined,
    runtimeFieldOrigins: RuntimeFieldOrigins | undefined,
    logContainer: RuntimeConfigLogger | undefined,
    hookLabelProvenance?: HookLabelProvenance,
  ) {
    const sanitizedConfig = { ...(containerConfig || {}) };
    const evaluationContext: ClonedRuntimeFieldEvaluationContext = {
      sourceImageConfig,
      targetImageConfig,
      runtimeFieldOrigins,
      logContainer,
    };

    for (const runtimeField of RUNTIME_PROCESS_FIELDS) {
      const clonedValue = containerConfig?.[runtimeField];
      if (!this.shouldDropClonedRuntimeField(runtimeField, clonedValue, evaluationContext)) {
        continue;
      }

      delete sanitizedConfig[runtimeField];
      logContainer?.info?.(
        `Dropping stale ${runtimeField} from cloned container spec so target image defaults can be used`,
      );
    }

    const sanitizedHealthcheck = this.reconcileHealthcheck(
      sanitizedConfig.Healthcheck,
      sourceImageConfig,
      targetImageConfig,
      logContainer,
    );
    if (sanitizedHealthcheck !== sanitizedConfig.Healthcheck) {
      if (sanitizedHealthcheck === undefined) {
        delete sanitizedConfig.Healthcheck;
      } else {
        sanitizedConfig.Healthcheck = sanitizedHealthcheck;
      }
    }

    const sanitizedEnv = this.sanitizeImageInheritedEnv(
      sanitizedConfig.Env,
      sourceImageConfig,
      targetImageConfig,
      logContainer,
    );
    if (sanitizedEnv !== sanitizedConfig.Env) {
      const nextEnv = sanitizedEnv as unknown[];
      if (nextEnv.length > 0) {
        sanitizedConfig.Env = nextEnv;
      } else {
        delete sanitizedConfig.Env;
      }
    }

    const sanitizedLabels = this.sanitizeImageInheritedHookLabels(
      this.sanitizeImageInheritedLabels(
        sanitizedConfig.Labels,
        sourceImageConfig,
        targetImageConfig,
        logContainer,
      ),
      hookLabelProvenance,
      logContainer,
    );
    if (sanitizedLabels !== sanitizedConfig.Labels) {
      const nextLabels = sanitizedLabels as Record<string, string>;
      if (Object.keys(nextLabels).length > 0) {
        sanitizedConfig.Labels = nextLabels;
      } else {
        delete sanitizedConfig.Labels;
      }
    }

    return sanitizedConfig;
  }

  /**
   * Reconcile the cloned Healthcheck against the new image, field by field.
   * A field that matches the image the container was created from came from
   * that image, so it follows the target image (and disappears when the target
   * has no such field). A field that differs is an operator override and is
   * kept, which includes an explicit `['NONE']` test. Needs both images; with
   * either unknown the cloned value is preserved untouched.
   *
   * Approach adapted from WUD (https://github.com/getwud/wud, MIT, Copyright
   * (c) 2019 Manfred Martin), commit fbeda4a0.
   */
  reconcileHealthcheck(
    clonedHealthcheck: unknown,
    sourceImageConfig: RuntimeConfigObject | undefined,
    targetImageConfig: RuntimeConfigObject | undefined,
    logContainer: RuntimeConfigLogger | undefined,
  ) {
    if (!isRecord(clonedHealthcheck) || !sourceImageConfig || !targetImageConfig) {
      return clonedHealthcheck;
    }

    const sourceHealthcheck = isRecord(sourceImageConfig.Healthcheck)
      ? sourceImageConfig.Healthcheck
      : {};
    const targetHealthcheck = isRecord(targetImageConfig.Healthcheck)
      ? targetImageConfig.Healthcheck
      : {};
    const reconciled: Record<string, unknown> = { ...clonedHealthcheck };
    let changed = false;

    for (const field of HEALTHCHECK_FIELDS) {
      if (!this.areHealthcheckValuesEqual(clonedHealthcheck[field], sourceHealthcheck[field])) {
        continue;
      }
      const targetValue = targetHealthcheck[field];
      if (this.areHealthcheckValuesEqual(clonedHealthcheck[field], targetValue)) {
        continue;
      }
      changed = true;
      if (this.isUnsetHealthcheckValue(targetValue)) {
        delete reconciled[field];
      } else {
        reconciled[field] = targetValue;
      }
    }

    if (!changed) {
      return clonedHealthcheck;
    }

    logContainer?.info?.(
      'Reconciling stale image-inherited Healthcheck from cloned container spec so target image defaults can be used',
    );
    const hasRemainingField = HEALTHCHECK_FIELDS.some(
      (field) => !this.isUnsetHealthcheckValue(reconciled[field]),
    );
    return hasRemainingField ? reconciled : undefined;
  }

  private isUnsetHealthcheckValue(value: unknown) {
    return (
      value === undefined ||
      value === null ||
      value === 0 ||
      (Array.isArray(value) && value.length === 0)
    );
  }

  private areHealthcheckValuesEqual(left: unknown, right: unknown) {
    if (this.isUnsetHealthcheckValue(left) || this.isUnsetHealthcheckValue(right)) {
      return this.isUnsetHealthcheckValue(left) && this.isUnsetHealthcheckValue(right);
    }
    return Array.isArray(left) || Array.isArray(right)
      ? this.areContainerProcessArgsEqual(left, right)
      : left === right;
  }

  sanitizeImageInheritedEnv(
    containerEnv: unknown,
    sourceImageConfig: RuntimeConfigObject | undefined,
    targetImageConfig: RuntimeConfigObject | undefined,
    logContainer: RuntimeConfigLogger | undefined,
  ) {
    if (!Array.isArray(containerEnv) || !sourceImageConfig || !targetImageConfig) {
      return containerEnv;
    }

    const sourceEnvValues = buildEnvValueMap(sourceImageConfig.Env);
    if (sourceEnvValues.size === 0) {
      return containerEnv;
    }
    const targetEnvValues = buildEnvValueMap(targetImageConfig.Env);
    const filteredEnv = containerEnv.filter((envEntry) => {
      const parsedEnv = parseEnvEntry(envEntry);
      if (!parsedEnv) {
        return true;
      }
      if (sourceEnvValues.get(parsedEnv.name) !== parsedEnv.value) {
        return true;
      }
      const targetEnvValue = targetEnvValues.get(parsedEnv.name);
      if (targetEnvValue === parsedEnv.value) {
        return true;
      }
      logContainer?.info?.(
        `Dropping stale image-inherited environment variable ${parsedEnv.name} from cloned container spec so target image default can be used`,
      );
      return false;
    });

    return filteredEnv.length === containerEnv.length ? containerEnv : filteredEnv;
  }

  sanitizeImageInheritedLabels(
    containerLabels: Record<string, string> | undefined,
    sourceImageConfig: RuntimeConfigObject | undefined,
    targetImageConfig: RuntimeConfigObject | undefined,
    logContainer: RuntimeConfigLogger | undefined,
  ) {
    const sourceLabels = sourceImageConfig?.Labels;
    if (
      !isRecord(containerLabels) ||
      !isRecord(sourceLabels) ||
      !targetImageConfig ||
      Object.keys(sourceLabels).length === 0
    ) {
      return containerLabels;
    }

    const targetLabels = isRecord(targetImageConfig.Labels) ? targetImageConfig.Labels : {};
    let changed = false;
    const filteredLabels: Record<string, string> = {};
    for (const [labelKey, labelValue] of Object.entries(containerLabels)) {
      if (sourceLabels[labelKey] === labelValue && targetLabels[labelKey] !== labelValue) {
        changed = true;
        logContainer?.info?.(
          `Dropping stale image-inherited label ${labelKey} from cloned container spec so target image default can be used`,
        );
        continue;
      }
      filteredLabels[labelKey] = labelValue;
    }

    return changed ? filteredLabels : containerLabels;
  }

  /**
   * Keep image-baked hook labels off the recreated container. Docker merges an
   * image's labels into every container created from it, and a recreate copies
   * the old container's label set into the new create request, which turns an
   * inherited label into one the new container itself sets. From then on it is
   * indistinguishable from a label the operator put there, so the hook
   * provenance check would run it.
   *
   * Unlike sanitizeImageInheritedLabels this never looks at the target image
   * and never resolves the source by tag: a same-tag pull has already moved the
   * tag to the target image by the time the container is recreated. If the
   * target image bakes the label too, Docker applies it again from that image.
   */
  sanitizeImageInheritedHookLabels(
    containerLabels: Record<string, string> | undefined,
    hookLabelProvenance: HookLabelProvenance | undefined,
    logContainer: RuntimeConfigLogger | undefined,
  ) {
    if (!isRecord(containerLabels) || !hookLabelProvenance) {
      return containerLabels;
    }

    const { sourceImageLabels } = hookLabelProvenance;
    let changed = false;
    const filteredLabels: Record<string, string> = {};
    for (const [labelKey, labelValue] of Object.entries(containerLabels)) {
      if (isProvenanceCheckedLabel(labelKey, labelValue)) {
        const dropReason = this.getHookLabelDropReason(labelKey, labelValue, sourceImageLabels);
        if (dropReason) {
          changed = true;
          logContainer?.info?.(
            `Dropping label ${labelKey} from cloned container spec: ${dropReason}`,
          );
          continue;
        }
      }
      filteredLabels[labelKey] = labelValue;
    }

    return changed ? filteredLabels : containerLabels;
  }

  private getHookLabelDropReason(
    labelKey: string,
    labelValue: string,
    sourceImageLabels: Record<string, string> | undefined,
  ): string | undefined {
    if (sourceImageLabels === undefined) {
      return 'the image the container was created from could not be inspected, so the label cannot be told apart from an image-baked one';
    }
    // The gate label is compared by the mode it asks for, so ` OFF ` in the
    // image and `off` on the container count as the same label.
    const sameAsImage =
      isHookLabelKey(labelKey) || isCosignLabelKey(labelKey)
        ? sourceImageLabels[labelKey] === labelValue
        : parseGateMode(sourceImageLabels[labelKey]) === parseGateMode(labelValue);
    if (sameAsImage) {
      return 'it comes from the image the container was created from, not from the container';
    }
    return undefined;
  }

  /**
   * Work out where a container's hook labels can have come from, given the
   * config of the image it was created from. Returns undefined for a container
   * that carries no hook label.
   *
   * `sourceImageConfig` has to be that image read by its image ID, or
   * undefined when it could not be read that way. Config.Image is a tag that a
   * same-tag pull has already moved to the new image, or a tag@digest the
   * daemon stops resolving once the tag moves, so an image looked up through
   * it can't say which image the labels came from.
   */
  getHookLabelProvenance(
    currentContainerSpec: HookLabelProvenanceContainerSpec | undefined,
    sourceImageConfig: RuntimeConfigObject | undefined,
    logContainer: RuntimeConfigLogger | undefined,
  ): HookLabelProvenance | undefined {
    const containerLabels = currentContainerSpec?.Config?.Labels;
    if (!isRecord(containerLabels)) {
      return undefined;
    }
    const hookLabelKeys = Object.entries(containerLabels)
      .filter(([key, value]) => isProvenanceCheckedLabel(key, value))
      .map(([key]) => key);
    if (hookLabelKeys.length === 0) {
      return undefined;
    }

    if (!sourceImageConfig) {
      const trustLabel = findCosignTrustLabel(containerLabels);
      if (trustLabel) {
        throw new Error(
          `Cannot verify the source of ${trustLabel} because the original image could not be inspected. Restore the image before retrying the update.`,
        );
      }
      const containerName = String(currentContainerSpec?.Name ?? '').replace(/^\//, '');
      logContainer?.warn?.(
        `Labels ${hookLabelKeys.join(', ')} on container ${containerName || 'unknown'} will not be carried onto the recreated container: the image it was created from (image ${currentContainerSpec?.Image ?? 'unknown'}) could not be inspected, so they cannot be told apart from image-baked labels. Set them on the container again if they are yours.`,
      );
      return { sourceImageLabels: undefined };
    }

    return {
      sourceImageLabels: isRecord(sourceImageConfig.Labels) ? sourceImageConfig.Labels : {},
    };
  }

  async inspectImageConfig(
    dockerApi: ImageInspectApi | undefined,
    imageRef: string | undefined,
    logContainer: RuntimeConfigLogger | undefined,
    tolerateReadTimeout = false,
  ) {
    return (await this.inspectImage(dockerApi, imageRef, logContainer, tolerateReadTimeout))
      ?.Config;
  }

  private async inspectImage(
    dockerApi: ImageInspectApi | undefined,
    imageRef: string | undefined,
    logContainer: RuntimeConfigLogger | undefined,
    tolerateReadTimeout = false,
  ) {
    if (!dockerApi?.getImage || !imageRef) {
      return undefined;
    }

    try {
      const image = await dockerApi.getImage(imageRef);
      if (!image?.inspect) {
        return undefined;
      }
      return await readWithDeadline(image.inspect(), `Inspect of image ${imageRef}`);
    } catch (e: unknown) {
      if (!tolerateReadTimeout && isDockerReadTimeout(e)) {
        throw e;
      }
      logContainer?.debug?.(
        `Unable to inspect image ${imageRef} for runtime defaults (${String(
          (e as Error)?.message ?? e,
        )})`,
      );
      return undefined;
    }
  }

  async getDefaultRuntime(
    dockerApi: { info?: () => Promise<unknown> } | undefined,
    logContainer: RuntimeConfigLogger | undefined,
  ): Promise<string | undefined> {
    if (typeof dockerApi?.info !== 'function') {
      return undefined;
    }

    try {
      const info = await readWithDeadline(dockerApi.info(), 'Daemon info');
      if (!isRecord(info)) {
        return undefined;
      }
      const defaultRuntime = (info as { DefaultRuntime?: unknown }).DefaultRuntime;
      return typeof defaultRuntime === 'string' && defaultRuntime.length > 0
        ? defaultRuntime
        : undefined;
    } catch (e: unknown) {
      if (isDockerReadTimeout(e)) {
        logContainer?.warn?.(e.message);
      }
      logContainer?.debug?.(
        `Unable to read daemon DefaultRuntime for runtime normalization (${String(
          (e as Error)?.message ?? e,
        )})`,
      );
      return undefined;
    }
  }

  async getCloneRuntimeConfigOptions(
    dockerApi: (ImageInspectApi & { info?: () => Promise<unknown> }) | undefined,
    currentContainerSpec: HookLabelProvenanceContainerSpec | undefined,
    newImage: string,
    logContainer: RuntimeConfigLogger | undefined,
    {
      pinTargetImage = false,
      /** Set once the old container is gone: a stalled read then counts like any failed one. */
      tolerateReadTimeout = false,
    } = {},
  ): Promise<RuntimeConfigOptions> {
    // The image ID names the image the container was created from. Config.Image
    // is a tag that a same-tag pull has already moved to the new image, or a
    // tag@digest the daemon stops resolving once the tag moves, so it only
    // stands in for a spec that carries no image ID. It is never a second try
    // for an ID that cannot be inspected: by then it may name another image.
    const sourceImageId = currentContainerSpec?.Image || undefined;
    const [sourceImageConfig, targetImageConfig, targetImage, defaultRuntime] = await Promise.all([
      this.inspectImageConfig(
        dockerApi,
        sourceImageId ?? currentContainerSpec?.Config?.Image,
        logContainer,
        tolerateReadTimeout,
      ),
      pinTargetImage
        ? undefined
        : this.inspectImageConfig(dockerApi, newImage, logContainer, tolerateReadTimeout),
      pinTargetImage
        ? this.inspectImage(dockerApi, newImage, logContainer, tolerateReadTimeout)
        : undefined,
      this.getDefaultRuntime(dockerApi, logContainer),
    ]);

    return {
      sourceImageConfig,
      targetImageConfig: targetImage?.Id ? targetImage.Config : targetImageConfig,
      ...(targetImage?.Id ? { targetImageId: targetImage.Id } : {}),
      runtimeFieldOrigins: this.getRuntimeFieldOrigins(currentContainerSpec?.Config),
      defaultRuntime,
      // Hook labels are only ever checked against the image read by ID. The
      // Config.Image stand-in is good enough for runtime defaults, not for this.
      hookLabelProvenance: this.getHookLabelProvenance(
        currentContainerSpec,
        sourceImageId ? sourceImageConfig : undefined,
        logContainer,
      ),
      logContainer,
    };
  }

  isRuntimeConfigCompatibilityError(errorMessage: unknown): boolean {
    if (typeof errorMessage !== 'string') {
      return false;
    }

    const normalizedMessage = errorMessage.toLowerCase();
    return (
      normalizedMessage.includes('exec:') &&
      (normalizedMessage.includes('no such file or directory') ||
        normalizedMessage.includes('executable file not found') ||
        normalizedMessage.includes('permission denied'))
    );
  }

  buildRuntimeConfigCompatibilityError(
    error: unknown,
    containerName: string,
    currentContainerSpec: { Config?: { Image?: string }; Image?: string } | undefined,
    targetImage: string,
    rollbackSucceeded: boolean,
  ) {
    const originalMessage = String((error as Error)?.message ?? error);
    if (!this.isRuntimeConfigCompatibilityError(originalMessage)) {
      return undefined;
    }

    const sourceImage =
      currentContainerSpec?.Config?.Image ?? currentContainerSpec?.Image ?? 'unknown';
    const rollbackStatus = rollbackSucceeded
      ? 'Rollback completed.'
      : 'Rollback attempted but did not fully complete.';

    return new Error(
      `Container ${containerName} runtime command is incompatible with target image ${targetImage} (source image: ${sourceImage}). ${rollbackStatus} Review Entrypoint/Cmd overrides and retry. Original error: ${originalMessage}`,
    );
  }
}

export default ContainerRuntimeConfigManager;
