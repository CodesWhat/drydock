"use client";

import { useEffect } from "react";

export function ChangelogAnchorRedirect({
  destinations,
}: {
  destinations: Record<string, string[]>;
}) {
  useEffect(() => {
    function redirectArchivedHeading() {
      const { hash, search } = window.location;
      if (!hash) return;

      let id: string;
      try {
        id = decodeURIComponent(hash.slice(1));
      } catch {
        return;
      }
      if (document.getElementById(id)) return;

      const destination = Object.keys(destinations).find((path) => destinations[path].includes(id));
      if (destination) window.location.replace(`${destination}${search}${hash}`);
    }

    redirectArchivedHeading();
    window.addEventListener("hashchange", redirectArchivedHeading);
    return () => window.removeEventListener("hashchange", redirectArchivedHeading);
  }, [destinations]);

  return null;
}
