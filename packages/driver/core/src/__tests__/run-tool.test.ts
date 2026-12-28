import { describe, it, expect } from "vitest"
import { z } from "zod"
import { defineTool, ToolError } from "@agentproto/tool"
import { defineDriver } from "../define-provider.js"
import { runTool, applyMapping } from "../run-tool.js"

describe("runTool — happy path", () => {
  it("dispatches through the resolver and returns validated output", async () => {
    const tool = defineTool({
      id: "uppercase",
      description: "Uppercases.",
      inputSchema: z.object({ s: z.string() }),
      outputSchema: z.object({ result: z.string() }),
    })
    const provider = defineDriver({
      id: "in-process",
      name: "in-process",
      description: "desc",
      kind: "sdk",
      implements: [{ tool: "./tools/uppercase/TOOL.md", version: "^1" }],
      execute: {
        uppercase: ({ input }) => {
          const i = input as { s: string }
          return { result: i.s.toUpperCase() }
        },
      },
    })

    const out = await runTool({
      tool,
      candidates: [provider],
      input: { s: "hi" },
    })
    expect(out).toEqual({ result: "HI" })
  })

  it("validates input against contract before dispatch", async () => {
    const tool = defineTool({
      id: "echo",
      description: "Echo.",
      inputSchema: z.object({ s: z.string() }),
      outputSchema: z.object({ s: z.string() }),
    })
    const provider = defineDriver({
      id: "prov",
      name: "prov",
      description: "desc",
      kind: "sdk",
      implements: [{ tool: "./tools/echo/TOOL.md", version: "^1" }],
      execute: { echo: ({ input }) => input as { s: string } },
    })
    await expect(
      runTool({
        tool,
        candidates: [provider],
        input: { s: 42 } as unknown,
      })
    ).rejects.toMatchObject({ code: "input_invalid" })
  })

  it("validates output against contract after dispatch", async () => {
    const tool = defineTool({
      id: "broken",
      description: "Returns wrong shape.",
      inputSchema: z.object({}),
      outputSchema: z.object({ s: z.string() }),
    })
    const provider = defineDriver({
      id: "prov",
      name: "prov",
      description: "desc",
      kind: "sdk",
      implements: [{ tool: "./tools/broken/TOOL.md", version: "^1" }],
      execute: { broken: () => ({ s: 42 }) },
    })
    await expect(
      runTool({ tool, candidates: [provider], input: {} })
    ).rejects.toMatchObject({ code: "output_invalid" })
  })

  it("respects timeout from contract or provider override", async () => {
    const tool = defineTool({
      id: "slow",
      description: "Slow.",
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      timeoutMs: 50,
    })
    const provider = defineDriver({
      id: "prov",
      name: "prov",
      description: "desc",
      kind: "sdk",
      implements: [{ tool: "./tools/slow/TOOL.md", version: "^1" }],
      execute: {
        slow: ({ signal }) =>
          new Promise((resolve, reject) => {
            const t = setTimeout(() => resolve({}), 1000)
            signal.addEventListener("abort", () => {
              clearTimeout(t)
              reject(new ToolError({ code: "cancelled", message: "aborted" }))
            })
          }),
      },
    })
    await expect(
      runTool({ tool, candidates: [provider], input: {} })
    ).rejects.toBeDefined()
  })
})

describe("runTool — a ceiling applies only when one is declared", () => {
  /** A provider that never answers and ignores its abort. */
  function neverProvider() {
    return defineDriver({
      id: "prov",
      name: "prov",
      description: "desc",
      kind: "sdk",
      implements: [{ tool: "./tools/undeclared/TOOL.md", version: "^1" }],
      execute: { undeclared: () => new Promise(() => {}) },
    })
  }

  function undeclaredTool() {
    return defineTool({
      id: "undeclared",
      description: "Declares no ceiling.",
      inputSchema: z.object({}),
      outputSchema: z.object({}),
    })
  }

  it("leaves a call with no declared ceiling unbounded instead of inventing 30 s", async () => {
    // The implicit default used to be a bound nobody asked for: a search, a download, a
    // provision or a card waiting on a person could be cut by it once the ceiling became
    // real. Undeclared now means unbounded — the provider may still own a stop of its
    // own, which is its business, not the contract's.
    expect(undeclaredTool().timeoutMs).toBeUndefined()
    const call = runTool({ tool: undeclaredTool(), candidates: [neverProvider()], input: {} })
    const settled = await Promise.race([
      call.then(() => "settled", () => "settled"),
      new Promise(resolve => setTimeout(() => resolve("still waiting"), 400)),
    ])
    expect(settled).toBe("still waiting")
  }, 20_000)

  it("bounds it when the caller declares the ceiling for this call", async () => {
    await expect(
      runTool({ tool: undeclaredTool(), candidates: [neverProvider()], input: {}, timeoutMs: 50 })
    ).rejects.toMatchObject({ code: "timeout", message: "tool 'undeclared' timed out after 50 ms." })
  }, 20_000)

  it("bounds it when the implementation declares one, even with no contract ceiling", async () => {
    const provider = defineDriver({
      id: "prov",
      name: "prov",
      description: "desc",
      kind: "sdk",
      implements: [{ tool: "./tools/undeclared/TOOL.md", version: "^1", timeoutOverrideMs: 50 }],
      execute: { undeclared: () => new Promise(() => {}) },
    })
    await expect(
      runTool({ tool: undeclaredTool(), candidates: [provider], input: {} })
    ).rejects.toMatchObject({ code: "timeout", message: "tool 'undeclared' timed out after 50 ms." })
  }, 20_000)
})

