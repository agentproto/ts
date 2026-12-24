/** An `optional` tool step: only the tool's absence is tolerated, checked as the step starts. */
import { describe, it, expect, vi } from "vitest"
import { z } from "zod"
import { defineTool } from "@agentproto/tool"
import { defineDriver, implementTool } from "@agentproto/driver"
import { defineWorkflow } from "@agentproto/workflow"
import { compileWorkflow, runWorkflow, type StepCache } from "../index.js"

const lookup = defineTool({
  id: "demo.lookup",
  description: "Look something up.",
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ hit: z.string() }),
})
const echo = defineTool({
  id: "demo.echo",
  description: "Echo a value.",
  inputSchema: z.object({ v: z.any() }),
  outputSchema: z.object({ v: z.any() }),
})
const tools = { "demo.lookup": lookup, "demo.echo": echo }

function setup(behaviour: (q: string) => { hit: string }) {
  let lookups = 0
  const driver = defineDriver({
    id: "demo-driver",
    name: "Demo",
    description: "Lookup and echo.",
    kind: "builtin",
    implements: [
      { tool: "demo.lookup", version: "0.1.0" },
      { tool: "demo.echo", version: "0.1.0" },
    ],
    implementations: [
      implementTool(lookup, ({ input }) => {
        lookups++
        return behaviour(input.q)
      }),
      implementTool(echo, ({ input }) => ({ v: input.v })),
    ],
  })
  return { driver, lookups: () => lookups }
}

const workflow = (opts: { optional?: boolean; wrap?: "map" | "parallel" } = {}) => {
  const lookupStep = { id: "opt", kind: "tool", tool: "demo.lookup", inputs: { q: "$input.q" }, ...(opts.optional === false ? {} : { optional: true }) }
  const after = { id: "after", kind: "tool", tool: "demo.echo", inputs: { v: "$steps.opt" } }
  const steps =
    opts.wrap === "map"
      ? [{ id: "m", kind: "map", over: "$input.qs", steps: [{ ...lookupStep, inputs: { q: "$item" } }] }]
      : opts.wrap === "parallel"
        ? [{ id: "p", kind: "parallel", branches: [{ steps: [lookupStep] }, { steps: [{ ...lookupStep, id: "opt2" }] }] }]
        : [lookupStep, after]
  return defineWorkflow({ name: "Optional", id: "optional-demo", description: "An optional tool step.", version: "0.1.0", inputs: {}, outputs: {}, steps } as never)
}

const compile = (wf: ReturnType<typeof workflow>, driver: unknown, registered: () => Promise<boolean>) =>
  compileWorkflow(wf, { tools, candidates: [driver as never], isToolRegistered: registered })

