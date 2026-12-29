/**
 * The `accounts.phoneConnect` setting: who may open the phone connection page (`accounts/phone-connect/settings.ts`).
 * Its own key, `writable: false`: `config_set` never writes it, so an agent cannot widen who acts on the accounts through it.
 * The value schema accepts anything: a wrong value must reach `readPhoneConnectSetting`, which closes the access.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

export const accountsPhoneConnectValueSchema = z.unknown()

export const ACCOUNTS_PHONE_CONNECT_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "accounts.phoneConnect",
    schema: accountsPhoneConnectValueSchema,
    apply: "hot",
    writable: false,
    section: "advanced",
    label: "Phone connection page: who may open it",
    help:
      "Object { enabled, telegramIds, telegramBotIds }. When enabled is true, the Telegram account listed in telegramIds (digits), writing from a private chat " +
      "with the bot named in telegramBotIds (digits, not secret), may open the phone connection page and start a first connection. Off by default: absent, " +
      "enabled not true or an empty list refuses everything. Kept apart from apps.ownerOpening and approvals.humanTelegramIds. Read again at every request, so " +
      "removing an id acts at once on a page that is open. A value that is wrong or unreadable closes the access. Owner-only: set it with " +
      "`agentproto auth phone-connect allow|revoke|status` (or hand-edit config.json); neither `config_set` nor a dedicated agent tool writes it.",
    default: {},
  },
]
