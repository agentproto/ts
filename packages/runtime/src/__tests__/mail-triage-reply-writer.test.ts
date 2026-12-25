/**
 * The mail-triage reply writer, resolved the way the daemon resolves a
 * workflow agent step: an adapter from its role model, a gateway allowlist
 * limited to its one read-only tool, and a prompt that renders the thread as
 * JSON with the instruction line only when an instruction is given. Its
 * inputs reject a run with no thread or an incomplete one.
 */
import { describe, it, expect } from "vitest"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadWorkflowHandle } from "@agentproto/workflow-loader"
import { interpolateTemplate, validateWorkflowInput } from "@agentproto/workflow-runtime"
import { loadAgentPromptDefaults } from "../apps/tools.js"
import { projectAgentToSpawn } from "../agent-projection.js"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "apps", "mail-triage")
const AGENT_PATH = join(APP_DIR, ".agentproto/agents/reply-writer/AGENT.md")
const WORKFLOW_PATH = join(APP_DIR, ".agentproto/workflows/draft-reply/WORKFLOW.md")

const THREAD = {
  sender: "ana@example.com",
  subject: "Lunch",
  messages: [{ from: "ana@example.com", date: "2026-12-01", text: "Are you free Friday?" }],
}

async function prompt(): Promise<string> {
  const wf = await loadWorkflowHandle(WORKFLOW_PATH)
  return (wf.steps[0] as unknown as { prompt: string }).prompt
}

async function inputs(): Promise<unknown> {
  return (await loadWorkflowHandle(WORKFLOW_PATH)).inputs
}

describe("mail-triage reply writer", () => {
  it("resolves a model from its role, so a workflow step finds an adapter", async () => {
    const loaded = await loadAgentPromptDefaults(AGENT_PATH, async () => "claude-sonnet-5")
    expect(loaded.handle.model).toMatch(/^role:/)
    expect(loaded.model).toBe("claude-sonnet-5")
  })

  it("limits the gateway allowlist to the one read-only tool", async () => {
    const loaded = await loadAgentPromptDefaults(AGENT_PATH, async () => "claude-sonnet-5")
    const projected = projectAgentToSpawn(loaded, {})
    expect(projected.tools).toEqual(["mailtriage_rules_get"])
    expect(projected.servers).toEqual({ agentproto: { allowTools: ["mailtriage_rules_get"] } })
  })

  it("renders the thread as JSON and the instruction line only when given", async () => {
    const template = await prompt()
    const bare = interpolateTemplate(template, { input: { thread: THREAD }, steps: {} } as never)
    expect(bare).toContain(JSON.stringify(THREAD))
    expect(bare).not.toContain("Instruction from the user")
    expect(bare).not.toContain("{{")
    const given = interpolateTemplate(template, { input: { thread: THREAD, instruction: "Decline politely." }, steps: {} } as never)
    expect(given).toContain("Instruction from the user: Decline politely.")
    expect(given).toContain(JSON.stringify(THREAD))
  })

  it("rejects a run with no thread or an incomplete thread", async () => {
    const schema = await inputs()
    expect(validateWorkflowInput(schema, { thread: THREAD }).valid).toBe(true)
    expect(validateWorkflowInput(schema, { thread: THREAD, instruction: "Be brief." }).valid).toBe(true)
    const empty = validateWorkflowInput(schema, {})
    expect(empty.valid).toBe(false)
    const partial = validateWorkflowInput(schema, { thread: { sender: THREAD.sender, subject: THREAD.subject } })
    expect(partial.valid).toBe(false)
    const badMessage = validateWorkflowInput(schema, { thread: { ...THREAD, messages: [{ from: "ana@example.com" }] } })
    expect(badMessage.valid).toBe(false)
  })
})
