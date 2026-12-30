/**
 * The `apps.ownerOpening` setting: who may open an app's screen from a messaging client (`apps/owner-opening/settings.ts`).
 * Its own key list, like `apps.isolated`. The value schema accepts anything: a wrong value must reach `readOwnerOpeningSetting`, which
 * closes the opening, instead of being refused when the file is loaded.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

/** Read by `readOwnerOpeningSetting`, never judged by the configuration schema. */
export const appsOwnerOpeningValueSchema = z.unknown()

export const APPS_OWNER_OPENING_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "apps.ownerOpening",
    schema: appsOwnerOpeningValueSchema,
    apply: "hot",
    writable: false,
    section: "advanced",
    label: "Owner opening of apps from a messaging client",
    help:
      'Object { enabled, telegramIds, telegramBotIds, closedApps, launcher, importedOpen, buttonEpoch }. When enabled is true, an account listed in telegramIds (digits) that opens ' +
      "an installed app from the Telegram bot named in telegramBotIds (digits, not secret) reaches that app's screen: its reads, plus the small writes the app opens itself with ui.remote.open; " +
      "closedApps lists app ids that are never opened this way. Off by default: absent, enabled not true or an empty list refuses every opening. " +
      "The session link and imported tools need a key opened from the host's own button; raising buttonEpoch (a whole number, default 0) withdraws every button value made before. " +
      "importedOpen is the owner's explicit agreement for imported tools, by app id: { \"<appId>\": { alias, tools: [exact tool names] } }; no wildcard, no prefix; absent = every imported tool stays closed, and an app's manifest can only remove from it (ui.remote.close). Never list a tool that takes a path or a URL chosen by the caller. " +
      "The optional launcher reserves a dedicated HTTPS hostname at startup. See the owner launcher operations guide. " +
      "Kept apart from approvals.humanTelegramIds. Read again at every check, so removing an id or switching it off acts at once on pages already open. " +
      "A value that is wrong or unreadable closes the opening. Owner-only: hand-edit this file; config_set never writes it, so an agent cannot widen who reads the apps.",
    default: {},
  },
]

export const APPS_LINK_POLICY_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "apps.linkPolicy", schema: z.unknown(), apply: "hot", writable: false,
    section: "advanced", label: "App link policy",
    help: "Owner-only settings. Set enabled to true to apply the policy. Overrides map installed app IDs to end-to-end-only. Edit config.json by hand.",
    default: {},
  },
  {
    path: "apps.linkPolicy.enabled", schema: z.boolean(), apply: "hot", writable: false,
    section: "advanced", label: "Enable app link policy", help: "Apply the app link policy to owner links.", default: false,
  },
  {
    path: "apps.linkPolicy.overrides", schema: z.record(z.string(), z.literal("end-to-end-only")), apply: "hot", writable: false,
    section: "advanced", label: "App link policy overrides", help: "Require a paired browser for the listed app IDs.", default: {},
  },
]
