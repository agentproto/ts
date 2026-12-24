/** `routine_set_enabled` and `POST /routine-defs/:ref/enabled` are reserved acts: a caller without operator proof is refused once the operator closed the act. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { RoutineRegistrar } from "../../automation/routine-registrar.js"
import { handleRoutineDefs } from "../../http/routes/routines.js"
import { registerRoutineSetEnabled } from "../../routines/routine-set-enabled-tool.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { runWithProof } from "../context.js"
import { configureClaimClassifier } from "../counts.js"
import { httpReservedActOf } from "../http-routes.js"
import { noteAnonymousOperatorChange, resetAnonymousOperatorPolicy } from "../policy.js"
import { ACT_OF_TOOL, resetReservedActCounts, withReservedActCounting } from "../reserved-acts.js"
import { withRequestProof } from "../request.js"
import type { CallerProof } from "../caller.js"

let home: string
let prev: string | undefined
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "routine-gate-"))
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetReservedActCounts()
  resetAnonymousOperatorPolicy()
  writeFileSync(join(home, "config.json"), JSON.stringify({ defaults: { identity: { anonymousOperator: { refuse: ["host_exec_and_auth"] } } } }))
  noteAnonymousOperatorChange()
})
afterEach(() => {
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  configureClaimClassifier(() => "unknown")
  rmSync(home, { recursive: true, force: true })
})

const calls: Array<[string, boolean]> = []
const registrar = {
  setAppRoutineEnabled: async (ref: string, enabled: boolean) => (calls.push([ref, enabled]), { registered: [], skipped: [], removed: [], errors: [] }),
} as unknown as RoutineRegistrar

describe("routine_set_enabled is a reserved act", () => {
  it("is classified like cron_create, on the tool and on the route (a ref with a slash included)", () => {
    expect(ACT_OF_TOOL.routine_set_enabled).toBe("host_exec_and_auth")
    expect(httpReservedActOf("POST", "/routine-defs/notes%2Fnightly/enabled")?.act).toBe("host_exec_and_auth")
    expect(httpReservedActOf("POST", "/routine-defs/agent:coach/team/daily/enabled")?.act).toBe("host_exec_and_auth")
  })

  it("the tool is refused without operator proof and works with it", async () => {
    calls.length = 0
    const raw = new McpServer({ name: "gate", version: "0.0.0" })
    let handler: ((args: unknown, extra: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>) | undefined
    const original = raw.registerTool.bind(raw)
    vi.spyOn(raw, "registerTool").mockImplementation(((name: string, config: never, cb: never) => {
      handler = cb
      return original(name, config, cb)
    }) as never)
    registerRoutineSetEnabled(withReservedActCounting(raw), registrar)
    const as = (proof: CallerProof) => runWithProof({ current: () => proof }, () => handler!({ ref: "agent:coach/daily", enabled: true }, {}))
    const refused = await as({ kind: "anonymous" })
    expect(refused.isError).toBe(true)
    expect(JSON.parse(refused.content[0]!.text)).toMatchObject({ error: "operator_proof_required", act: "host_exec_and_auth" })
    expect(calls).toEqual([])
    const ok = await as({ kind: "operator" })
    expect(ok.isError).toBeFalsy()
    expect(calls).toEqual([["agent:coach/daily", true]])
  })

  describe("the route", () => {
    let server: Server
    beforeEach(async () => {
      calls.length = 0
      server = createServer(
        withRequestProof((req, res) => {
          void handleRoutineDefs(req, res, (req.url ?? "").split("?")[0]!, registrar).then(handled => {
            if (!handled) res.writeHead(404).end("{}")
          })
        }),
      )
      await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    })
    afterEach(async () => {
      await new Promise<void>(r => server.close(() => r()))
    })

    it("is refused without operator proof and works with it", async () => {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/routine-defs/agent:coach%2Fdaily/enabled`
      const body = JSON.stringify({ enabled: true })
      const bare = await fetch(url, { method: "POST", body })
      expect(bare.status).toBe(403)
      expect(await bare.json()).toMatchObject({ error: "operator_proof_required", act: "host_exec_and_auth" })
      expect(calls).toEqual([])
      const signed = await fetch(url, { method: "POST", body, headers: operatorCredentialHeaders({ url, method: "POST", body, env: {} }) })
      expect(signed.status).toBe(200)
      expect(calls).toEqual([["agent:coach/daily", true]])
    })
  })
})
