import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from 'vitest';

// Bumped from 1600 for the v1.7.0 curl-healthcheck startup warning (one
// import + one call site in init()); the warning logic itself lives in
// curl-healthcheck-warning.ts to keep this file's growth to a minimum.
// Bumped from 1605 for the #869 unwatched-container-prune fix (one import +
// the watch-scope Set computed at the pruneOldContainers call site); the
// scope-set logic itself lives in getStillInWatchScopeContainerIds in
// docker-helpers.ts.
// Bumped from 1610 for maintenancewindowscope (#946): one config field, its
// joi enum, and one import. The scope vocabulary lives in
// app/model/watcher-maintenance-window.ts and the gate predicate the two call
// sites share is isScanGatedByMaintenanceWindow in maintenance.ts.
// Bumped from 1620 for the #946 maintenance-window-opened emit: one call plus its
// comment in checkQueuedMaintenanceWindowWatch. The event itself lives in
// app/event/index.ts and the flush it drives lives in triggers/providers/Trigger.ts.
// Bumped from 1625 when that emit moved into announceMaintenanceWindowOpened, called by
// whichever scan consumes the armed catch-up queue rather than only by the 60s poll. The
// decision of when to announce lives in runCronWatch in docker-cron-watch.ts; this method
// is the emit plus the warn that keeps a failed announce from failing the scan.
// Bumped from 1640 for the DR-106 controller-local ownership fix (one import + one call
// site in getContainers()); the id-tracking logic itself lives in
// controller-local-container-ids.ts.
// Bumped from 1646 for the DR-106 startup-seed fix (one import + one call site in
// init()); the seeding logic itself lives in seedControllerLocalEnumeration in
// controller-local-container-ids.ts.
// Bumped from 1651 for the deregistered-watcher guard on getContainers():
// an isWatcherDeregistered check (plus explanatory comment) around the
// recordControllerLocalEnumeration() call, so a getContainers() call that
// settles after deregisterComponent() can't resurrect a dead watcher's
// claim set.
// Bumped from 1657 for the DR-106 remote-auth-refresh + seed-timeout fix:
// init() now refreshes a remote watcher's OIDC auth headers before the
// startup seed runs, guarded by wouldRefreshRequireInteractiveOidcDeviceFlow(),
// and the seed's listContainers() call is bounded by
// CONTROLLER_LOCAL_SEED_TIMEOUT_MS; the seeding logic itself lives in
// seedControllerLocalEnumeration in controller-local-container-ids.ts.
// Bumped from 1730 for the concurrent-getContainers() generation-counter fix:
// a controllerLocalEnumerationGeneration field plus the guard (and
// explanatory comment) around the recordControllerLocalEnumeration() call in
// getContainers(), so an older concurrent call's listContainers() result
// can't overwrite a newer call's claim set.
// Bumped from 1748 for the DR-72 stale-scan fix: a scanGeneration field plus
// the guards (and explanatory comments) in watch(), watchContainer(), and
// deregisterComponent(), so a scan still processing containers when the
// watcher is torn down discards its results instead of emitting them. The
// per-container gate itself lives in container-processing.ts's isScanStale.
// Bumped from 1787 for the PR #1076 review-fix round: getContainers() takes
// an options.scanGeneration parameter and a guard around pruneOldContainers,
// watch() rechecks scanGeneration after each awaited report emission and
// again before the snapshot, and a cronRunGeneration field separates the
// isCronWatchInProgress reset from scanGeneration so an unrelated concurrent
// watch() (an AgentWatcher's direct delegate.watch()) can't leave it stuck.
// Bumped from 1834 for the Podman detection feature (roadmap 10.4): one
// import, the isPodman/podmanVersion fields (plus a one-line comment), and
// the detectPodmanCompatibility() call site in init(). Docker structurally
// satisfies the helper's watcher shape, so no adapter cast is needed here;
// the detection and compatibility-warning logic itself lives in
// podman-detection.ts.
// Bumped from 1837 for the ssh protocol (roadmap 15.3): the ssh* config
// fields and their Joi rules. The option building lives in
// docker-ssh-options.ts. Plus 3 lines for dd.tag.stops (1496), and 1 for the
// imgset tag.stops schema key the watcher used to reject.
// Plus 2 for the composedependencies setting (#1947).
// Bumped from 1871 for the targeted discovery-settle check (#1946): the pendingDiscoveriesOnly
// option on watch() and onlyContainerIds on getContainers() (no prune, no snapshot for a slice
// of the fleet), the settled-check that re-arms the timer, and the parked-request flag. The
// single-flight and id selection logic lives in docker-cron-watch.ts and container-init.ts.
// Bumped from 1913 for the volume browser helper reaper (roadmap 7.6): one import and one
// call site in init(). The reaper itself lives in volumes/helper.ts.
// Bumped from 1915 for the daemon registry mirrors: the registrymirrors option and its schema
// key, the DaemonRegistryMirrors field, and the mirror scope around findNewVersion and
// probeChannelManifest. Reading and refreshing the mirrors lives in docker-registry-mirrors.ts.
// Bumped from 1929 for unreadable Swarm services and incomplete scans: the failed-lookup map
// threaded through getEffectiveContainerLabels and getSwarmServiceLabels, the prune keep-set and
// diagnostics, and the incomplete mark in watch(). The label fallback lives in
// swarm-service-labels.ts and the mark in watchers/watch-outcome.ts. Plus 10 for marking a
// discovery-only scan as a subset and carrying the records a scan kept into the snapshot.
// Plus 3 for resyncRecreatedContainer, split out so a rollback refreshes the same way.
test('Docker watcher implementation should stay under 1970 lines', () => {
  const currentFile = fileURLToPath(import.meta.url);
  const dockerPath = path.resolve(path.dirname(currentFile), 'Docker.ts');
  const lineCount = fs.readFileSync(dockerPath, 'utf8').split('\n').length;

  expect(lineCount).toBeLessThanOrEqual(1970);
});