describe("runTool — the call's ceiling is enforced, not suggested", () => {
  function hangingTool(timeoutMs: number) {
    return defineTool({
      id: "never",
      description: "Never answers.",
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      timeoutMs,
    })
  }

  it("answers the caller with a named timeout even when the provider never looks at its signal", async () => {
    const provider = defineDriver({
      id: "prov",
      name: "prov",
      description: "desc",
      kind: "sdk",
      implements: [{ tool: "./tools/never/TOOL.md", version: "^1" }],
      // A provider that ignores `signal` outright: the abort cannot stop it, so
      // only the host's own bound can stop the caller waiting.
      execute: { never: () => new Promise(() => {}) },
    })
    await expect(
      runTool({ tool: hangingTool(50), candidates: [provider], input: {} })
    ).rejects.toMatchObject({ code: "timeout", message: "tool 'never' timed out after 50 ms." })
  }, 20_000)

  it("lets the provider report the stop itself when it can, and keeps its message", async () => {
    const provider = defineDriver({
      id: "prov",
      name: "prov",
      description: "desc",
      kind: "sdk",
      implements: [{ tool: "./tools/never/TOOL.md", version: "^1" }],
      execute: {
        never: ({ signal, deadlineMs }) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () =>
              reject(new ToolError({ code: "timeout", message: `stopped at ${deadlineMs} ms, tail: nothing` }))
            )
          }),
      },
    })
    await expect(
      runTool({ tool: hangingTool(50), candidates: [provider], input: {} })
    ).rejects.toMatchObject({ message: "stopped at 50 ms, tail: nothing" })
  }, 20_000)

  it("takes the host's per-call ceiling ahead of the contract's, for a call that may run long", async () => {
    const provider = defineDriver({
      id: "prov",
      name: "prov",
      description: "desc",
      kind: "sdk",
      implements: [{ tool: "./tools/slow/TOOL.md", version: "^1" }],
      execute: {
        slow: () => new Promise(resolve => setTimeout(() => resolve({}), 300)),
      },
    })
    const tool = defineTool({
      id: "slow",
      description: "Slow.",
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      timeoutMs: 50,
    })
    await expect(runTool({ tool, candidates: [provider], input: {}, timeoutMs: 5_000 })).resolves.toEqual({})
  }, 20_000)
})

describe("applyMapping", () => {
  it("returns input verbatim when no mapping declared", () => {
    expect(applyMapping({ a: 1, b: 2 }, undefined)).toEqual({ a: 1, b: 2 })
  })

  it("applies identity mapping (rename a key)", () => {
    expect(applyMapping({ prompt: "hi" }, { prompt: "prompt" })).toEqual({
      prompt: "hi",
    })
  })

  it("renames keys", () => {
    expect(applyMapping({ aspect: "16:9" }, { aspect_ratio: "aspect" })).toEqual(
      { aspect_ratio: "16:9" }
    )
  })

  it("supports {from, transform} reference (transform is a hint)", () => {
    expect(
      applyMapping({ aspect: "16:9" }, {
        size: { from: "aspect", transform: "aspect_to_size" },
      })
    ).toEqual({ size: "16:9" })
  })

  it("preserves unmapped keys verbatim", () => {
    expect(
      applyMapping({ prompt: "hi", style: "real", extra: "x" }, {
        artistic_style: "style",
      })
    ).toEqual({ prompt: "hi", artistic_style: "real", extra: "x" })
  })
})
