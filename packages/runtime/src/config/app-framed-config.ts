/**
 * The `apps.framed` setting: installed apps whose screen runs in a sandboxed frame (`apps/framed/settings.ts`). The value schema accepts
 * anything: a wrong value must reach `readFramedSetting`, which names it, instead of being refused when the file is loaded.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

/** Validated by `readFramedSetting`, never by the configuration schema. */
export const appsFramedValueSchema = z.unknown()

export const APPS_FRAMED_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "apps.framed",
    schema: appsFramedValueSchema,
    apply: "restart",
    writable: false,
    section: "advanced",
    label: "Apps whose screen runs in a sandboxed frame",
    help:
      "List of installed app ids whose screen, at its usual address, runs in a sandboxed frame with an opaque origin. " +
      "The frame calls the daemon only through the app's own tools; browser storage, relative asset files and owner openings are not available to it. " +
      "Operator-only: hand-edit this file, then restart the daemon; config_set never writes it. Empty or absent: no app is framed. " +
      "A value that is not a list of app ids is not refused at load: the daemon starts and the screens of installed apps answer 503 naming this setting, except on the own host of an app listed in `apps.isolated`.",
    default: [],
  },
]
