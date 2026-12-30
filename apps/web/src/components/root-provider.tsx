"use client";

import { RootProvider as FumadocsRootProvider } from "fumadocs-ui/provider/next";
import type { ComponentProps } from "react";
import { DocsSearchDialog } from "@/components/docs-search-dialog";

type FumadocsRootProviderProps = ComponentProps<typeof FumadocsRootProvider>;

const SEARCH_FAILED = "Search failed. Try again.";
const translations = {
  "Search failed(search dialog)": SEARCH_FAILED,
  "Search failed, showing results for {query}(search dialog)": SEARCH_FAILED,
};

/**
 * Thin wrapper around fumadocs-ui's RootProvider that always scopes the
 * site's single search dialog (opened by the header's search button and by
 * the Cmd/Ctrl+K hotkey — both routed through fumadocs' search context) to
 * the current docs version. See docs-search-dialog.tsx for why.
 *
 * A dedicated wrapper, rather than passing `search` directly at the call
 * site in layout.tsx, keeps `<RootProvider>` there prop-free.
 */
export function RootProvider({ children, ...props }: FumadocsRootProviderProps) {
  return (
    <FumadocsRootProvider
      {...props}
      i18n={{ translations }}
      search={{ SearchDialog: DocsSearchDialog }}
    >
      {children}
    </FumadocsRootProvider>
  );
}
