// Cells for the /compare matrix and the home table, so the two can't disagree.
// The tool pages say the same in words; scripts/comparison-cells.test.mjs checks them.
// Compared 2026-12-29. Portainer is judged on Community Edition, LTS.

export type Cell = "yes" | "partial" | "no";

export type FeatureKey =
  | "webui"
  | "notifications"
  | "autoupdate"
  | "rollback"
  | "vulnscan"
  | "multiregistry"
  | "agents"
  | "maintained"
  | "opensource";

export const COMPARISON_CELLS = {
  drydock: {
    webui: "yes",
    notifications: "yes",
    autoupdate: "yes",
    rollback: "yes",
    vulnscan: "yes",
    multiregistry: "yes",
    agents: "yes",
    maintained: "yes",
    opensource: "yes",
  },
  arcane: {
    webui: "yes",
    notifications: "yes",
    autoupdate: "yes",
    rollback: "partial",
    vulnscan: "yes",
    multiregistry: "partial",
    agents: "yes",
    maintained: "yes",
    opensource: "yes",
  },
  portainer: {
    webui: "yes",
    notifications: "partial",
    autoupdate: "partial",
    rollback: "partial",
    vulnscan: "partial",
    multiregistry: "partial",
    agents: "yes",
    maintained: "yes",
    opensource: "partial",
  },
  komodo: {
    webui: "yes",
    notifications: "partial",
    autoupdate: "yes",
    rollback: "no",
    vulnscan: "no",
    multiregistry: "partial",
    agents: "yes",
    maintained: "yes",
    opensource: "yes",
  },
  diun: {
    webui: "no",
    notifications: "yes",
    autoupdate: "no",
    rollback: "no",
    vulnscan: "no",
    multiregistry: "partial",
    agents: "no",
    maintained: "yes",
    opensource: "yes",
  },
  dockge: {
    webui: "yes",
    notifications: "no",
    autoupdate: "no",
    rollback: "no",
    vulnscan: "no",
    multiregistry: "no",
    agents: "partial",
    maintained: "partial",
    opensource: "yes",
  },
  dockhand: {
    webui: "yes",
    notifications: "yes",
    autoupdate: "yes",
    rollback: "partial",
    vulnscan: "yes",
    multiregistry: "partial",
    agents: "yes",
    maintained: "yes",
    opensource: "partial",
  },
  dozzle: {
    webui: "yes",
    notifications: "partial",
    autoupdate: "yes",
    rollback: "yes",
    vulnscan: "no",
    multiregistry: "partial",
    agents: "yes",
    maintained: "yes",
    opensource: "yes",
  },
  wud: {
    webui: "yes",
    notifications: "yes",
    autoupdate: "yes",
    rollback: "yes",
    vulnscan: "no",
    multiregistry: "yes",
    agents: "partial",
    maintained: "yes",
    opensource: "yes",
  },
  watchtower: {
    webui: "no",
    notifications: "yes",
    autoupdate: "yes",
    rollback: "no",
    vulnscan: "no",
    multiregistry: "partial",
    agents: "partial",
    maintained: "no",
    opensource: "yes",
  },
  ouroboros: {
    webui: "no",
    notifications: "yes",
    autoupdate: "yes",
    rollback: "no",
    vulnscan: "no",
    multiregistry: "partial",
    agents: "partial",
    maintained: "no",
    opensource: "yes",
  },
} satisfies Record<string, Record<FeatureKey, Cell>>;
