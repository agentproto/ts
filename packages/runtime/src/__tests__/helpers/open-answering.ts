/**
 * For a suite that exercises what an answering route DOES, not who may call it: sets
 * `defaults.identity.anonymousOperator: "allow"`, as an operator who opened it would. By default answering an
 * approval or a permission request needs operator proof (`operator-proof/__tests__/owner-answers-gateway.test.ts`).
 * Call it once the suite's `AGENTPROTO_HOME` (or `HOME`) is in place.
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { agentprotoHome } from "../../agentproto-home.js"
import { resetAnonymousOperatorPolicy } from "../../operator-proof/policy.js"

export function openAnswering(): void {
  mkdirSync(agentprotoHome(), { recursive: true })
  writeFileSync(join(agentprotoHome(), "config.json"), JSON.stringify({ defaults: { identity: { anonymousOperator: "allow" } } }))
  resetAnonymousOperatorPolicy()
}
