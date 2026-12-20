"use client";

import Image from "next/image";
import { useEffect, useRef } from "react";

function positionMascot(
  slot: HTMLDivElement,
  whale: HTMLImageElement,
  logo: HTMLImageElement,
  reduce: boolean,
) {
  const from = slot.getBoundingClientRect();
  const to = logo.getBoundingClientRect();
  const distance = Math.max(1, from.top + window.scrollY - to.top);
  const progress = Math.min(1, Math.max(0, window.scrollY / distance));
  const docked = progress === 1 || reduce;
  logo.style.opacity = docked ? "" : "0";
  whale.style.visibility = docked && !reduce ? "hidden" : "";
  if (docked || progress === 0) {
    whale.style.transform = "";
    return;
  }
  const x = to.left + to.width / 2 - from.left - from.width / 2;
  const y = to.top + to.height / 2 - from.top - from.height / 2;
  const scale = 1 - progress * (1 - to.width / whale.offsetWidth);
  whale.style.transform = `translate(${x * progress}px, ${y * progress}px) scale(${scale})`;
}

export function HeroMascot() {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const slot = host.current;
    const whale = slot?.querySelector("img");
    const logo = document.querySelector<HTMLImageElement>(".website-header .website-brand img");
    if (!slot || !whale || !logo) return;

    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    const paint = () => {
      frame = 0;
      positionMascot(slot, whale, logo, motion.matches);
    };
    function schedule() {
      if (!frame) frame = requestAnimationFrame(paint);
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(slot);
    observer.observe(logo);
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    motion.addEventListener("change", schedule);
    paint();
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      motion.removeEventListener("change", schedule);
      cancelAnimationFrame(frame);
      logo.style.opacity = "";
    };
  }, []);

  return (
    <div className="website-hero-mascot" ref={host}>
      <Image
        src="/whale.webp"
        alt="Drydock mascot, a blue toy whale"
        width={800}
        height={533}
        priority
      />
    </div>
  );
}
