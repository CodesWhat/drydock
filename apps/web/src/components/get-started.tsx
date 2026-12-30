"use client";

import { ShieldCheck, Terminal, TriangleAlert, Zap } from "lucide-react";
import { usePathname } from "next/navigation";
import { useRef, useState } from "react";
import { ScrollRegion } from "@/components/scroll-region";
import { SectionHeading } from "@/components/section-heading";
import { TrackedLink } from "@/components/tracked-link";
import { captureCta } from "@/lib/analytics";
import { isInstallCopy } from "@/lib/analytics-contract";
import { DOCS_ROOT, SITE_CONFIG } from "@/lib/site-config";

type Preset = "quick" | "secure";

const PRESETS: { id: Preset; label: string; icon: typeof Zap }[] = [
  { id: "quick", label: "Quick", icon: Zap },
  { id: "secure", label: "Secure", icon: ShieldCheck },
];

/** Shared dark code-card chrome, matching DockerRunSnippet. */
function CodeCard({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-[4px] border border-[var(--dd-border-strong)] website-install-code">
      <div className="px-6 pt-5">
        <div className="mb-3 flex items-center gap-2 text-[var(--tx-sec)]">
          <Terminal className="h-4 w-4" />
          <span className="font-mono text-xs font-medium uppercase tracking-wider">{label}</span>
        </div>
        <ScrollRegion
          as="pre"
          className="overflow-x-auto pb-6 text-sm leading-relaxed"
          label={label}
        >
          {children}
        </ScrollRegion>
      </div>
    </div>
  );
}

function QuickSnippet() {
  return (
    <CodeCard label="Quick start · docker run">
      <code className="text-[#abb2bf]">
        <span className="select-none text-[#8f97a8]">$ </span>
        <span className="text-[#98c379]">docker run</span> -d \{"\n"}
        {"  "}--name drydock \{"\n"}
        {"  "}-v /var/run/docker.sock:/var/run/docker.sock \{"\n"}
        {"  "}-v drydock-store:/store \{"\n"}
        {"  "}-e DD_ANONYMOUS_AUTH_CONFIRM=true \{"\n"}
        {"  "}-p 3000:3000 \{"\n"}
        {"  "}
        {SITE_CONFIG.dockerImage}
      </code>
    </CodeCard>
  );
}

function SecureSnippet() {
  // Light YAML coloring: keys in sky, image/string values in lime, comments muted.
  const key = "text-sky-300";
  const val = "text-[#98c379]";
  const com = "text-[#8f97a8]";
  return (
    <CodeCard label="Hardened · compose.yml">
      <code className="text-[#abb2bf]">
        <span className={com}># sockguard holds the Docker socket, Drydock talks to sockguard</span>
        {"\n"}
        <span className={key}>services</span>:{"\n"}
        {"  "}
        <span className={key}>sockguard</span>:{"\n"}
        {"    "}
        <span className={key}>image</span>: <span className={val}>codeswhat/sockguard</span>
        {"\n"}
        {"    "}
        <span className={key}>restart</span>: unless-stopped{"\n"}
        {"    "}
        <span className={key}>group_add</span>:{"\n"}
        {"      "}
        <span className={com}>
          # export DOCKER_SOCK_GID=$(stat -c &apos;%g&apos; /var/run/docker.sock)
        </span>
        {"\n"}
        {"      "}- {'"${DOCKER_SOCK_GID:?set to the GID of /var/run/docker.sock}"'}
        {"\n"}
        {"    "}
        <span className={key}>volumes</span>:{"\n"}
        {"      "}- /var/run/docker.sock:/var/run/docker.sock:
        <span className={val}>ro</span>
        {"  "}
        <span className={com}># read-only</span>
        {"\n"}
        {"      "}
        <span className={com}># save sockguard&apos;s drydock.yaml preset as ./sockguard.yaml</span>
        {"\n"}
        {"      "}- ./sockguard.yaml:/etc/sockguard/sockguard.yaml:<span className={val}>ro</span>
        {"\n"}
        {"    "}
        <span className={key}>environment</span>:{"\n"}
        {"      "}
        <span className={com}>
          # plain TCP on the private network only, don&apos;t publish 2375
        </span>
        {"\n"}
        {"      "}- SOCKGUARD_LISTEN_ADDRESS=:2375{"\n"}
        {"      "}- SOCKGUARD_LISTEN_INSECURE_ALLOW_PLAIN_TCP=true{"\n"}
        {"      "}- SOCKGUARD_LISTEN_INSECURE_ALLOW_UNAUTHENTICATED_CLIENTS=true{"\n"}
        {"\n"}
        {"  "}
        <span className={key}>drydock</span>:{"\n"}
        {"    "}
        <span className={key}>image</span>: <span className={val}>{SITE_CONFIG.dockerImage}</span>
        {"\n"}
        {"    "}
        <span className={key}>restart</span>: unless-stopped{"\n"}
        {"    "}
        <span className={key}>depends_on</span>: [sockguard]{"\n"}
        {"    "}
        <span className={key}>ports</span>: [<span className={val}>&quot;3000:3000&quot;</span>]
        {"\n"}
        {"    "}
        <span className={key}>volumes</span>:{"\n"}
        {"      "}- drydock-store:/store{"\n"}
        {"    "}
        <span className={key}>environment</span>:{"\n"}
        {"      "}
        <span className={com}># no docker.sock here, the watcher goes through sockguard</span>
        {"\n"}
        {"      "}- DD_WATCHER_LOCAL_HOST=sockguard{"\n"}
        {"      "}- DD_WATCHER_LOCAL_PORT=2375{"\n"}
        {"      "}- DD_AUTH_BASIC_ADMIN_USER=admin{"\n"}
        {"      "}
        <span className={com}>
          # double each $ in the hash as $$ so Compose does not interpolate it
        </span>
        {"\n"}
        {"      "}- DD_AUTH_BASIC_ADMIN_HASH=&lt;paste-argon2id-hash&gt;{"\n"}
        {"\n"}
        <span className={key}>volumes</span>:{"\n"}
        {"  "}
        <span className={key}>drydock-store</span>:
      </code>
    </CodeCard>
  );
}

