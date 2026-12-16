import { normalizeRegistryMirrors, redactMirrorUrl } from '../../../registries/registry-mirrors.js';
import { getErrorMessage } from '../../../util/error.js';

const REGISTRY_MIRRORS_REFRESH_MS = 60 * 60 * 1000;
const REGISTRY_MIRRORS_RETRY_MS = 5 * 60 * 1000;

interface DaemonRegistryMirrorsHost {
  /** The `registrymirrors` watcher option; only an explicit false turns mirrors off. */
  isEnabled: () => boolean;
  readInfo: () => Promise<unknown>;
  getLog: () => { info: (message: string) => void; debug: (message: string) => void };
}

/**
 * The daemon's `registry-mirrors` (docker info `RegistryConfig.Mirrors`), normalized. Read at
 * init and re-read at most once an hour, on the next lookup. A failed read keeps the last known
 * list and is retried after five minutes; it never fails a scan or init.
 */
export class DaemonRegistryMirrors {
  private mirrors: string[] = [];
  private checkedAt = 0;
  private inflight?: Promise<void>;

  constructor(private readonly host: DaemonRegistryMirrorsHost) {}

  /** The mirrors the next lookups may use: none when the option is off. */
  async getActive(): Promise<string[]> {
    if (!this.host.isEnabled()) {
      return [];
    }
    if (Date.now() - this.checkedAt >= REGISTRY_MIRRORS_REFRESH_MS) {
      await this.refresh();
    }
    return this.mirrors;
  }

  async refresh(): Promise<void> {
    if (!this.host.isEnabled()) {
      return;
    }
    // Lookups run concurrently; they share one read.
    this.inflight ??= this.read().finally(() => {
      this.inflight = undefined;
    });
    await this.inflight;
  }

  private async read(): Promise<void> {
    try {
      const info = await this.host.readInfo();
      const configured = (info as { RegistryConfig?: { Mirrors?: unknown } } | undefined)
        ?.RegistryConfig?.Mirrors;
      this.mirrors = normalizeRegistryMirrors(configured);
      this.checkedAt = Date.now();
      if (this.mirrors.length > 0) {
        this.host
          .getLog()
          .info(
            `Using the daemon's registry mirrors for Docker Hub lookups (${this.mirrors.map(redactMirrorUrl).join(', ')})`,
          );
      }
    } catch (e: unknown) {
      this.checkedAt = Date.now() - (REGISTRY_MIRRORS_REFRESH_MS - REGISTRY_MIRRORS_RETRY_MS);
      this.host
        .getLog()
        .debug(`Unable to read the daemon's registry mirrors (${getErrorMessage(e)})`);
    }
  }
}
