import { maskSecrets } from "./mask-secrets.js"
import { APPROVAL_CANCEL_REASON_MAX } from "./types.js"

/** The reason a person gave for a refusal, as it is recorded: text only, credential-shaped spans masked, then bounded to the same length as a delegate's reason. Never throws. */
export const refusalReason = (raw: unknown): string | undefined =>
  typeof raw === "string" ? maskSecrets(raw.slice(0, APPROVAL_CANCEL_REASON_MAX * 4)).trim().slice(0, APPROVAL_CANCEL_REASON_MAX) || undefined : undefined
