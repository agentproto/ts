/**
 * Zod schema and documented config keys of `apps.dataBinds`, the operator-only
 * mapping from an app's declared storage binds to host placements.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "../config/config-schema.js"

export const appDataBindsSchema = z.record(z.string(), z.object({
  bindings: z.record(z.string(), z.union([
    z.object({ kind: z.enum(["files", "sqlite"]), path: z.string().min(1) }).strict(),
    z.object({ kind: z.literal("postgres"), secret: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/) }).strict(),
  ])),
  tools: z.record(z.string(), z.array(z.string())).optional(),
}).strict())

export const APP_DATA_BINDS_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "apps.dataBinds.*.bindings.*",
    schema: z.unknown(),
    apply: "restart",
    writable: false,
    section: "advanced",
    label: "App storage binding",
    help:
      "Host placement of one storage bind an app declares (data.binds): { kind: files|sqlite, path } relative to " +
      "the app's data dir, or { kind: postgres, secret } naming a stored app secret. Operator-only: hand-edit " +
      "this file, then restart the daemon; config_set never writes it. Changing an installed mapping is refused " +
      "until the app is uninstalled and installed again.",
    default: "",
  },
  {
    path: "apps.dataBinds.*.tools.*",
    schema: z.array(z.string()),
    apply: "restart",
    writable: false,
    section: "advanced",
    label: "App storage binding tool grants",
    help:
      "Bind names an app's bundled tool (key) may receive as host-resolved references. Operator-only: " +
      "hand-edit this file, then restart the daemon; no grant means the tool receives no binding.",
    default: "",
  },
]
