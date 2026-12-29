import Link from "next/link";
import { CtaButtons } from "@/components/cta-buttons";
import { HeroMascot } from "@/components/hero-mascot";
import { DOCS_ROOT, SITE_CONFIG, STABLE_DOCS_ROOT } from "@/lib/site-config";

export function Hero() {
  return (
    <section className="website-hero" aria-labelledby="hero-heading">
      <div className="website-wrap">
        <div className="website-hero-grid">
          <div>
            <h1 id="hero-heading" className="website-display">
              Review Docker updates <span>before they run.</span>
            </h1>
            <p className="website-lede">
              See which containers are out of date, check vulnerabilities and approve changes. Back
              up the running image so you can roll back.
            </p>
            <div className="website-version">
              <Link href={`${STABLE_DOCS_ROOT}/quickstart`}>
                Install stable v{SITE_CONFIG.stableVersion}
              </Link>
              {SITE_CONFIG.version.includes("-rc.") ? (
                <Link href={`${DOCS_ROOT}/quickstart`}>Test v{SITE_CONFIG.version}</Link>
              ) : null}
            </div>
            <CtaButtons align="start" placement="hero" />
          </div>
          <HeroMascot />
        </div>
      </div>
    </section>
  );
}
