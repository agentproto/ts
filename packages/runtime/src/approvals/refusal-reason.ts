import { maskSecrets } from "./mask-secrets.js"
import { REDACTED } from "./masked-preview.js"
import { oneLine } from "./readable-card.js"
import { APPROVAL_CANCEL_REASON_MAX } from "./types.js"

/**
 * The reason a person gave for a refusal, as it is recorded: text only, on one line (a line break or control character is not kept,
 * and cannot split a secret in two), the whole text scanned for credential-shaped spans, then bounded to the same length as a delegate's
 * reason. The text is masked BEFORE it is cut, so a secret that straddles the cut is never left as a beginning; the cut never stops inside
 * a `[redacted]` mark. The raw length is bounded because approval routes read a bounded body (`APPROVAL_BODY_MAX_BYTES`), so the work is too. Never throws: a refusal always passes.
 */
export const refusalReason = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined
  const masked = maskSecrets(oneLine(raw, Number.POSITIVE_INFINITY))
  let cut = masked.slice(0, APPROVAL_CANCEL_REASON_MAX)
  const open = cut.lastIndexOf("[")
  if (masked.length > cut.length && open > cut.lastIndexOf("]") && REDACTED.startsWith(cut.slice(open))) cut = cut.slice(0, open)
  return cut.trim() || undefined
}
