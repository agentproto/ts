/**
 * `agentproto operator-credential <status|rotate>`
 *
 * The operator credential is a secret file on this machine that the CLI and
 * the MCP bridge present to the local daemon. `status` says whether the file
 * exists, where, and whether its content is valid; `rotate` replaces its value (the old one stops working at
 * once, no restart). Neither command ever prints the value.
 */

import {
  ensureOperatorCredentialFile,
  operatorCredentialPath,
  operatorCredentialState,
  rotateOperatorCredentialFile,
} from "@agentproto/runtime/operator-credential"

export async function runOperatorCredential(args: string[]): Promise<number> {
  const sub = args[0]
  const path = operatorCredentialPath()
  if (sub === "status") {
    const state = operatorCredentialState(path)
    console.log(
      state === "valid"
        ? `operator credential: present and valid (${path})`
        : state === "malformed"
          ? `operator credential: present but empty or malformed (${path}); the daemon replaces it at start, or run: agentproto operator-credential rotate`
          : `operator credential: missing (${path}); a daemon that persists its state creates it at start`,
    )
    return state === "valid" ? 0 : 1
  }
  if (sub === "rotate") {
    try {
      ensureOperatorCredentialFile(path)
      rotateOperatorCredentialFile(path)
    } catch (err) {
      console.error(`operator credential: could not replace it (${err instanceof Error ? err.message : String(err)})`)
      return 1
    }
    console.log(`operator credential: replaced (${path}); the previous value no longer works`)
    return 0
  }
  console.error("usage: agentproto operator-credential <status|rotate>")
  return 2
}
