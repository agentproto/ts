/**
 * The screen's Agents and Workflows pages read `ui/src/manifest.gen.ts`,
 * generated from APP.md and the AGENT.md, WORKFLOW.md and ROUTINE.md files it
 * names. This regenerates it from the real files and fails when the committed
 * copy no longer matches: run `pnpm --filter @agentproto/apps gen:mail-triage-manifest`.
 */
import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(here, "..", "..", "scripts", "mail-triage-manifest.mjs")

interface Agent {
  id: string
  model: string | null
  boundaries: string[]
  tools: string[]
}
interface Manifest {
  main: string
  agents: Agent[]
  workflows: Array<{ id: string; steps: Array<{ agent: string | null }> }>
  routines: Array<{ id: string }>
  tools: Array<{ id: string; name: string }>
}
interface Generator {
  MANIFEST_PATH: string
  readManifest(): Promise<Manifest>
  renderManifest(m: Manifest): string
}

const generator = () => import(/* @vite-ignore */ SCRIPT) as Promise<Generator>

describe("mail-triage manifest.gen.ts", () => {
  it("matches what the declarations generate", async () => {
    const gen = await generator()
    const rendered = gen.renderManifest(await gen.readManifest())
    expect(readFileSync(gen.MANIFEST_PATH, "utf8")).toBe(rendered)
  })

  it("names the main agent once, as the first agent APP.md lists", async () => {
    const gen = await generator()
    const manifest = await gen.readManifest()
    expect(manifest.main).toBe("@agentproto/assistant")
    expect(manifest.agents.map(a => a.id)).toEqual(["@agentproto/assistant", "@agentproto/triager", "@agentproto/reply-writer"])
    const source = readFileSync(gen.MANIFEST_PATH, "utf8")
    expect(source.match(/"main":/g)).toHaveLength(1)
  })

  it("gives every agent a model role and an explicit, minimal daemon tool list", async () => {
    const manifest = await (await generator()).readManifest()
    for (const agent of manifest.agents) {
      expect(agent.model, agent.id).toMatch(/^role:/)
      expect(agent.boundaries.length, agent.id).toBeGreaterThan(0)
    }
    const main = manifest.agents.find(a => a.id === manifest.main)!
    expect(main.tools).toEqual(["mailtriage_rules_get"])
  })

  it("lists the workflows with the agent of each step, and the tools by their exposed name", async () => {
    const manifest = await (await generator()).readManifest()
    expect(manifest.workflows.map(w => w.id)).toEqual(["draft-reply"])
    expect(manifest.workflows[0]!.steps.map(s => s.agent)).toEqual(["@agentproto/reply-writer"])
    expect(manifest.tools.map(t => t.name)).toContain("mailtriage_rules_get")
    expect(manifest.routines).toEqual([])
  })
})
