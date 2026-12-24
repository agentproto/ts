/**
 * The card a workflow declares for an approval step (`metadata.agentproto.approvalCards.<step>`): compiled with the step, rendered
 * with the run's bindings like `prompt`, handed to the host on the approval request. Every name and value here is made up.
 */

import { describe, expect, it } from "vitest"

import { compileWorkflow } from "../compile-workflow.js"
import { runWorkflow } from "../run-workflow.js"
import type { ApprovalRequest } from "../types.js"

const handleOf = (id: string, cards: unknown, ids = ["signoff"]) =>
  ({
    id,
    steps: ids.map(sid => ({ id: sid, kind: "approval", prompt: "Approve {{input.release}}?", approvers: [] })),
    metadata: cards === undefined ? {} : { agentproto: { approvalCards: cards } },
  }) as never

const opts = (warns: string[] = []) => ({ tools: {}, candidates: [], onWarn: (l: string) => warns.push(l) })

async function cardOf(handle: never, input: unknown): Promise<ApprovalRequest["card"]> {
  let seen: ApprovalRequest | undefined
  await runWorkflow({ workflow: compileWorkflow(handle, opts()), input, approve: req => { seen = req; return true } })
  return seen?.card
}

describe("an approval step's declared card", () => {
  it("is rendered with the run's bindings like the prompt, and the prompt is untouched", async () => {
    const handle = handleOf("wf-a", { signoff: { title: "Ship it", args: { release: "$input.release", who: "{{input.owner}}", literal: "$$5" } } })
    let seen: ApprovalRequest | undefined
    await runWorkflow({ workflow: compileWorkflow(handle, opts()), input: { release: "r-9", owner: "Sam" }, approve: req => { seen = req; return true } })
    expect(seen?.prompt).toBe("Approve r-9?")
    expect(seen?.card?.declaration).toMatchObject({ title: "Ship it" })
    expect(seen?.card?.args).toEqual({ release: { available: true, value: "r-9" }, who: { available: true, value: "Sam" }, literal: { available: true, value: "$5" } })
  })

  it("a reference that does not resolve is unavailable, never left in the text and never thrown", async () => {
    const card = await cardOf(handleOf("wf-b", { signoff: { args: { a: "$input.nothing", b: "$steps.ghost.out", c: "{{input.nothing}}", e: { nested: 1 } } } }), { release: "r-9" })
    expect(card?.args).toEqual({ a: { available: false }, b: { available: false }, c: { available: false }, e: { available: false } })
  })

  it("a very long resolved value is passed whole (the host cuts what it shows and says the true length)", async () => {
    const card = await cardOf(handleOf("wf-c", { signoff: { args: { big: "$input.big" } } }), { release: "r", big: "x".repeat(250_000) })
    const v = card?.args.big
    expect(v?.available && v.value.length).toBe(250_000)
  })

  it("values beyond the bounded number are counted, never dropped in silence", async () => {
    const args = Object.fromEntries(Array.from({ length: 27 }, (_, i) => [`v${i}`, "$input.release"]))
    const card = await cardOf(handleOf("wf-m", { signoff: { args } }), { release: "r" })
    expect(Object.keys(card?.args ?? {})).toHaveLength(20)
    expect(card?.omitted).toBe(7)
    expect((await cardOf(handleOf("wf-n", { signoff: { args: { a: "$input.release" } } }), { release: "r" }))?.omitted).toBeUndefined()
  })

  it("a workflow with no declaration, or one for another step, has no card on the request", async () => {
    expect(await cardOf(handleOf("wf-d", undefined), { release: "r" })).toBeUndefined()
    expect(await cardOf(handleOf("wf-e", { other: { title: "x" } }), { release: "r" })).toBeUndefined()
    expect(await cardOf(handleOf("wf-f", { signoff: 3 }), { release: "r" })).toBeUndefined()
  })

  it("only the workflow's own keys count: an inherited declaration is not one, and prototype names are ignored", async () => {
    const inherited = Object.create({ agentproto: { approvalCards: { signoff: { title: "inherited" } } } })
    expect(await cardOf({ id: "wf-g", steps: [{ id: "signoff", kind: "approval", prompt: "p" }], metadata: inherited } as never, {})).toBeUndefined()
    const cards = JSON.parse('{"constructor":{"title":"x"},"__proto__":{"title":"y"},"prototype":{"title":"z"}}')
    expect(await cardOf(handleOf("wf-h", cards, ["constructor", "prototype"]), {})).toBeUndefined()
    const names = JSON.parse('{"signoff":{"args":{"__proto__":"$input.release","constructor":"x","ok":"$input.release"}}}')
    expect(Object.keys((await cardOf(handleOf("wf-i", names), { release: "r" }))?.args ?? {})).toEqual(["ok"])
  })

  it("one line is said, once, for the declarations that name no approval step", () => {
    const warns: string[] = []
    compileWorkflow(handleOf("wf-j", { signoff: { title: "ok" }, ghost: {}, other: {} }), opts(warns))
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain("'ghost'")
    expect(warns[0]).toContain("'other'")
    const quiet: string[] = []
    compileWorkflow(handleOf("wf-k", { signoff: {} }), opts(quiet))
    expect(quiet).toEqual([])
  })

  it("a card that throws never stops the step: it is just not offered", async () => {
    let seen: ApprovalRequest | undefined
    const result = await runWorkflow({
      workflow: { id: "wf-l", steps: [{ kind: "approval", id: "signoff", prompt: () => "p", card: () => { throw new Error("no") } }] },
      input: {},
      approve: req => { seen = req; return true },
    })
    expect(seen?.card).toBeUndefined()
    expect(result.bindings.steps.signoff).toMatchObject({ approved: true })
  })

  it("a sub-workflow's step uses the child's declaration", async () => {
    const child = handleOf("wf-child", { signoff: { args: { who: "child" } } })
    const parent = { id: "wf-parent", steps: [{ id: "sub", kind: "subworkflow", workflow: "wf-child" }], metadata: { agentproto: { approvalCards: { signoff: { args: { who: "parent" } } } } } } as never
    const seen: ApprovalRequest[] = []
    await runWorkflow({ workflow: compileWorkflow(parent, { ...opts(), workflows: { "wf-child": child } }), input: { release: "r" }, approve: req => { seen.push(req); return true } })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.workflowId).toBe("wf-child")
    expect(seen[0]!.card?.args.who).toEqual({ available: true, value: "child" })
  })
})

