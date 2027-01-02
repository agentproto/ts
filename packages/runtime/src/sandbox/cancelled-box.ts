/**
 * What became of the box of a cancelled boot. A provider tears its own box down
 * on cancellation but cannot say whether that worked, so ask again here: the
 * ledger must not read "stopped" for a box that still runs and is billed.
 */
import type { SandboxProvider } from "@agentproto/sandbox"
import { GONE_RE, isGoneError } from "./gc.js"

/** "booted" means unconfirmed: the row stays visible to `sandbox gc`. */
export async function settleCancelledBox(
  provider: SandboxProvider,
  sandboxId: string,
  /** The box existed before this spawn: pause it, never remove it. */
  reused: boolean,
): Promise<"paused" | "stopped" | "booted"> {
  const gone = (err: unknown): boolean => isGoneError(err) || (err instanceof Error && GONE_RE.test(err.message))
  try {
    if (reused) {
      if (!provider.pause) return "booted"
      await provider.pause(sandboxId)
      return "paused"
    }
    // Without a control-plane remove, the provider's own teardown is all there is.
    await provider.remove?.(sandboxId, { force: true })
    return "stopped"
  } catch (err) {
    return gone(err) ? "stopped" : "booted"
  }
}
