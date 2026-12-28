/** Auto-heal Docker labels. */

/** Opt a container in (true) or out (false) of auto-heal. */
export const ddAutoheal = 'dd.autoheal';

/** Wait after going unhealthy before a restart (e.g. 30s, 2m, 1h). */
export const ddAutohealDelay = 'dd.autoheal.delay';

/** Restarts per unhealthy episode before giving up (0-100). */
export const ddAutohealMaxRetries = 'dd.autoheal.max-retries';

/** Minimum time between restarts (e.g. 5m). */
export const ddAutohealCooldown = 'dd.autoheal.cooldown';
