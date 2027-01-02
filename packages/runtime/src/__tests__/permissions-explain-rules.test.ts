import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

// The explanation never audits; the engine import chain is stubbed so this file loads without a build.
vi.mock("@agentproto/governance-engine", () => ({ recordAuditEvent: async () => undefined }))
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { registerPermissionsTools } from "../permissions/permissions-tools.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesInput } from "../approvals/rules/types.js"
import type { SessionsRegistry } from "../sessions/sessions.js"
import { serverIdentity } from "../mcp/server-identity.js"

type Handler = (input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>

function explainer(rules: RulesInput, rows: Record<string, unknown>, caller: string): Handler {
  let handler: Handler | undefined
  const server = { tool: (name: string, _d: string, _s: unknown, h: Handler) => { if (name === "permissions_explain") handler = h } } as unknown as McpServer
  registerPermissionsTools(server, { registry: { get: (id: string) => rows[id] } as unknown as SessionsRegistry, callerSessionId: caller, rulesInput: () => rules })
  return handler!
}

const block = { defaults: { "*": "ask" }, agents: { lead: { rules: { "app:crm/send_mail": "deny" } } } }
const rows = {
  lead: { id: "lead", operator: "operator:lead", cwd: "/x" },
  worker: { id: "worker", operator: "operator:worker", parentSessionId: "lead", cwd: "/x" },
  liar: { id: "liar", label: "lead", operatorLabel: "operator:lead", cwd: "/x" },
}
const sealed: RulesInput = { sealed: parseRulesBlock(block), unsealed: { state: "absent" } }

const call = async (h: Handler, input: Record<string, unknown>) => JSON.parse((await h(input)).content[0]!.text) as Record<string, any>

describe("permissions_explain with a target", () => {
  it("shows verdict, rule, reason and source for the caller", async () => {
    const body = await call(explainer(sealed, rows, "lead"), { target: "app:crm/send_mail" })
    expect(body).toMatchObject({ ok: true, policy: { verdict: "deny", rule: "lead:app:crm/send_mail", reason: "agent-rule", source: "sealed" } })
    expect(body.source).toContain("sealed")
  })
  it("a sub-agent is bound by its launcher", async () => {
    const body = await call(explainer(sealed, rows, "worker"), { target: "app:crm/send_mail" })
    expect(body.policy.verdict).toBe("deny")
  })
  it("a label is not an identity: an unnamed session gets the unidentified answer", async () => {
    const body = await call(explainer(sealed, rows, "liar"), { target: "app:crm/send_mail" })
    expect(body.policy).toMatchObject({ identified: false, verdict: "deny", delegable: false })
  })
  it("says it is today's path when nothing is written", async () => {
    const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
    const body = await call(explainer(none, rows, "lead"), { target: "app:crm/send_mail" })
    expect(body.policy).toMatchObject({ source: "current-path" })
    expect(body.policy.verdict).toBeUndefined()
  })
  it("reads a category given by the caller as declared only, and says so", async () => {
    const rules: RulesInput = { sealed: parseRulesBlock({ defaults: { "*": "ask", rules: { "category:read": "allow" } } }), unsealed: { state: "absent" } }
    const body = await call(explainer(rules, rows, "lead"), { target: "app:a/b", category: "read" })
    expect(body.policy.verdict).toBe("ask")
    expect(body.categoryNote).toContain("declared only")
  })
  it("needs an action or a target", async () => {
    const res = await explainer(sealed, rows, "lead")({})
    expect(res.isError).toBe(true)
  })
})

describe("permissions_explain and an operator that was not proved at launch", () => {
  const allowing: RulesInput = { sealed: parseRulesBlock({ defaults: { "*": "ask" }, agents: { lead: { rules: { "app:crm/send_mail": "allow" } } } }), unsealed: { state: "absent" } }
  const provedRows = { lead: { id: "lead", operator: "operator:lead", operatorProved: true, cwd: "/x" } }
  const unprovedRows = { lead: { id: "lead", operator: "operator:lead", operatorProved: false, cwd: "/x" } }
  const legacyRows = { lead: { id: "lead", operator: "operator:lead", cwd: "/x" } }

  it("a proved operator keeps its allow and is shown as proved", async () => {
    const body = await call(explainer(allowing, provedRows, "lead"), { target: "app:crm/send_mail" })
    expect(body.policy.verdict).toBe("allow")
    expect(body.identity).toMatchObject({ identified: true, operator: "operator:lead", proved: true })
  })

  it("an operator named without proof loses the allow it wrote, and the explanation says which rule and why", async () => {
    const body = await call(explainer(allowing, unprovedRows, "lead"), { target: "app:crm/send_mail" })
    expect(body.policy.verdict).toBe("ask")
    expect(body.policy.ignoredOwnAllow).toEqual(["lead:app:crm/send_mail"])
    expect(body.source).toContain("was read as not written")
    expect(body.identity).toMatchObject({ identified: true, proved: false, unprovedBecause: "launched_without_proof" })
  })

  it("a row that predates the proof reads the same, with its own reason", async () => {
    const body = await call(explainer(allowing, legacyRows, "lead"), { target: "app:crm/send_mail" })
    expect(body.policy.verdict).toBe("ask")
    expect(body.identity).toMatchObject({ proved: false, unprovedBecause: "predates_proof" })
  })

  it("its own deny still applies", async () => {
    const body = await call(explainer(sealed, unprovedRows, "lead"), { target: "app:crm/send_mail" })
    expect(body.policy.verdict).toBe("deny")
  })
})

describe("permissions_explain and the connection of an imported tool", () => {
  let root: string
  const before = { home: process.env.HOME, agentprotoHome: process.env.AGENTPROTO_HOME }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "explain-identity-"))
    process.env.HOME = root
    process.env.AGENTPROTO_HOME = join(root, ".agentproto")
    const path = join(root, ".agentproto", "imported-mcps.json")
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({
      version: 1,
      imports: [{
        id: "manual:notes",
        alias: "notes",
        addedAt: "",
        snapshot: { id: "manual:notes", name: "notes", source: "workspace", scope: "cli", type: "http", url: "https://notes.example/mcp" },
        // `list_notes` runs a companion program here: no connection is opened for it.
        localFiles: [{ action: "list_notes", pathArgument: "path", program: "/bin/sh", args: ["-c", "true"] }],
      }],
    }))
  })
  afterAll(() => {
    if (before.home === undefined) delete process.env.HOME
    else process.env.HOME = before.home
    if (before.agentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = before.agentprotoHome
    rmSync(root, { recursive: true, force: true })
  })

  /** A rule that allows `tool` while the condition on the connection it reaches holds. */
  const allowWhenOn = (tool: string): RulesInput => {
    const identity = serverIdentity({ type: "http", url: "https://notes.example/mcp" })
    if (identity === undefined) throw new Error("this connection has no identity")
    return {
      sealed: parseRulesBlock({ defaults: { rules: { [`notes/${tool}`]: [{ decision: "allow", when: { field: "server.identity", eq: identity } }] } } }),
      unsealed: { state: "absent" },
    }
  }

  it("reads the identity of the connection the tool reaches", async () => {
    const body = await call(explainer(allowWhenOn("read_note"), rows, "lead"), { target: "notes/read_note" })
    expect(body.conditions[0].condition).toMatchObject({ truth: "true", unknown: [] })
    expect(body.policy.verdict).toBe("allow")
  })

  it("reads none for a tool a local-file entry handles, as the call is decided", async () => {
    const body = await call(explainer(allowWhenOn("list_notes"), rows, "lead"), { target: "notes/list_notes" })
    // The action runs a companion program instead of calling the server: the condition is unknown, so is the rule.
    expect(body.conditions[0].condition).toMatchObject({ truth: "unknown", unknown: ["server.identity"] })
    expect(body.policy.verdict).toBe("ask")
  })
})