describe("optional tool step", () => {
  it("an absent tool succeeds with an explicit result the next step can read", async () => {
    const { driver, lookups } = setup(() => ({ hit: "x" }))
    const r = await runWorkflow({ workflow: compile(workflow(), driver, async () => false), input: { q: "a" } })
    expect(r.output).toEqual({ v: { unavailable: true, tool: "demo.lookup" } })
    expect(lookups()).toBe(0)
  })

  it("a present tool runs; `$steps.opt.unavailable` is then a missing reference, not an error", async () => {
    const { driver } = setup(q => ({ hit: q }))
    const wf = defineWorkflow({
      name: "Optional", id: "optional-ref", description: "Reads the flag.", version: "0.1.0", inputs: {}, outputs: {},
      steps: [
        { id: "opt", kind: "tool", tool: "demo.lookup", inputs: { q: "$input.q" }, optional: true },
        { id: "after", kind: "tool", tool: "demo.echo", inputs: { v: "$steps.opt.unavailable" } },
      ],
    } as never)
    const r = await runWorkflow({ workflow: compile(wf, driver, async () => true), input: { q: "a" } })
    expect(r.output).toEqual({ v: undefined })
  })

  it("a tool error fails an optional step", async () => {
    const { driver } = setup(() => { throw new Error("boom") })
    await expect(runWorkflow({ workflow: compile(workflow(), driver, async () => true), input: { q: "a" } })).rejects.toThrow(/boom/)
  })

  it("a failed registry lookup (daemon not ready) fails the step instead of reading as absence", async () => {
    const { driver } = setup(() => ({ hit: "x" }))
    const notReady = async (): Promise<boolean> => { throw new Error("tool registry not ready yet") }
    await expect(runWorkflow({ workflow: compile(workflow(), driver, notReady), input: { q: "a" } })).rejects.toThrow(/not ready/)
  })

  it("a required step is unchanged: it never asks the registry", async () => {
    const { driver, lookups } = setup(q => ({ hit: q }))
    let asked = 0
    const wf = compile(workflow({ optional: false }), driver, async () => { asked++; return false })
    await runWorkflow({ workflow: wf, input: { q: "a" } })
    expect(asked).toBe(0)
    expect(lookups()).toBe(1)
  })

  it("the tool appearing between two runs is seen, and an absence is not cached", async () => {
    const { driver, lookups } = setup(q => ({ hit: q }))
    let present = false
    const wf = defineWorkflow({
      name: "Optional", id: "optional-cache", description: "Cacheable optional.", version: "0.1.0", inputs: {}, outputs: {},
      steps: [{ id: "opt", kind: "tool", tool: "demo.lookup", inputs: { q: "$input.q" }, optional: true, cacheable: true }],
    } as never)
    const compiled = compile(wf, driver, async () => present)
    const store = new Map<string, { output: unknown; resolvedInputHash: string }>()
    const cache: StepCache = { get: async k => store.get(k), set: async (k, e) => { store.set(k, e) } }
    const first = await runWorkflow({ workflow: compiled, input: { q: "a" }, cache, cacheKey: "k" })
    expect(first.output).toEqual({ unavailable: true, tool: "demo.lookup" })
    expect(store.size).toBe(0)
    present = true
    const second = await runWorkflow({ workflow: compiled, input: { q: "a" }, cache, cacheKey: "k" })
    expect(second.output).toEqual({ hit: "a" })
    expect(lookups()).toBe(1)
  })

  it("works inside a map: each item asks as it starts", async () => {
    const { driver } = setup(q => ({ hit: q }))
    const seen: boolean[] = []
    const answers = [true, false]
    const r = await runWorkflow({
      workflow: compile(workflow({ wrap: "map" }), driver, async () => { const a = answers.shift() ?? false; seen.push(a); return a }),
      input: { qs: ["a", "b"] },
    })
    expect(r.output).toEqual([{ hit: "a" }, { unavailable: true, tool: "demo.lookup" }])
    expect(seen).toEqual([true, false])
  })

  it("works inside a parallel", async () => {
    const { driver } = setup(() => ({ hit: "x" }))
    const r = await runWorkflow({ workflow: compile(workflow({ wrap: "parallel" }), driver, async () => false), input: { q: "a" } })
    expect(JSON.stringify(r.output)).toContain("unavailable")
  })

  it.each([true, false])("a branch can test `$steps.opt.unavailable` (tool registered: %s)", async registered => {
    const { driver } = setup(q => ({ hit: q }))
    const wf = defineWorkflow({
      name: "Optional", id: "optional-branch", description: "Branches on the flag.", version: "0.1.0", inputs: {}, outputs: {},
      steps: [
        { id: "opt", kind: "tool", tool: "demo.lookup", inputs: { q: "$input.q" }, optional: true },
        { id: "gate", kind: "branch", branches: [{ when: "$steps.opt.unavailable == true", next: "fallback" }], default: "used" },
        { id: "used", kind: "tool", tool: "demo.echo", inputs: { v: "used" } },
        { id: "fallback", kind: "tool", tool: "demo.echo", inputs: { v: "fallback" } },
      ],
    } as never)
    const r = await runWorkflow({ workflow: compile(wf, driver, async () => registered), input: { q: "a" } })
    expect(r.output).toEqual({ v: registered ? "used" : "fallback" })
  })

  it.each([true, false])("the documented example runs both ways (tool registered: %s)", async registered => {
    const { driver } = setup(q => ({ hit: q }))
    const seen: unknown[] = []
    const report = defineTool({ id: "local_report", description: "Report.", inputSchema: z.object({ hit: z.any() }), outputSchema: z.any() })
    const reportDriver = defineDriver({
      id: "report-driver", name: "Report", description: "Report.", kind: "builtin",
      implements: [{ tool: "local_report", version: "0.1.0" }],
      implementations: [implementTool(report, ({ input }) => { seen.push(input.hit); return input.hit })],
    })
    const wf = defineWorkflow({
      name: "Documented", id: "optional-doc", description: "The example from the docs.", version: "0.1.0", inputs: {}, outputs: {},
      steps: [
        { id: "lookup", kind: "tool", tool: "demo.lookup", optional: true, inputs: { q: "$input.q" } },
        { id: "gate", kind: "branch", branches: [{ when: "$steps.lookup.unavailable == true", next: "fallback" }], default: "use", join: "done" },
        { id: "use", kind: "tool", tool: "local_report", inputs: { hit: "$steps.lookup" } },
        { id: "fallback", kind: "tool", tool: "local_report", inputs: { hit: "nothing found" } },
        { id: "done", kind: "tool", tool: "local_report", inputs: { hit: "finished" } },
      ],
    } as never)
    await runWorkflow({
      workflow: compileWorkflow(wf, { tools: { ...tools, local_report: report }, candidates: [driver as never, reportDriver as never], isToolRegistered: async () => registered }),
      input: { q: "a" },
    })
    expect(seen).toEqual([registered ? { hit: "a" } : "nothing found", "finished"])
  })

  it("the registration question is bound by the step's time limit", async () => {
    const { driver } = setup(() => ({ hit: "x" }))
    const wf = defineWorkflow({
      name: "Optional", id: "optional-timeout", description: "A question that never answers.", version: "0.1.0", inputs: {}, outputs: {},
      steps: [{ id: "opt", kind: "tool", tool: "demo.lookup", inputs: { q: "$input.q" }, optional: true, timeout_ms: 1 }],
    } as never)
    await expect(runWorkflow({ workflow: compile(wf, driver, () => new Promise<boolean>(() => {})), input: { q: "a" } })).rejects.toThrow(/timed out/)
  })

  it("a cancel while the question is open fails the step, never an `unavailable` success", async () => {
    const { driver, lookups } = setup(() => ({ hit: "x" }))
    const controller = new AbortController()
    const answer = async (): Promise<boolean> => { controller.abort(); return false }
    const completed: unknown[] = []
    await expect(
      runWorkflow({ workflow: compile(workflow(), driver, answer), input: { q: "a" }, signal: controller.signal, onStepComplete: (_id: string, out: unknown) => { completed.push(out) } }),
    ).rejects.toThrow(/cancel/i)
    expect(completed).toEqual([])
    expect(lookups()).toBe(0)
  })

  it("the step is announced once, before the question, even when the question fails or the cache answers", async () => {
    const { driver } = setup(q => ({ hit: q }))
    const started: Array<[string, unknown]> = []
    const onStepStart = (id: string, info?: unknown): void => { started.push([id, info]) }
    const failing = async (): Promise<boolean> => { expect(started).toEqual([["opt", undefined]]); throw new Error("not ready") }
    await expect(runWorkflow({ workflow: compile(workflow(), driver, failing), input: { q: "a" }, onStepStart })).rejects.toThrow(/not ready/)
    expect(started).toEqual([["opt", undefined]])

    started.length = 0
    const wf = defineWorkflow({
      name: "Optional", id: "optional-cached-start", description: "Cacheable optional.", version: "0.1.0", inputs: {}, outputs: {},
      steps: [{ id: "opt", kind: "tool", tool: "demo.lookup", inputs: { q: "$input.q" }, optional: true, cacheable: true }],
    } as never)
    const compiled = compile(wf, driver, async () => true)
    const store = new Map<string, { output: unknown; resolvedInputHash: string }>()
    const cache: StepCache = { get: async k => store.get(k), set: async (k, e) => { store.set(k, e) } }
    await runWorkflow({ workflow: compiled, input: { q: "a" }, cache, cacheKey: "k", onStepStart })
    await runWorkflow({ workflow: compiled, input: { q: "a" }, cache, cacheKey: "k", onStepStart })
    expect(started).toEqual([["opt", undefined], ["opt", { cached: true }]])
  })

  it("refuses `optional` on a step that is not a tool step when compiling, nested ones included", () => {
    const { driver } = setup(() => ({ hit: "x" }))
    const transformLike = { id: "t", kind: "map", over: "$input.qs", optional: true, steps: [{ id: "x", kind: "tool", tool: "demo.echo", inputs: { v: 1 } }] }
    const wf = { name: "Bad", id: "bad-compile", description: "Invalid.", version: "0.1.0", inputs: {}, outputs: {}, steps: [transformLike] }
    expect(() => compileWorkflow(wf as never, { tools, candidates: [driver as never] })).toThrow(/optional/)
  })

  it("the question and the tool call share one time limit (simulated clock)", async () => {
    vi.useFakeTimers()
    try {
      const wait = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
      const slow = defineTool({ id: "demo.slow", description: "Slow.", inputSchema: z.object({}), outputSchema: z.any() })
      const driver = defineDriver({
        id: "slow-driver", name: "Slow", description: "Slow.", kind: "builtin",
        implements: [{ tool: "demo.slow", version: "0.1.0" }],
        implementations: [
          implementTool(slow, ({ signal }: { signal: AbortSignal }) =>
            new Promise((resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true })
              void wait(60).then(() => resolve({ done: true }))
            }),
          ),
        ],
      })
      const wf = defineWorkflow({
        name: "Optional", id: "optional-budget", description: "One limit.", version: "0.1.0", inputs: {}, outputs: {},
        steps: [{ id: "opt", kind: "tool", tool: "demo.slow", inputs: {}, optional: true, timeout_ms: 100 }],
      } as never)
      const compiled = compileWorkflow(wf, { tools: { "demo.slow": slow }, candidates: [driver as never], isToolRegistered: async () => { await wait(60); return true } })
      const run = runWorkflow({ workflow: compiled, input: {} })
      const settled = expect(run).rejects.toThrow(/timed out after 100ms/)
      await vi.advanceTimersByTimeAsync(200)
      await settled
    } finally {
      vi.useRealTimers()
    }
  })

  it("refuses `optional` on a non-tool step even when it is an already-built runtime step", () => {
    const built = { kind: "transform", id: "t", compute: () => 1, optional: { isRegistered: async () => true } }
    const { driver } = setup(() => ({ hit: "x" }))
    expect(() => compileWorkflow({ name: "Bad", id: "bad-built", description: "Invalid.", version: "0.1.0", inputs: {}, outputs: {}, steps: [built] } as never, { tools, candidates: [driver as never] })).toThrow(/optional/)
  })

  it("rejects a non-boolean `optional` and `optional` on another step kind", () => {
    const base = { name: "Bad", id: "bad-optional", description: "Invalid.", version: "0.1.0", inputs: {}, outputs: {} }
    expect(() => defineWorkflow({ ...base, steps: [{ id: "a", kind: "tool", tool: "demo.lookup", optional: "yes" }] } as never)).toThrow(/optional/)
    expect(() => defineWorkflow({ ...base, steps: [{ id: "a", kind: "agent", adapter: "x", prompt: "p", optional: true }] } as never)).toThrow(/optional/)
  })
})
