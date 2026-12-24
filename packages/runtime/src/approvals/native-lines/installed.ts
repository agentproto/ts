/** What computes the native lines of a session reads the rules the way the daemon's gate does: installed once at boot, like the gate. */

import type { CallGateDeps } from "../call-gate/gate.js"
import type { LaunchIdentity } from "./launch-identity.js"

export interface NativeLinesReader {
  loadRules: CallGateDeps["loadRules"]
  /** The chain of identities of a session. `launch` is the identity of a session whose descriptor does not exist yet. */
  chainOf: (id: string | undefined, launch?: LaunchIdentity) => ReturnType<CallGateDeps["chainOf"]>
  /** Whether the registry already has a descriptor for this session. */
  knows: (id: string) => boolean
}

let installed: NativeLinesReader | undefined
export function installNativeLines(reader: NativeLinesReader | undefined): void { installed = reader }
export const installedNativeLines = (): NativeLinesReader | undefined => installed
