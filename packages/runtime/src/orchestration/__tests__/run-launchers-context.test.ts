/**
 * What follows a tool step into the code it calls: the sessions behind the run. Made-up sessions and grants.
 */

import { describe, expect, it } from "vitest"
import type { RunLauncher } from "@agentproto/run"
import { createImportedCallGuard } from "../../permissions/imported-call-gate.js"
import { runWithProof, currentCallerProof } from "../../operator-proof/context.js"
import { inheritedDenyGrants } from "../../sessions/launcher-grants.js"
import { callerFields } from "../run-launchers.js"
import { currentRunLaunchers, withRunLaunchers } from "../run-launchers-context.js"

const deny = (scope: string) => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope }] })
const registry = { get: () => undefined }
const gone: RunLauncher = { sessionId: "sess_gone", proved: false, denyGrants: [deny("crm/send")] }

describe("the sessions behind a run follow a step's call", () => {
  it("are only there inside the step, and an empty list is no context", () => {
    expect(currentRunLaunchers()).toBeUndefined()
    withRunLaunchers([gone], () => expect(currentRunLaunchers()).toEqual([gone]))
    withRunLaunchers([], () => expect(currentRunLaunchers()).toBeUndefined())
    expect(currentRunLaunchers()).toBeUndefined()
  })

  it("a function is read each time, so a refusal added while the step waits is seen by the call after it", () => {
    let grants: object[] = []
    withRunLaunchers(() => [{ sessionId: "sess_x", proved: false, denyGrants: grants }], () => {
      expect(inheritedDenyGrants(currentRunLaunchers())).toEqual([])
      grants = [deny("crm/send")]
      expect(inheritedDenyGrants(currentRunLaunchers())).toEqual([deny("crm/send")])
    })
  })

  it("a run opened inside a step records the sessions, not the step's own bookkeeping", () => {
    const opened = withRunLaunchers([{ ...gone, gone: true }], () => callerFields(registry as never, undefined, undefined, undefined))
    expect(opened.launchers).toEqual([{ sessionId: "sess_gone", proved: false, denyGrants: [deny("crm/send")] }])
  })

  it("cut off the request proof of whoever started the run: a step never passes for the operator", () => {
    runWithProof({ current: () => ({ kind: "operator" }) }, () => {
      expect(currentCallerProof()?.kind).toBe("operator")
      withRunLaunchers([gone], () => expect(currentCallerProof()?.kind).toBe("anonymous"))
      expect(currentCallerProof()?.kind).toBe("operator")
    })
  })

  it("a run opened inside a step carries the whole list; the new caller is added once", () => {
    const other: RunLauncher = { sessionId: "sess_other", proved: false }
    const opened = withRunLaunchers([gone, other], () => callerFields(registry as never, undefined, undefined, undefined))
    expect(opened.launchers?.map(l => l.sessionId)).toEqual(["sess_gone", "sess_other"])
    const again = withRunLaunchers([gone, other], () => callerFields(registry as never, undefined, undefined, "sess_other"))
    expect(again.launchers?.map(l => l.sessionId)).toEqual(["sess_gone", "sess_other"])
  })

  it("an imported tool called by a step is refused when a session behind the run is refused it, even gone; outside a step it is not", async () => {
    const guard = createImportedCallGuard({ registry: registry as never, workspace: "/nonexistent" } as never)
    const refused = await withRunLaunchers([gone], () => guard({ alias: "crm", toolName: "send", args: {} }))
    expect(refused.allow).toBe(false)
    expect(refused.allow === false && refused.reason).toContain("nothing was sent")
    const free = await withRunLaunchers([{ sessionId: "sess_free", proved: false }], () => guard({ alias: "crm", toolName: "send", args: {} }))
    expect(free.allow).toBe(true)
  })

  it("a session started inside a step inherits the explicit refusals of the sessions behind the run", () => {
    expect(withRunLaunchers([gone], () => inheritedDenyGrants(currentRunLaunchers()))).toEqual([deny("crm/send")])
    expect(inheritedDenyGrants(currentRunLaunchers())).toEqual([])
  })
})