export function GetStarted() {
  const [preset, setPreset] = useState<Preset>("quick");
  const pathname = usePathname();
  const copiedInstalls = useRef(new Set<Preset>());

  const activatePreset = (id: Preset) => {
    setPreset(id);
    document.getElementById(`tab-${id}`)?.focus();
    if (id !== preset) captureCta(pathname, "install_tab", "get_started");
  };

  const reportInstallCopy = () => {
    if (copiedInstalls.current.has(preset)) return;
    if (!isInstallCopy(window.getSelection()?.toString(), SITE_CONFIG.dockerImage)) return;
    copiedInstalls.current.add(preset);
    captureCta(pathname, `install_${preset}`, "get_started");
  };

  return (
    <section id="get-started" className="website-section website-section--compact">
      <div className="website-wrap">
        <SectionHeading
          title="Try it in one command"
          subtitle="The quick start turns auth off for a local look (DD_ANONYMOUS_AUTH_CONFIRM=true). With no auth setting at all, Drydock refuses requests on purpose. The hardened compose file is the one to run."
          align="right"
        />

        {/* Segmented Quick / Secure toggle */}
        <div className="mb-5 flex justify-start">
          <div
            role="tablist"
            aria-label="Install preset"
            className="inline-flex gap-1 rounded-[4px] border border-[var(--dd-border-strong)] bg-[var(--dd-bg-card)] p-1"
            onKeyDown={(e) => {
              const currentIndex = PRESETS.findIndex((p) => p.id === preset);
              if (e.key === "ArrowRight") {
                e.preventDefault();
                activatePreset(PRESETS[(currentIndex + 1) % PRESETS.length].id);
              } else if (e.key === "ArrowLeft") {
                e.preventDefault();
                activatePreset(PRESETS[(currentIndex - 1 + PRESETS.length) % PRESETS.length].id);
              } else if (e.key === "Home") {
                e.preventDefault();
                activatePreset(PRESETS[0].id);
              } else if (e.key === "End") {
                e.preventDefault();
                activatePreset(PRESETS[PRESETS.length - 1].id);
              }
            }}
          >
            {PRESETS.map(({ id, label, icon: Icon }) => {
              const active = preset === id;
              return (
                <button
                  key={id}
                  id={`tab-${id}`}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls="preset-panel"
                  tabIndex={active ? 0 : -1}
                  onClick={() => activatePreset(id)}
                  className={[
                    "flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-sm font-medium transition-colors",
                    active
                      ? "bg-[var(--dd-primary)] text-[var(--dd-primary-fg)]"
                      : "text-[var(--tx-sec)] hover:text-[var(--dd-text)] dark:text-[var(--tx-sec)] dark:hover:text-[var(--tx-sec)]",
                  ].join(" ")}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <div
          role="tabpanel"
          id="preset-panel"
          aria-labelledby={`tab-${preset}`}
          className="max-w-[880px]"
        >
          <div onCopy={reportInstallCopy}>
            {preset === "quick" ? <QuickSnippet /> : <SecureSnippet />}
          </div>

          {/* Contextual note under the snippet */}
          <div className="mt-4 flex items-start justify-start gap-2 text-sm">
            {preset === "quick" ? (
              <p className="text-[var(--tx-sec)] dark:text-[var(--tx-sec)]">
                <span className="website-headsup">
                  <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Heads up
                </span>
                Mounts the Docker socket directly and runs with anonymous auth. Fine for a local
                try, not for production.
              </p>
            ) : (
              <p className="flex items-center gap-2 text-[var(--tx-sec)] dark:text-[var(--tx-sec)]">
                <ShieldCheck
                  className="h-4 w-4 shrink-0 text-[var(--dd-success)]"
                  aria-hidden="true"
                />
                Drydock never touches the raw socket.{" "}
                <TrackedLink
                  href={`${DOCS_ROOT}/guides/security`}
                  ctaId="docs_security"
                  placement="get_started"
                  className="font-medium text-[var(--dd-text)] underline-offset-4 hover:underline dark:text-[var(--dd-text)]"
                >
                  Hardening guide
                </TrackedLink>
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
