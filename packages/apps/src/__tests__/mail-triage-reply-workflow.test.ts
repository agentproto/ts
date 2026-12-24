import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadAppHandle } from "@agentproto/app"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")
const FILES = [
  ".agentproto/agents/reply-writer/AGENT.md",
  ".agentproto/workflows/draft-reply/WORKFLOW.md",
]

describe("mail-triage reply writer", () => {
  it("loads the reply writer with no tool", async () => {
    const app = await loadAppHandle(APP_DIR)
    const entry = app.agents.find(a => a.agent.id === "@agentproto/reply-writer")!
    expect(entry).toBeDefined()
    expect(entry.agent.tools ?? []).toEqual([])
  })

  it("has one agent step that names only the agent", async () => {
    const app = await loadAppHandle(APP_DIR)
    const wf = app.workflows.find(w => w.id === "draft-reply")!
    expect(wf.steps).toHaveLength(1)
    const step = wf.steps[0] as unknown as Record<string, any>
    expect(step.kind).toBe("agent")
    expect(step.agent).toMatchObject({ ref: "@agentproto/reply-writer" })
    for (const k of ["harness", "model", "adapter", "account", "options", "sandbox"]) {
      expect(step[k]).toBeUndefined()
    }
  })

  it("renders the thread as JSON and the instruction only when given", async () => {
    const app = await loadAppHandle(APP_DIR)
    const wf = app.workflows.find(w => w.id === "draft-reply")!
    const prompt = (wf.steps[0] as unknown as { prompt: string }).prompt
    expect(prompt).toContain("{{input.thread}}")
    expect(prompt).toMatch(/\{\{#instruction\}\}[\s\S]*\{\{instruction\}\}[\s\S]*\{\{\/instruction\}\}/)
  })

  it("requires subject and body in the output", async () => {
    const app = await loadAppHandle(APP_DIR)
    const wf = app.workflows.find(w => w.id === "draft-reply")!
    const schema = (wf.steps[0] as unknown as { outputSchema: any }).outputSchema
    expect(schema.required).toEqual(["subject", "body"])
    expect(schema.properties.subject.type).toBe("string")
    expect(schema.properties.body.maxLength).toBeGreaterThan(0)
  })

  it("names no server and no address outside example.com", () => {
    for (const f of FILES) {
      const text = readFileSync(join(APP_DIR, f), "utf8")
      for (const m of text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? []) {
        expect(m.endsWith("example.com")).toBe(true)
      }
      expect(text).not.toMatch(/https?:\/\//)
    }
  })
})
