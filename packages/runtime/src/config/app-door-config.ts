/**
 * The `apps.door` setting. The value schema accepts anything, like the one of `apps.isolated`: a wrong value must reach
 * `readDoorSetting`, which says so and reads it as on, instead of being refused when the file is loaded.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

/** Read by `readDoorSetting`, never judged by the configuration schema. */
export const appsDoorValueSchema = z.unknown()

export const APPS_DOOR_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "apps.door",
    schema: appsDoorValueSchema,
    apply: "restart",
    writable: false,
    section: "advanced",
    label: "App sessions reach the daemon by an access of their own",
    help:
      "true: each session of an app gets an access to the daemon of its own, with a short list of tools, and the other network " +
      "addresses of this machine are closed to it. A start that names a model server of this machine (Ollama) is refused; an agent that " +
      "assumes one without naming it starts, then fails to reach it. A session that cannot be started this way is refused, with the reason. " +
      "Operator-only: hand-edit this file, then restart the daemon; config_set never writes it. " +
      "Absent or false (default): nothing changes. Any other value is read as true, with a warning in the daemon's log.",
    default: false,
  },
]
