/**
 * `agentproto operator-credential <status|rotate>`
 *
 * The operator credential is a secret file on this machine that the CLI and
 * the MCP bridge present to the local daemon. `status` says whether the file
 * exists and where; `rotate` replaces its value (the old one stops working at
 * once, no restart). Neither command ever prints the value.
 */

import { existsSync } from "node:fs"

import {
  ensureOperatorCredentialFile,
  operatorCredentialPath,
  rotateOperatorCredentialFile,
} from "@agentproto/runtime/operator-credential"

export async function runOperatorCredential(args: string[]): Promise<number> {
  const sub = args[0]
  const path = operatorCredentialPath()
  if (sub === "status") {
    console.log(existsSync(path) ? `operator credential: present (${path})` : `operator credential: missing (${path}); the daemon creates it at start`)
    return 0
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
