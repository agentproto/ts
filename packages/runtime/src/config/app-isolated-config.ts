/**
 * The `apps.isolated` setting: the apps served on an origin of their own (`apps/isolated/settings.ts`). Its own key list, so that the
 * registry file does not grow. The value schema accepts anything: a wrong value must reach `readIsolationSetting`, which names it
 * (and closes the apps' pages and tool routes with a 503), instead of being refused when the file is loaded.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

/** Validated by `readIsolationSetting`, never by the configuration schema. */
export const appsIsolatedValueSchema = z.unknown()

export const APPS_ISOLATED_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "apps.isolated",
    schema: appsIsolatedValueSchema,
    apply: "restart",
    writable: false,
    section: "advanced",
    label: "Apps served on their own origin",
    help:
      "List of app ids that are each served on a host of their own, <name>-<8 hex>.localhost:<port>. " +
      "Operator-only: hand-edit this file, then restart the daemon; config_set never writes it. " +
      "Empty or absent: no app is served this way. A value that is not a list of app ids is not refused at load: " +
      "the daemon starts, the pages and tool routes of apps answer 503 naming this setting, and daemon_health reports it.",
    default: [],
  },
]
