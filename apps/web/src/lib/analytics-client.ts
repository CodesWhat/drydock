import {
  type AnalyticsEnvironment,
  canonicalizePathname,
  createBeforeSend,
  getAnalyticsConfig,
  getSurface,
  isAllowedCta,
  isTestVisit,
  POSTHOG_API_HOST,
  POSTHOG_UI_HOST,
  PRODUCTION_ORIGIN,
} from "./analytics-contract.ts";

type AnalyticsProperties = Record<string, unknown>;

type PostHogClient = {
  init: (token: string, options: PostHogOptions) => unknown;
  capture: (event: string, properties: AnalyticsProperties) => unknown;
};

type PostHogOptions = {
  api_host: typeof POSTHOG_API_HOST;
  ui_host: typeof POSTHOG_UI_HOST;
  autocapture: false;
  rageclick: false;
  capture_pageview: false;
  capture_pageleave: true;
  disable_session_recording: true;
  capture_heatmaps: false;
  capture_dead_clicks: false;
  capture_exceptions: false;
  disable_surveys: true;
  disable_surveys_automatic_display: true;
  disable_product_tours: true;
  disable_web_experiments: true;
  advanced_disable_flags: true;
  person_profiles: "never";
  cookieless_mode: "always";
  persistence: "memory";
  disable_persistence: true;
  respect_dnt: true;
  save_referrer: true;
  save_campaign_params: false;
  disable_capture_url_hashes: true;
  disable_scroll_properties: true;
  mask_all_element_attributes: true;
  mask_all_text: true;
  capture_performance: {
    network_timing: false;
    web_vitals: true;
    web_vitals_allowed_metrics: ["CLS", "FCP", "INP", "LCP"];
    web_vitals_attribution: false;
  };
  before_send: ReturnType<typeof createBeforeSend>;
};

type PrivacySignalSource = {
  doNotTrack?: unknown;
  msDoNotTrack?: unknown;
  globalPrivacyControl?: unknown;
};

// Do Not Track and Global Privacy Control both opt the visitor out. posthog-js
// 1.449.2 ignores respect_dnt in cookieless_mode "always", so we check the
// signals ourselves. Older browsers expose DNT on window or as msDoNotTrack.
export function hasPrivacySignal(
  nav: PrivacySignalSource | null | undefined,
  win?: { doNotTrack?: unknown } | null,
): boolean {
  if (nav?.globalPrivacyControl === true) return true;
  return nav?.doNotTrack === "1" || nav?.msDoNotTrack === "1" || win?.doNotTrack === "1";
}

export function readPrivacySignal(): boolean {
  return hasPrivacySignal(
    typeof navigator === "undefined" ? null : (navigator as PrivacySignalSource),
    typeof window === "undefined" ? null : (window as { doNotTrack?: unknown }),
  );
}

type QueuedCapture = [event: string, properties: AnalyticsProperties];

type AnalyticsRuntimeOptions = {
  env: AnalyticsEnvironment;
  routes: ReadonlySet<string>;
  hasPrivacySignal: () => boolean;
  loadPostHog: () => Promise<PostHogClient>;
  readSearch?: () => string;
};

export function createPostHogOptions(
  token: string,
  routes: ReadonlySet<string>,
  privacySignalSet: () => boolean = readPrivacySignal,
  testVisit = false,
): PostHogOptions {
  const sanitize = createBeforeSend(token, routes, testVisit);
  return {
    api_host: POSTHOG_API_HOST,
    ui_host: POSTHOG_UI_HOST,
    autocapture: false,
    rageclick: false,
    capture_pageview: false,
    capture_pageleave: true,
    disable_session_recording: true,
    capture_heatmaps: false,
    capture_dead_clicks: false,
    capture_exceptions: false,
    disable_surveys: true,
    disable_surveys_automatic_display: true,
    disable_product_tours: true,
    disable_web_experiments: true,
    advanced_disable_flags: true,
    person_profiles: "never",
    cookieless_mode: "always",
    persistence: "memory",
    disable_persistence: true,
    respect_dnt: true,
    save_referrer: true,
    save_campaign_params: false,
    disable_capture_url_hashes: true,
    disable_scroll_properties: true,
    mask_all_element_attributes: true,
    mask_all_text: true,
    capture_performance: {
      network_timing: false,
      web_vitals: true,
      web_vitals_allowed_metrics: ["CLS", "FCP", "INP", "LCP"],
      web_vitals_attribution: false,
    },
    // Second line of defence: drop everything if the signal appears after init.
    before_send: (input) => (privacySignalSet() ? null : sanitize(input)),
  };
}

function readLocationSearch(): string {
  return typeof window === "undefined" ? "" : (window.location?.search ?? "");
}

export function createAnalyticsRuntime({
  env,
  routes,
  hasPrivacySignal: privacySignalSet,
  loadPostHog,
  readSearch = readLocationSearch,
}: AnalyticsRuntimeOptions) {
  // Read once and kept in memory only: client-side navigation drops the query.
  const testVisit = isTestVisit(readSearch());
  let state: "idle" | "loading" | "ready" | "disabled" = "idle";
  let client: PostHogClient | null = null;
  let initialization: Promise<void> | null = null;
  const queue: QueuedCapture[] = [];

  function dispatch(event: string, properties: AnalyticsProperties) {
    if (privacySignalSet()) {
      queue.length = 0;
      return;
    }
    if (state === "ready" && client !== null) {
      client.capture(event, properties);
    } else if (state === "loading") {
      queue.push([event, properties]);
    }
  }

  function capturePageview(rawPathname: unknown) {
    const path = canonicalizePathname(rawPathname, routes);
    dispatch("$pageview", {
      path,
      surface: getSurface(rawPathname),
      $current_url: `${PRODUCTION_ORIGIN}${path}`,
    });
  }

  function captureCta(rawPathname: unknown, ctaId: unknown, placement: unknown) {
    const surface = getSurface(rawPathname);
    if (!isAllowedCta(surface, ctaId, placement)) {
      return;
    }
    dispatch("cta activated", {
      path: canonicalizePathname(rawPathname, routes),
      surface,
      cta_id: ctaId,
      placement,
    });
  }

  function initialize(): Promise<void> {
    if (initialization !== null) {
      return initialization;
    }

    const config = getAnalyticsConfig(env);
    if (config === null || privacySignalSet()) {
      state = "disabled";
      initialization = Promise.resolve();
      return initialization;
    }

    state = "loading";
    initialization = loadPostHog()
      .then((loadedClient) => {
        loadedClient.init(
          config.token,
          createPostHogOptions(config.token, routes, privacySignalSet, testVisit),
        );
        client = loadedClient;
        state = "ready";
        for (const [event, properties] of queue.splice(0)) {
          if (!privacySignalSet()) client.capture(event, properties);
        }
      })
      .catch(() => {
        queue.length = 0;
        state = "disabled";
        client = null;
      });

    return initialization;
  }

  return {
    initialize,
    capturePageview,
    captureCta,
  };
}
