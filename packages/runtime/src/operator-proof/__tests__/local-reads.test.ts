/**
 * Reads and unclassified acts under `defaults.identity.anonymousOperator`:
 * the decision table (proof x act x setting) and the route classification.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { CallerProof } from "../caller.js"
import { configureClaimClassifier } from "../counts.js"
import { refusalFor } from "../decision.js"
import { httpReservedActOf } from "../http-routes.js"
import { resetAnonymousOperatorPolicy } from "../policy.js"
import type { ReservedAct } from "../acts.js"

let home: string
let prev: string | undefined
const dirs: string[] = []

beforeEach, describe, expect, it } from "vitest"

import type { CallerProof } from "../caller.js"
import { configureClaimClassifier } from "../counts.js"
import { refusalFor } from "../decision.js"
import { httpReservedActOf } from "../http-routes.js"
import { resetAnonymousOperatorPolicy } from "../policy.js"
import type { ReservedAct } from "../acts.js"

let home: string
let prev: string | undefined
const dirs: string[] = []

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "op-reads-"))
  dirs.push(home)
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  resetAnonymousOperatorPolicy()
  configureClaimClassifier(id => (id === "undelivered-id" ? "undelivered" : "external"))
})
afterEach(async () => {
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetAnonymousOperatorPolicy()
  configureClaimClassifier(() => "unknown")
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

const PROOFS: ReadonlyArray<{ name: string; proof: CallerProof; served: boolean }> = [
  { name: "operator", proof: { kind: "operator" }, served: true },
  { name: "paired device", proof: { kind: "paired", origin: "paired:abc" }, served: true },
  { name: "session", proof: { kind: "session", sessionId: "s1" }, served: true },
  { name: "scope", proof: { kind: "scope" }, served: true },
  { name: "claim, token never deliverable", proof: { kind: "claim", claimedSessionId: "undelivered-id" }, served: true },
  { name: "anonymous", proof: { kind: "anonymous" }, served: false },
  { name: "invalid operator proof", proof: { kind: "invalid", of: "operator-proof" }, served: false },
  { name: "external claim", proof: { kind: "claim", claimedSessionId: "someone" }, served: false },
]
const ACTS: readonly ReservedAct[] = ["local_read", "unclassified", "config_write"]

describe("the decision, as a table: proof x act x setting", () => {
  for (const setting of ["absent", "closed"] as const) {
    for (const act of ACTS) {
      for (const { name, proof, served } of PROOFS) {
        it(`${setting}: ${act} / ${name}`, async () => {
          const value = setting === "absent" ? undefined : { refuse: ["local_read", "unclassified"] }
          resetAnonymousOperatorPolicy({ read: async () => (value === undefined ? { state: "absent" } : { state: "ok", value }) })
          const refusal = await refusalFor(act, proof)
          // `config_write` is not in the list: closing reads never closes another act.
          const closed = setting === "closed" && act !== "config_write"
          if (!closed || served) expect(refusal).toBeUndefined()
          else expect(refusal).toMatchObject({ error: "operator_proof_required", act })
        })
      }
    }
  }
})


describe("what is a read, what is unclassified", () => {
  it("GET and HEAD are reads, an unknown write is unclassified, OPTIONS and the per-tool paths are neither", () => {
    expect(httpReservedActOf("GET", "/sessions/abc123")).toMatchObject({ act: "local_read", label: "GET /sessions/:id" })
    expect(httpReservedActOf("HEAD", "/x")?.act).toBe("local_read")
    expect(httpReservedActOf("POST", "/x")?.act).toBe("unclassified")
    for (const [m, p] of [["OPTIONS", "/x"], ["POST", "/mcp"], ["POST", "/tools/session_list"], ["GET", "/tools/jobs/j1"]] as const) expect(httpReservedActOf(m, p)).toBeUndefined()
  })
})
