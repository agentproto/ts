/**
 * What a tool step is judged against when the session that started the run is gone, and for several sessions at once.
 * Made-up sessions, grants and a recording gate.
 */

import { afterEach, describe, expect, it } from "vitest"
import type { RunLauncher } from "@agentproto/run"
import { installCallGate } from "../../approvals/call-gate/installed.js"
import type { CallGate } from "../../approvals/call-gate/gate.js"
import type { GateCall } from "../../approvals/call-gate/types.js"
import { launcherRefusal, listsRefusal } from "../launcher-gate.js"

const deny = (tool: string) => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${tool}` }] })
const present = { get: (id: string) => (id === "sess_here" ? ({ id } as never) : undefined) }

const recording = (seen: GateCall[]): CallGate => ({
  check: async (call: GateCall) => { seen.push(call); return { kind: "pass", ruleIds: [] } as never },
} as unknown as CallGate)

afterEach(() => installCallGate(undefined))

describe("a launcher that is gone", () => {
  it("its explicit refusals, taken when the run started, still apply", async () => {
    const launchers: RunLauncher[] = [{ sessionId: "sess_gone", proved: true, denyGrants: [deny("config_set")] }]
    expect(await launcherRefusal({ tool: "config_set", args: {}, launchers, sessions: present })).toMatch(/config_set.*sess_gone/)
    expect(await launcherRefusal({ tool: "config_get", args: {}, launchers, sessions: present })).toBeUndefined()
  })
  it("the rules see an unidentified caller, never the session it was; a session that is still there is named", async () => {
    const seen: GateCall[] = []
    installCallGate(recording(seen))
    await launcherRefusal({ tool: "config_get", args: {}, launchers: [{ sessionId: "sess_gone", proved: true }, { sessionId: "sess_here", proved: false }], sessions: present })
    expect(seen.map(c => c.sessionId)).toEqual([undefined, "sess_here"])
    // its approvals are looked for in its own name, never the operator's
    expect(seen.map(c => c.unidentified)).toEqual(["sess_gone", undefined])
  })
  it("a run with no launchers is not judged here", async () => {
    const seen: GateCall[] = []
    installCallGate(recording(seen))
    expect(await launcherRefusal({ tool: "config_get", args: {}, launchers: undefined, sessions: present })).toBeUndefined()
    expect(seen).toEqual([])
  })
  it("every launcher must be allowed: the second one's refusal stops the step too", async () => {
    const launchers: RunLauncher[] = [{ sessionId: "sess_here", proved: true }, { sessionId: "sess_gone", proved: false, denyGrants: [deny("config_get")] }]
    expect(await launcherRefusal({ tool: "config_get", args: {}, launchers, sessions: present })).toMatch(/sess_gone/)
  })
})

describe("a tool outside a launcher's surface lists", () => {
  const sessions = { get: (id: string) => (id === "sess_narrow" ? ({ id, toolRestrictions: { allowTools: ["file_read"] } } as never) : id === "sess_plain" ? ({ id } as never) : undefined) }
  const launchers: RunLauncher[] = [{ sessionId: "sess_narrow", proved: true }]
  it("is refused by the lists, not by the written rules", async () => {
    expect(listsRefusal({ tool: "config_get", launchers, sessions })).toMatch(/config_get.*sess_narrow.*tool lists/)
    expect(await launcherRefusal({ tool: "config_get", args: {}, launchers, sessions })).toBeUndefined()
  })
  it("admits a tool inside the lists, under any of its names, or for a session with no lists", () => {
    expect(listsRefusal({ tool: "file_read", launchers, sessions })).toBeUndefined()
    expect(listsRefusal({ tool: "crm.read", names: ["crm_read", "file_read"], launchers, sessions })).toBeUndefined()
    expect(listsRefusal({ tool: "config_get", launchers: [{ sessionId: "sess_plain", proved: true }], sessions })).toBeUndefined()
  })
  it("refuses a tool when any one of its names is denied, even if another name is admitted, declared or not", () => {
    const names = ["app_tool_call", "app:@test/crm/crm.list", "crm.list"]
    for (const denied of names) {
      const deniedOne = { get: (id: string) => ({ id, toolRestrictions: { denyTools: [denied] } }) as never }
      for (const declared of [true, false]) {
        expect(listsRefusal({ tool: "crm.list", names, launchers, sessions: deniedOne, declared }), `${denied} declared=${declared}`).toMatch(/deny list/)
      }
    }
  })
  it("refuses for a session that is gone, and refuses nothing with no starting session", () => {
    expect(listsRefusal({ tool: "file_read", launchers: [{ sessionId: "sess_gone", proved: true }], sessions })).toMatch(/no longer exists/)
    expect(listsRefusal({ tool: "config_get", launchers: undefined, sessions })).toBeUndefined()
  })
})
