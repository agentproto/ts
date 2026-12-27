/** A host tool called with an owner key is judged for `owner-opening:<account>` on the real call gate: deny rules apply, a call that would ask is refused, no rule lets it run. */
import { afterEach, describe, expect, it } from "vitest"

import { createCallGate, type LoadedRules } from "../../../approvals/call-gate/gate.js"
import { installCallGate } from "../../../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../../../approvals/rules/parse.js"
import { useNativeDeclarationsForTest } from "../../../approvals/native-approval/index.js"
import { ownerHostToolRefusal } from "../host-gate.js"

const SUBJECT = "owner-opening:42"
const gateWith = (rules: Record<string, string> | undefined) =>
  createCallGate({
    loadRules: async (): Promise<LoadedRules> => ({
      input: { sealed: rules === undefined ? { state: "absent" } : parseRulesBlock({ defaults: { rules } }), unsealed: { state: "absent" } },
      sealMissing: false,
    }),
    chainOf: () => ({ agent: {}, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: () => undefined,
  })

afterEach(() => {
  installCallGate(undefined)
  useNativeDeclarationsForTest(undefined)
})

describe("ownerHostToolRefusal", () => {
  it("lets an open read run when no rule names it", async () => {
    installCallGate(gateWith(undefined))
    expect(await ownerHostToolRefusal("session_list", {}, SUBJECT)).toBeUndefined()
  })

  it("lets an open read run when rules are present but none names it", async () => {
    installCallGate(gateWith({ "agentproto/another_tool": "deny" }))
    expect(await ownerHostToolRefusal("session_list", {}, SUBJECT)).toBeUndefined()
  })

  it("keeps refusing a tool declared to need a native approval, with no rule at all", async () => {
    useNativeDeclarationsForTest([{ name: "native_probe", access: "approve" }])
    installCallGate(gateWith(undefined))
    expect(await ownerHostToolRefusal("native_probe", {}, SUBJECT)).toBeDefined()
  })

  it("lets it run when no gate is installed (as for every other caller)", async () => {
    expect(await ownerHostToolRefusal("session_list", {}, SUBJECT)).toBeUndefined()
  })

  it("refuses a read a written deny rule names", async () => {
    installCallGate(gateWith({ "agentproto/session_list": "deny" }))
    expect(await ownerHostToolRefusal("session_list", {}, SUBJECT)).toBe("host_gate_rule")
    expect(await ownerHostToolRefusal("task_list", {}, SUBJECT)).toBeUndefined()
  })

  it("refuses a read a rule would ask about: nobody is asked for the owner's key", async () => {
    installCallGate(gateWith({ "agentproto/session_list": "ask" }))
    expect(await ownerHostToolRefusal("session_list", {}, SUBJECT)).toBe("host_gate_needs_approval")
  })
})
