import type { OwnerAsk } from "./card.js"
import type { DenialCandidate } from "./watcher.js"

const OWNER_LINE: Readonly<Record<OwnerAsk, readonly string[]>> = {
  asked: ["The owner has been asked."],
  approved: ["The owner already approved this one and System Settings was opened: still refused means the switch was not turned on."],
  refused: ["The owner already refused this one."],
  capped: ["The owner was not asked: too many of these requests are already waiting or were sent today."],
  none: [],
}

/**
 * What the blocked agent is told. English, short, and every value comes from
 * a fixed table or was reduced to a safe file name (`safeProgramName`).
 * The agent is told what it can NOT do (grant the right) as plainly as what it can.
 */
export function denialMessageText(c: Pick<DenialCandidate, "program" | "serviceInfo" | "count">, owner: OwnerAsk = "none"): string {
  const times = c.count > 1 ? ` (${c.count} times)` : ""
  return [
    `macOS refused "${c.serviceInfo.label}" to the program "${c.program}"${times} while it tried to ${c.serviceInfo.wants}.`,
    "This is the system's privacy protection, not a fault in your command. Only the owner can change it, on the Mac itself:",
    "do not try to grant it yourself, to change macOS privacy settings, or to bypass it.",
    ...OWNER_LINE[owner],
    "Carry on another way, or stop cleanly and say what you were not able to do.",
  ].join(" ")
}
