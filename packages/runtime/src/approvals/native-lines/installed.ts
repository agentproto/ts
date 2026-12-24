/** What computes the native lines of a session reads the rules the way the daemon's gate does: installed once at boot, like the gate. */

import type { CallGateDeps } from "../call-gate/gate.js"

export type NativeLinesReader = Pick<CallGateDeps, "loadRules" | "chainOf">

let installed: NativeLinesReader | undefined
export function installNativeLines(reader: NativeLinesReader | undefined): void { installed = reader }
export const installedNativeLines = (): NativeLinesReader | undefined => installed
