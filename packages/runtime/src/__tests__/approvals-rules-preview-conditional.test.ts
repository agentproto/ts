/**
 * A rule that looks at the input of a tool (`[field]`) or at its command (`(pattern)`) is not evaluated when the preview is given neither.
 * The rules panel's preview sends neither, so what it says is on the agent and the tool alone; this test holds that fact to the real gate.
 * Every value is invented.
 */
import { describe, expect, it } from "vitest"

import { parseRulesBlock } from "../approvals/rules/parse.js"
import { previewForAgent } from "../approvals/rules/view.js"
import type { LoadedRules } from "../approvals/call-gate/gate.js"

const block = {
  defaults: { "*": "allow" },
  agents: {
    drafter: { rules: { "app:crm/send_mail[to=a@b.invalid]": "deny", "app:crm/run(rm*)": "deny" } },
  },
}
const loaded: LoadedRules = { input: { sealed: parseRulesBlock(block), unsealed: { state: "absent" } }, sealMissing: false }
const preview = (call: { target: string; matchString?: string; input?: Record<string, unknown> }) => previewForAgent({ operator: "operator:drafter", loaded, call })

describe("the preview of a rule that looks at the input or the command", () => {
  it("does not evaluate it when no input and no command are given: the call reads as one that passes", async () => {
    expect((await preview({ target: "app:crm/send_mail" })).decision.kind).not.toBe("refuse")
    expect((await preview({ target: "app:crm/run" })).decision.kind).not.toBe("refuse")
  })

  it("evaluates it, and refuses, once the input or the command is given", async () => {
    expect((await preview({ target: "app:crm/send_mail", input: { to: "a@b.invalid" } })).decision.kind).toBe("refuse")
    expect((await preview({ target: "app:crm/run", matchString: "rm -rf /" })).decision.kind).toBe("refuse")
    expect((await preview({ target: "app:crm/send_mail", input: { to: "other@b.invalid" } })).decision.kind).not.toBe("refuse")
  })
})
