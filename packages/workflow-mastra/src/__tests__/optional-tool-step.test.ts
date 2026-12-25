/** The Mastra walker honours an `optional` tool step the way the plain runtime does: only an absent tool is tolerated. */
import { describe, it, expect } from "vitest"
import { z } from "zod"
import { defineTool } from "@agentproto/tool"
import { defineDriver, implementTool } from "@agentproto/driver"
import { runLocalStep } from "../local-walker.js"

const lookup = defineTool({ id: "demo.lookup", description: "Look up.", inputSchema: z.object({}), outputSchema: z.object({ hit: z.string() }) })
const driver = defineDriver({
  id: "demo-driver", name: "Demo", description: "Lookup.", kind: "builtin",
  implements: [{ tool: "demo.lookup", version: "0.1.0" }],
  implementations: [implementTool(lookup, () => ({ hit: "x" }))],
})
const bindings = { input: {}, item: undefined, index: undefined, steps: {} }
const step = (isRegistered: () => Promise<boolean>) =>
  ({ kind: "tool", id: "opt", tool: lookup, candidates: [driver], input: () => ({}), optional: { isRegistered } }) as never

describe("workflow-mastra optional tool step", () => {
  it("returns the explicit unavailable result for an absent tool", async () => {
    expect(await runLocalStep(step(async () => false), bindings as never, {}, {} as never)).toEqual({ unavailable: true, tool: "demo.lookup" })
  })
  it("runs a present tool", async () => {
    expect(await runLocalStep(step(async () => true), bindings as never, {}, {} as never)).toEqual({ hit: "x" })
  })
  it("fails the step when the registry lookup fails", async () => {
    await expect(runLocalStep(step(async () => { throw new Error("not ready") }), bindings as never, {}, {} as never)).rejects.toThrow(/not ready/)
  })
  it("a cancel during the question fails the step instead of reporting unavailable", async () => {
    const controller = new AbortController()
    await expect(
      runLocalStep(step(async () => { controller.abort(); return false }), bindings as never, {}, { signal: controller.signal } as never),
    ).rejects.toThrow(/cancel/)
  })
})
