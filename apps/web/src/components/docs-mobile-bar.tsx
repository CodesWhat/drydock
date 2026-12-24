"use client";

import { SidebarTrigger, useSidebar } from "fumadocs-ui/components/sidebar/base";
import { PanelRightOpen } from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";

// The phone-only docs bar. Fumadocs' own navbar is replaced by our SiteHeader, and that
// navbar held the only trigger for the page tree and version picker drawer.
export function DocsMobileBar() {
  const { open, setOpen, mode } = useSidebar();
  const pathname = usePathname();
  const button = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);

  // Fumadocs keeps the drawer open when the version picker navigates.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the pathname change is the trigger
  useEffect(() => {
    setOpen(false);
  }, [pathname, setOpen]);

  useEffect(() => {
    if (mode !== "drawer") return;
    const drawer = document.getElementById("nd-sidebar-mobile");
    if (open) {
      wasOpen.current = true;
      // The drawer is still hidden in this commit; it shows on the next frame.
      const frame = requestAnimationFrame(() => {
        drawer
          ?.querySelector<HTMLElement>('[aria-controls="nd-sidebar-mobile"]')
          ?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    }
    if (wasOpen.current) {
      wasOpen.current = false;
      const focused = document.activeElement;
      // WebKit doesn't focus a clicked button, so focus can also be sitting on the body.
      if (focused === document.body || drawer?.contains(focused)) {
        button.current?.focus({ preventScroll: true });
      }
    }
  }, [open, mode]);

  return (
    <div className="website-docs-bar [grid-area:header] sticky top-(--fd-docs-row-1) z-30 flex h-(--fd-header-height) items-center px-4 md:hidden max-md:layout:[--fd-header-height:--spacing(14)]">
      {/* aria-label is cleared so the accessible name is the visible text. */}
      <SidebarTrigger ref={button} aria-label={undefined}>
        <PanelRightOpen size={16} aria-hidden="true" />
        Docs pages
      </SidebarTrigger>
    </div>
  );
}
