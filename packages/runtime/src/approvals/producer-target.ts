import { APPROVAL_CATEGORIES, isApprovalCategory, type ApprovalCategory } from "./classification.js"
import { parseTargetId, TARGET_SPACES } from "../permissions/target-id.js"

/**
 * `target` and `category` on `POST /approvals`: a well-formed target of a
 * space a producer may name, naming the app that sent it when it is an app
 * target; a category that is one of the known values. Both stay claims: the
 * engine checks the category against the manifest and marks the origin
 * unverified.
 */
export function parseProducerTarget(
  body: Record<string, unknown>,
): { ok: true; target?: string; category?: ApprovalCategory } | { ok: false; error: string; message: string } {
  let target: string | undefined
  if (body.target !== undefined) {
    const parsed = typeof body.target === "string" ? parseTargetId(body.target) : undefined
    if (!parsed) return { ok: false, error: "invalid_target", message: "target must be a well-formed target id" }
    if (TARGET_SPACES[parsed.space]?.hostOnly) {
      return { ok: false, error: "target_space_reserved", message: `a request on a ${parsed.space} target is opened by the daemon only` }
    }
    if (parsed.space === "app" && typeof body.appId === "string" && parsed.scope !== body.appId) {
      return { ok: false, error: "target_app_mismatch", message: "an app target must name the app that sends the request" }
    }
    target = parsed.target
  }
  if (body.category !== undefined && !isApprovalCategory(body.category)) {
    return { ok: false, error: "invalid_category", message: `category must be one of ${APPROVAL_CATEGORIES.join(", ")}` }
  }
  return {
    ok: true,
    ...(target ? { target } : {}),
    ...(body.category !== undefined ? { category: body.category as ApprovalCategory } : {}),
  }
}
