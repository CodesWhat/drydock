/** Supported Docker labels. */

/**
 * Should the container be tracked? (true | false).
 */
export const ddWatch = 'dd.watch';
export const ddScanWorker = 'dd.scan-worker';

/**
 * Optional regex indicating what tags to consider.
 */
export const ddTagInclude = 'dd.tag.include';

/**
 * Optional regex indicating what tags to not consider.
 */
export const ddTagExclude = 'dd.tag.exclude';

/**
 * Optional transform function to apply to the tag.
 */
export const ddTagTransform = 'dd.tag.transform';

/**
 * Optional tag family policy ('strict' by default, or 'loose' to allow cross-family updates).
 */
export const ddTagFamily = 'dd.tag.family';

/**
 * Whether to expose informational newer-tag insight for a pinned tag.
 */
export const ddTagPinInfo = 'dd.tag.pin.info';

/**
 * Running-version ceiling: 'major' stays inside the running major, 'minor' inside the running major.minor.
 */
export const ddTagCeiling = 'dd.tag.ceiling';

/**
 * Required upgrade stops: comma-separated versions the update path must pass
 * through one at a time (for example "27,28,29" for Nextcloud).
 */
export const ddTagStops = 'dd.tag.stops';

/**
 * Opt out of the suggested-tag badge on a latest watch (false disables it).
 * Any other value keeps the default. Never affects update decisions.
 */
export const ddTagSuggest = 'dd.tag.suggest';

export const ddUpdatePolicyMaturityMode = 'dd.updatePolicy.maturityMode';
export const ddUpdatePolicyMaturityMinAgeDays = 'dd.updatePolicy.maturityMinAgeDays';
export const ddUpdatePolicyMaturityMinAgeDaysPatch = 'dd.updatePolicy.maturityMinAgeDaysPatch';
export const ddUpdatePolicyMaturityMinAgeDaysMinor = 'dd.updatePolicy.maturityMinAgeDaysMinor';
export const ddUpdatePolicyMaturityMinAgeDaysMajor = 'dd.updatePolicy.maturityMinAgeDaysMajor';
export const ddUpdatePolicyMaturitySkipReleases = 'dd.updatePolicy.maturitySkipReleases';
export const ddUpdatePolicyMaturityReleaseFallbackDays =
  'dd.updatePolicy.maturityReleaseFallbackDays';
/**
 * Opt in to lag semantics on a floating tag with no concrete version: follow the newest digest
 * that has `maturitySkipReleases` digests after it and is older than the day gate, instead of
 * holding the head. The container then runs a digest-pinned reference while its compose
 * `image:` keeps the tag.
 */
export const ddChannelLag = 'dd.channel.lag';

export const ddUpdatePolicySkipTags = 'dd.updatePolicy.skipTags';
export const ddUpdatePolicySkipDigests = 'dd.updatePolicy.skipDigests';

/**
 * Optional path in Docker inspect JSON to derive the running tag value.
 */
export const ddInspectTagPath = 'dd.inspect.tag.path';

/**
 * When set to 'true', routes dd.inspect.tag.path to image.softwareVersion
 * only, preserving the real image tag for update detection. Default: off.
 */
export const ddInspectTagVersionOnly = 'dd.inspect.tag.version-only';

/**
 * Optional image reference to use for update lookups.
 */
export const ddRegistryLookupImage = 'dd.registry.lookup.image';

/**
 * Legacy alias kept for compatibility with old experimental builds.
 */
export const ddRegistryLookupUrl = 'dd.registry.lookup.url';

/**
 * Should container digest be tracked? (true | false).
 */
export const ddWatchDigest = 'dd.watch.digest';

/** Drydock records the original tag alongside the local image ID for tag-only rollbacks. */
export const ddRuntimeRollbackImage = 'dd.runtime.rollback.image';

/** Identifies a native rollback create until Drydock has recorded the Docker ID. */
export const ddRuntimeRecreateId = 'dd.runtime.recreate-id';

/**
 * Optional templated string pointing to a browsable link.
 */
export const ddLinkTemplate = 'dd.link.template';

/**
 * Optional templated http(s) links, shown as list actions next to the release link.
 * Same `${key}` / `${key:N}` placeholders as `dd.link.template`.
 */
export const ddLinkDoc = 'dd.link.doc';
export const ddLinkChangelog = 'dd.link.changelog';
export const ddLinkUpstream = 'dd.link.upstream';

/**
 * Optional friendly name to display.
 */
export const ddDisplayName = 'dd.display.name';

/**
 * Optional friendly icon to display.
 */
export const ddDisplayIcon = 'dd.display.icon';

/**
 * Optional custom label for a specific published port, shown in the UI's
 * clickable port links. Comma-separated `<port>=<label>` pairs, e.g.
 * `80=Web UI,443/tcp=Admin Console`. Bare port numbers default to /tcp.
 */
export const ddPortLabel = 'dd.port.label';

/**
 * Optional list of triggers to include
 */
export const ddActionInclude = 'dd.action.include';
export const ddNotificationInclude = 'dd.notification.include';
/**
 * Removed in v1.7.0 — no longer resolved into action/notification trigger
 * filtering. Still detected so a container carrying it gets a migration
 * warning; use ddActionInclude or ddNotificationInclude instead.
 */
export const ddTriggerInclude = 'dd.trigger.include';

/**
 * Optional list of triggers to exclude
 */
export const ddActionExclude = 'dd.action.exclude';
export const ddNotificationExclude = 'dd.notification.exclude';
/**
 * Removed in v1.7.0 — no longer resolved into action/notification trigger
 * filtering. Still detected so a container carrying it gets a migration
 * warning; use ddActionExclude or ddNotificationExclude instead.
 */
export const ddTriggerExclude = 'dd.trigger.exclude';

/**
 * Optional list of triggers to auto-execute against. Action category only —
 * auto-execution is an action-only concept, so there is no
 * `dd.notification.auto` counterpart. Listing a trigger here grants both
 * auto-execution AND manual access for that trigger (see
 * `app/model/action-policy.ts`, added in a later slice).
 */
export const ddActionAuto = 'dd.action.auto';

/**
 * Per-container opt-out for webhook API calls (default: true).
 * Set to 'false' to return 403 when the webhook API targets this container.
 */
export const ddWebhookEnabled = 'dd.webhook.enabled';

/**
 * Comma-separated list of container names this container depends on.
 * Overrides compose-derived `depends_on` detection entirely (no merge).
 */
export const ddDependsOn = 'dd.depends_on';

/**
 * Action to take on this container (the dependent, the one carrying the
 * label) when a container it depends on updates
 * ('update' | 'restart', default: 'update').
 */
export const ddDependsOnAction = 'dd.depends_on.action';
