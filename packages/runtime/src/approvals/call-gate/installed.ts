import type { CallGate } from "./gate.js"

let installed: CallGate | undefined

/** The daemon's gate, installed once at boot, read by every site (like the action gate). Absent: no site changes. */
export function installCallGate(gate: CallGate | undefined): void {
  installed = gate
}

export function installedCallGate(): CallGate | undefined {
  return installed
}
