import { APPROVAL_CATEGORIES, isApprovalCategory, type ApprovalCategory } from "./classification.js"
import { describeRequestableTarget, isRequestableTarget, type RequestableTargetDescription } from "./requestable-targets.js"
import { parseTargetId } from "../permissions/target-id.js"

export type ProducerTarget =
  | { ok: true; target?: string; category?: ApprovalCategory; described?: RequestableTargetDescription }
  | { ok: false; error: string; message: string }

/**
 * `target` and `category` on `POST /approvals`. A caller that names a target gets
 * only two things:
 *  - a requestable target the daemon declares (same path as `approval_request`):
 *    the payload is validated by its schema and the daemon writes kind, title and
 *    preview from it, so the card can never say what the payload does not;
 *  - an `app:<appId>/...` target, only with an `appId` equal to its scope.
 * Everything else is refused. Both values stay claims: the engine marks the
 * category and the origin unverified for a network caller.
 */
export function parseProducerTarget(body: Record<string, unknown>): ProducerTarget {
  if (body.category !== undefined && !isApprovalCategory(body.category)) {
    return { ok: false, error: "invalid_category", message: `category must be one of ${APPROVAL_CATEGORIES.join(", ")}` }
  }
  const category = body.category as ApprovalCategory | undefined
  if (body.target === undefined) return { ok: true, ...(category ? { category } : {}) }
  const parsed = typeof body.target === "string" ? parseTargetId(body.target) : undefined
  if (!parsed) return { ok: false, error: "invalid_target", message: "target must be a well-formed target id" }
  if (isRequestableTarget(parsed.target)) {
    try {
      const described = describeRequestableTarget(parsed.target, body.payload)
      return { ok: true, target: parsed.target, ...(category ? { category } : {}), described }
    } catch (err) {
      return { ok: false, error: "invalid_payload", message: err instanceof Error ? err.message : String(err) }
    }
  }
  if (parsed.space === "app") {
    if (typeof body.appId !== "string" || parsed.scope !== body.appId) {
      return { ok: false, error: "target_app_mismatch", message: "an app target needs an appId equal to the app it names" }
    }
    return { ok: true, target: parsed.target, ...(category ? { category } : {}) }
  }
  return { ok: false, error: "target_not_allowed", message: "a request names a requestable target or an app target of its own app" }
}
