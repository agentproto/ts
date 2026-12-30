/** The `approvals.linkAnswerBots` setting (`apps/link-owner-answer.ts`). */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

export const LINK_ANSWER_BOTS_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "approvals.linkAnswerBots",
    schema: z.array(z.string().min(1)),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Other bots whose app links may answer",
    help: "Bot aliases, besides approvals.permissionTelegramAlias, through which an account of approvals.humanTelegramIds answers a permission request from an app opened by a Telegram link, for that link's session only. These bots' links also serve approval cards. Empty (default): the approval bot alone. Owner-only: an agent session cannot widen who may answer.",
    default: [],
  },
]
