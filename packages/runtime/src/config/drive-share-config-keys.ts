import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

export const DRIVE_SHARE_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "mcp.driveShare.importId",
    schema: z.string().min(1),
    apply: "hot",
    writable: false,
    section: "advanced",
    label: "Drive share relay import",
    help: "Id of the official Google Drive HTTP import that the share_file relay is bound to. share_file on that import runs only through the relay; set it together with mcp.driveShare.endpoint. Owner-only: an agent session cannot change it.",
  },
  {
    path: "mcp.driveShare.endpoint",
    schema: z.literal("https://drivemcp.googleapis.com/mcp/v1"),
    apply: "hot",
    writable: false,
    section: "advanced",
    label: "Drive share relay endpoint",
    help: "Endpoint of the bound import. Only https://drivemcp.googleapis.com/mcp/v1 is accepted; set it together with mcp.driveShare.importId. Owner-only: an agent session cannot change it.",
  },
]
