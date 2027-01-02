import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

/**
 * Whether the approval page may answer the request a card names, instead of only showing it.
 *
 * Off by default, and owner-only: while it is off, a card keeps its native buttons or its full text, and the page reads. When it
 * is on, a card whose request needs the page carries a Mini App button, the page presents the opener's signed Telegram identity,
 * and a decision names the act it displayed.
 */
export interface ApprovalPageConfig {
  pageDecides?: boolean
}

export const APPROVAL_PAGE_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "approvals.pageDecides",
    schema: z.boolean(),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Approval page decides",
    help: "Whether the approval page may answer the request a card names, instead of only showing it. Default false. When on and approvals.uiBaseUrl names a page this daemon serves, a card whose request needs the page carries a Mini App button to it: the page presents the opener's signed Telegram identity, and the daemon hands it a session bound to the act it displayed and to the human the card was sent to (a private chat only). A decision names that act, so a request that moved is refused rather than answered blind. Off, nothing changes: cards keep their native buttons or their full text, and the page reads. Owner-only: an agent cannot open this.",
    default: false,
  },
]
