import type { DenialCandidate } from "./watcher.js"

/**
 * What the blocked agent is told. English, short, and every value comes from
 * a fixed table or was reduced to a safe file name (`safeProgramName`).
 * The agent is told what it can NOT do (grant the right) as plainly as what it can.
 */
export function denialMessageText(c: Pick<DenialCandidate, "program" | "serviceInfo" | "count">, ownerAsked = false): string {
  const times = c.count > 1 ? ` (${c.count} times)` : ""
  return [
    `macOS refused "${c.serviceInfo.label}" to the program "${c.program}"${times} while it tried to ${c.serviceInfo.wants}.`,
    "This is the system's privacy protection, not a fault in your command. Only the owner can change it, on the Mac itself:",
    "do not try to grant it yourself, to change macOS privacy settings, or to bypass it.",
    ownerAsked
      ? "The owner has been asked. Carry on another way, or stop cleanly and say what you were not able to do."
      : "Carry on another way, or stop cleanly and say what you were not able to do.",
  ].join(" ")
}