describe("a declaration and the `finally` steps", () => {
  it("a declaration for an approval step in `finally` is honoured and is not reported as ignored", async () => {
    const warns: string[] = []
    const handle = {
      id: "wf-fin",
      steps: [{ id: "main", kind: "approval", prompt: "Main?", approvers: [] }],
      finally: [{ id: "cleanup", kind: "approval", prompt: "Clean up?", approvers: [] }],
      metadata: { agentproto: { approvalCards: { cleanup: { args: { x: "$input.x" } } } } },
    } as never
    compileWorkflow(handle, opts(warns))
    expect(warns).toEqual([])
  })
})

describe("sections in a declared value", () => {
  const render = async (value: string, input: unknown) => {
    const card = await cardOf(handleOf("wf-sec", { signoff: { args: { v: value } } }), input)
    return card?.args.v
  }
  it("a conditional section on a reference that is not there is reported unavailable", async () => {
    expect(await render("{{#input.flag}}shown{{/input.flag}}", {})).toEqual({ available: false })
    expect(await render("{{#input.flag}}shown{{/input.flag}}", { flag: true })).toEqual({ available: true, value: "shown" })
  })
  it("an inverted section on an absent reference is the author handling absence: it renders", async () => {
    expect(await render("{{^input.flag}}no flag{{/input.flag}}", {})).toEqual({ available: true, value: "no flag" })
  })
})
