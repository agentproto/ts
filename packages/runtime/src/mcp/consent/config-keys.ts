import { z } from "zod"

import type { ConfigKeyEntry } from "../../config/config-schema.js"

export const MCP_CONSENT_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "approvals.mcpImportProposals",
    schema: z.boolean(),
    apply: "hot",
    writable: false,
    section: "daemon",
    label: "MCP import proposals",
    help:
      "Accept POST /mcps/imports/propose and POST /mcps/imports/commit: a proposed MCP server is shown in full on a personal Telegram card to the single declared owner (approvals.humanTelegramIds, native cards on). " +
      "Nothing is saved, started or contacted by a proposal; approving a card lets the caller that proposed it commit one import, once, after re-listing the server's tools. Default false. Owner-only: an agent session cannot turn it on.",
    default: false,
  },
]
