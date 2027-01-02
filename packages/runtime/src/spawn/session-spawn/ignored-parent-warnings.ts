/**
 * Spawn warnings for a parent hint that was ignored because it names no known
 * session (see the parent resolution in `spawn-steps-intake.ts`).
 */
import type { SpawnContext } from "./spawn-context.js"

export function ignoredParentWarnings(
  ctx: Pick<SpawnContext, "ignoredUnknownParentSessionId" | "ignoredUnknownAttachParent">,
): string[] {
  const warnings: string[] = []
  if (ctx.ignoredUnknownParentSessionId) {
    warnings.push(
      `ignored unknown parentSessionId "${ctx.ignoredUnknownParentSessionId}" (not a known session); used the attested caller as parent`,
    )
  }
  if (ctx.ignoredUnknownAttachParent) {
    warnings.push(
      `ignored unknown attach.parent "${ctx.ignoredUnknownAttachParent}" (not a known session); used the attested caller as parent`,
    )
  }
  return warnings
}
