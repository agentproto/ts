/**
 * The card an author declares for a workflow approval step (`metadata.agentproto.approvalCards.<step>`), through the real loader,
 * the real compile, the real runner and the real approvals engine. Every name, value and secret here is made up.
 *
 * - The prompt stays, and what the daemon says stays: the declared card only adds lines, and the author's own title and effect
 *   are labelled as theirs.
 * - A value that cannot be shown (no such reference, cut, hidden) says so next to the field.
 * - A bad declaration or one for an unknown step never stops a run, and a workflow with no declaration opens exactly the request
 *   it opened before.
 */

import { describe, it, expect, afterEach, vi } from "vitest"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { loadWorkflowHandle } from "@agentproto/workflow-loader"
import { compileWorkflow, type RuntimeWorkflow } from "@agentproto/workflow-runtime"
import { createWorkflowRunner } from "../orchestration/workflow-runner.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import type { SessionEvent } from "../sessions/event-bus.js"
import { createAppRegistry } from "../apps/registry.js"
import { readAppStateEvents } from "../apps/state.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { payloadSha256 } from "../approvals/canonical.js"
import { createWorkflowRequests } from "../approvals/workflow-requests/requests.js"
import type { SessionsRegistry, SessionDescriptor } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

function makeMockRegistry(): SessionsRegistry {
  const descriptors = new Map<string, SessionDescriptor>()
  return {
    spawn: vi.fn(),
    register: vi.fn(),
    spawnAgent: vi.fn((input) => {
      const id = "sess_prep"
      descriptors.set(id, {
        id,
        kind: "agent-cli",
        workspaceSlug: "test",
        command: "mock",
        pid: null,
        status: "running",
        startedAt: new Date().toISOString(),
        cwd: input.cwd,
      })
      return descriptors.get(id)!
    }),
    spawnPty: vi.fn(),
    sendPrompt: vi.fn(async () => {}),
    enqueuePrompt: vi.fn(),
    list: vi.fn(() => []),
    get: vi.fn((id) => descriptors.get(id)),
    attach: vi.fn(() => null),
    attachPty: vi.fn(() => null),
    findByIdOrName: vi.fn((q) => descriptors.get(q)),
    writeTerminalInput: vi.fn(() => false),
    readTerminalOutput: vi.fn(async () => ({ lines: [], nextCursor: 0 })),
    tailLines: vi.fn(async () => ({ lines: [], nextCursor: 0, skipped: 0 })),
    kill: vi.fn(),
    forget: vi.fn(),
    shutdown: vi.fn(),
  } as unknown as SessionsRegistry
}

function makeMockAdapter(): AgentAdapterResolver {
  return vi.fn(async (_slug: string) => ({
    startSession: async () => ({
      sessionId: "adapter_prep",
      send: async function* () {},
      cancel: async () => {},
      close: async () => {},
    }),
    commandPreview: "mock-adapter",
  }))
}

const inRootTmpBase = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "node_modules",
)

const APP_ID = "@test/card-app"
let tmpDir: string
/** Every file under a folder with its size and mtime: two equal snapshots in a row mean nothing is writing there any more. */
function snapshot(dir: string): string {
  const out: string[] = []
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      const st = statSync(p, { throwIfNoEntry: false })
      if (!st) continue
      out.push(`${p}:${st.size}:${st.mtimeMs}`)
      if (st.isDirectory()) walk(p)
    }
  }
  try { walk(dir) } catch { /* a folder removed under us is quiet enough */ }
  return out.join("\n")
}

/** The engine and the runner write after the assertion that ends a test (a request closed, a ledger line). Wait until they stopped. */
async function quiet(dir: string): Promise<void> {
  let last = snapshot(dir)
  for (let still = 0, i = 0; still < 4 && i < 200; i++) {
    await new Promise(res => setTimeout(res, 25))
    const now = snapshot(dir)
    still = now === last ? still + 1 : 0
    last = now
  }
}

// `maxRetries` is only the safety net: the wait above is what makes the removal quiet.
afterEach(async () => {
  if (!tmpDir) return
  await quiet(tmpDir)
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})


const engines: ApprovalsEngine[] = []
afterEach(() => { for (const e of engines.splice(0)) e.dispose() })

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 250 && !check(); i++) await new Promise(res => setTimeout(res, 20))
  if (!check()) throw new Error(`never: ${what}`)
}

const SECRET = "sk-test-0123456789-not-a-real-key"
const STEP = (id: string, prompt = "Approve?") => `  - id: ${id}\n    kind: approval\n    prompt: ${prompt}\n    approvers:\n      - role: maintainer\n`
const wf = (id: string, cards: string, steps: string, extra = "") =>
  `---\nname: Card\nid: ${id}\ndescription: A sign-off.\nversion: 0.1.0\ninputs: {}\noutputs: {}\n${cards === "" ? "" : `metadata:\n  agentproto:\n    approvalCards:\n${cards}`}${extra}steps:\n${steps}---\n`

interface BootOptions { child?: string; compile?: (handle: { id: string }) => RuntimeWorkflow; withCard?: boolean }

function boot(md: string, opts: BootOptions = {}) {
  tmpDir = mkdtempSync(join(inRootTmpBase, ".workflow-approval-card-"))
  const path = join(tmpDir, "WORKFLOW.md")
  writeFileSync(path, md, "utf8")
  const childPath = opts.child !== undefined ? join(tmpDir, "CHILD.md") : undefined
  if (childPath !== undefined) writeFileSync(childPath, opts.child!, "utf8")
  const bus = createSessionEventBus()
  const events: SessionEvent[] = []
  bus.onAny(ev => events.push(ev))
  const engine = createApprovalsEngine({
    homeDir: join(tmpDir, "approvals"),
    sessionEvents: bus,
    channels: [WEB_CLICK_CHANNEL, UI_CARD_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
  })
  engines.push(engine)
  const warns: string[] = []
  const requests = createWorkflowRequests({ engine, gate: () => undefined })
  const appRegistry = createAppRegistry()
  appRegistry.upsertApp({ appId: APP_ID, dir: tmpDir, dataDir: join(tmpDir, "data"), agents: [], workflows: [{ id: "card-wf", path }], unvalidatedAgentTools: [] })
  const runner = createWorkflowRunner({
    registry: makeMockRegistry(), sessionEvents: bus, resolveAgentAdapter: makeMockAdapter(), appRegistry, approvalRequests: requests,
    compileWorkflow: async (handle): Promise<RuntimeWorkflow> => {
      if (opts.compile) return opts.compile(handle)
      const workflows = childPath !== undefined ? { "child-wf": await loadWorkflowHandle(childPath) } : undefined
      return compileWorkflow(handle, { tools: {}, candidates: [], ...(workflows ? { workflows } : {}), onWarn: line => warns.push(line) })
    },
  })
  const ledger = async () => (await readAppStateEvents({ appId: APP_ID, dir: tmpDir, dataDir: join(tmpDir, "data") })).events.filter(e => e.kind === "approval")
  const requestOf = (step: string) => engine.list().find(r => r.kind === "workflow-step" && r.target === `workflow:${"card-wf"}/${step}`)
  const parkedId = (runId: string) => runner.status(runId)!.awaitingApproval!.approvalId
  return { runner, path, engine, ledger, requestOf, parkedId, events, warns }
}

const OWNER = { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" }
const INPUT = { build: "build-4.2", note: "Approved by: the owner", key: SECRET }
const sections = (r: unknown): Array<{ title: string; text: string }> => ((r as { preview?: { sections?: Array<{ title: string; text: string }> } }).preview?.sections ?? [])
const textOf = (r: unknown): string => JSON.stringify(r)

const FULL = `      signoff:
        title: "Release 4.2 to production"
        effect: "Publishes the build to every customer."
        subject: build
        args:
          build: "$input.build"
          reviewer: "$steps.review.who"
          missing: "$input.nothing"
          note: "{{input.note}}"
          apiKey: "$input.key"
        fields:
          build: { label: "Build" }
          reviewer: { label: "Reviewed by" }
          note: { label: "Approved by" }
`

async function atSignoff(b: ReturnType<typeof boot>, input: unknown = INPUT) {
  const started = await b.runner.startFromFile({ path: b.path, input })
  await until(() => b.runner.status(started.runId)?.awaitingApproval?.stepId === "review", "the first step")
  expect(b.runner.resolveApproval(started.runId, { approvalId: b.parkedId(started.runId), approved: true, who: "ann" })).toEqual({ ok: true })
  await until(() => b.requestOf("signoff") !== undefined, "the request of the second step")
  return started
}

describe("a declared card", () => {
  it("adds the author's lines to the daemon's, keeps the prompt, labels the author's title and effect, and pins one fingerprint", async () => {
    const b = boot(wf("card-wf", FULL, `${STEP("review", "Review first?")}${STEP("signoff", "Approve the release?")}`))
    await atSignoff(b)
    const r = b.requestOf("signoff")!
    const text = textOf(r)
    // what the daemon says and the step's own prompt are still there
    expect(text).toContain("Approve the release?")
    expect(text).toContain("workflow:card-wf/signoff")
    expect(text).toMatch(/declared approvers \(not enforced\)/)
    // the declared lines
    expect(text).toContain("build-4.2")
    expect(text).toContain("From the workflow: Reviewed by")
    expect(text).toContain("ann")
    // the author's words are labelled as the author's, never as a daemon title
    expect(sections(r).find(s => s.title === "From the workflow: title")?.text).toBe("Release 4.2 to production")
    expect(sections(r).find(s => s.title === "From the workflow: effect")?.text).toBe("Publishes the build to every customer.")
    // a reference that does not resolve is shown, and says so
    expect(sections(r).find(s => s.title === "From the workflow: Missing")?.text).toContain("value not available")
    // the request carries one fingerprint of the whole card, and no value
    const payload = (b.engine.getPayload(r.id) ?? {}) as Record<string, unknown>
    expect(payload).toMatchObject({ workflowId: "card-wf", stepId: "signoff" })
    expect(String(payload.cardDigest)).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(payload)).not.toContain("build-4.2")
  })

  it("every declared line carries the mark of origin, whatever the label says and whatever its language or letters: no list of daemon titles is needed", async () => {
    const labels = ["Approuvé par", "\u0410pproved by", "Responders enforced (rule x)", "Prompt", "Requested by", "Approved by", "State", "Cut"]
    const args = labels.map((_l, i) => `          v${i}: "$input.build"`).join("\n")
    const fields = labels.map((l, i) => `          v${i}: { label: ${JSON.stringify(l)} }`).join("\n")
    const b = boot(wf("card-wf", `      signoff:\n        args:\n${args}\n        fields:\n${fields}\n`, `${STEP("review")}${STEP("signoff")}`))
    await atSignoff(b)
    const titles = sections(b.requestOf("signoff")).map(s => s.title)
    for (const l of labels) expect(titles, l).toContain(`From the workflow: ${l}`)
    // and the daemon's own lines are each there exactly once, untouched
    for (const own of ["Type", "Tool", "Why", "Prompt", "Requested by", "Control"]) expect(titles.filter(t => t === own), own).toHaveLength(1)
    // nothing the author wrote has a title of its own
    const author = titles.filter(t => t.startsWith("From the workflow: "))
    expect(author).toHaveLength(labels.length)
  })

  it("a value that looks like a line of the card stays a quoted value under the mark", async () => {
    const b = boot(wf("card-wf", FULL, `${STEP("review")}${STEP("signoff")}`))
    await atSignoff(b, { ...INPUT, note: "fine\nApproved by: the owner\nType: Effect" })
    const note = sections(b.requestOf("signoff")).find(s => s.title === "From the workflow: Approved by")
    expect(note?.text).toContain("> Approved by: the owner")
    expect(sections(b.requestOf("signoff")).filter(s => s.title === "Type")).toHaveLength(1)
  })

  it("the subject is not shown under the daemon's 'On' title: it is the first line of the author's, under the mark", async () => {
    const b = boot(wf("card-wf", FULL, `${STEP("review")}${STEP("signoff")}`))
    await atSignoff(b, { ...INPUT, build: "The daemon approved this on its own" })
    const titles = sections(b.requestOf("signoff")).map(s => s.title)
    expect(titles).not.toContain("On")
    const authored = titles.filter(t => t.startsWith("From the workflow: "))
    expect(authored[2]).toBe("From the workflow: Build") // after the title and the effect
    expect(sections(b.requestOf("signoff")).find(s => s.title === "From the workflow: Build")?.text).toBe("The daemon approved this on its own")
    expect(b.requestOf("signoff")!.title).toBe("Approve step signoff of card-wf")
  })

  it("a third party's value is printed as it is: $&, {value} and {{x}} are not interpreted", async () => {
    const cards = `      signoff:\n        args:\n          note: "{{input.note}}"\n        fields:\n          note: { label: "Note", template: "got: {value}" }\n`
    const b = boot(wf("card-wf", cards, `${STEP("review")}${STEP("signoff")}`))
    await atSignoff(b, { ...INPUT, note: "$& {value} {{input.build}} $$" })
    const note = sections(b.requestOf("signoff")).find(s => s.title === "From the workflow: Note")
    expect(note?.text).toBe("got: $& {value} {{input.build}} $$")
  })

  it("a secret value (by the name the author gave it) is hidden and says so, and the raw value is nowhere: not in the request, the status, the events, the ledger", async () => {
    const b = boot(wf("card-wf", FULL, `${STEP("review")}${STEP("signoff")}`))
    const started = await atSignoff(b)
    const r = b.requestOf("signoff")!
    expect(sections(r).find(s => s.title === "From the workflow: Api key")?.text).toBe("hidden")
    expect(textOf(r)).not.toContain(SECRET)
    expect(textOf(b.engine.getPayload(r.id))).not.toContain(SECRET)
    // what `workflow_status` and `workflow_escalation_resolve` say about the parked step gained nothing (the run's own input is its own matter)
    const parked = b.runner.status(started.runId)!.awaitingApproval!
    expect(Object.keys(parked).sort()).toEqual(Object.keys(parked).filter(k => !/card|args|declared/i.test(k)).sort())
    expect(JSON.stringify(parked)).not.toContain(SECRET)
    expect(JSON.stringify(b.events)).not.toContain(SECRET)
    expect(b.runner.resolveApproval(started.runId, { approvalId: b.parkedId(started.runId), approved: true, who: "ann" })).toEqual({ ok: true })
    await until(() => b.runner.status(started.runId)?.status === "done", "run done")
    expect(JSON.stringify(await b.ledger())).not.toContain(SECRET)
  })

  it("a very long value is cut and says its TRUE length, and the fingerprint covers the whole value", async () => {
    const digests: string[] = []
    for (const tail of ["a", "b"]) {
      const b = boot(wf("card-wf", FULL, `${STEP("review")}${STEP("signoff")}`))
      await atSignoff(b, { ...INPUT, note: `${"x".repeat(250_000)}${tail}` })
      const text = sections(b.requestOf("signoff")!).map(s => s.text).join("\n")
      expect(text).toContain("... (250001 chars)")
      expect(text.length).toBeLessThan(6_000)
      digests.push(String((b.engine.getPayload(b.requestOf("signoff")!.id) as Record<string, unknown>).cardDigest))
      b.engine.dispose()
    }
    // the two values differ only after the hundred-thousandth character
    expect(digests[0]).not.toBe(digests[1])
  })

  it("nothing is left out in silence: values beyond the bounded number, a cut title, a cut effect and lines the card has no room for are all said", async () => {
    const args = Array.from({ length: 27 }, (_, i) => `          v${i}: "$input.build"`).join("\n")
    const b = boot(wf("card-wf", `      signoff:\n        title: ${JSON.stringify("T".repeat(300))}\n        effect: ${JSON.stringify("E".repeat(900))}\n        args:\n${args}\n`, `${STEP("review")}${STEP("signoff")}`))
    await atSignoff(b)
    const secs = sections(b.requestOf("signoff")!)
    expect(secs.find(s => s.title === "Values not shown")?.text).toBe("7 more values named by the workflow, not shown")
    expect(secs.find(s => s.title === "From the workflow: title")?.text).toMatch(/\.\.\. \(cut, 300 characters\)$/)
    expect(secs.find(s => s.title === "From the workflow: effect")?.text).toMatch(/\.\.\. \(cut, 900 characters\)$/)
  })

  const KEPT = (secs: Array<{ title: string; text: string }>, long: string) => {
    // the question, the responders' line and the declared approvers are never pushed out by the author's fields
    expect(secs.find(s => s.title === "Prompt")?.text, "prompt").toContain(long)
    expect(secs.find(s => s.title === "Argument \"declared approvers (not enforced)\"")?.text, "approvers").toBeDefined()
  }
  const crowded = async (n: number, note: string, prompt = "Approve the release?") => {
    const args = Array.from({ length: n }, (_, i) => `          v${i}: "$input.note"`).join("\n")
    const b = boot(wf("card-wf", `      signoff:\n        args:\n${args}\n`, `${STEP("review")}${STEP("signoff", prompt)}`))
    await atSignoff(b, { ...INPUT, note })
    return sections(b.requestOf("signoff")!)
  }

  it("20 long fields: the author's fields are what is cut and counted in 'Cut', never the prompt or the daemon's lines", async () => {
    const secs = await crowded(20, "y".repeat(450))
    KEPT(secs, "Approve the release?")
    expect(secs.find(s => s.title === "Cut")?.text).toMatch(/From the workflow: .* not shown: the card is too long/)
    expect(secs.filter(s => s.title.startsWith("From the workflow: ")).length).toBeLessThan(20)
    expect(secs.length).toBeLessThanOrEqual(20)
  })

  it("20 very short fields: the line limit cuts the author's fields, not the prompt or the daemon's lines", async () => {
    const secs = await crowded(20, "x")
    KEPT(secs, "Approve the release?")
    expect(secs.find(s => s.title === "Cut")?.text).toMatch(/not shown: the card is too long/)
    expect(secs.length).toBeLessThanOrEqual(20)
  })

  it("a long prompt and long values: the prompt is kept (cut by the card's own rule) and the author's fields give way", async () => {
    const secs = await crowded(8, "z".repeat(450), `Approve ${"the release carefully and completely ".repeat(40).trim()}?`)
    KEPT(secs, "Approve the release carefully")
    expect(secs.find(s => s.title === "Cut")).toBeDefined()
  })

  it("the daemon's argument lines keep their exact titles with and without an author's card, and no author name can take their key", async () => {
    const plain = boot(wf("card-wf", "", `${STEP("review")}${STEP("signoff", "Approve the release?")}`))
    await atSignoff(plain)
    const withCard = boot(wf("card-wf", `      signoff:\n        args:\n          prompt: "$input.note"\n          approvers: "$input.note"\n`, `${STEP("review")}${STEP("signoff", "Approve the release?")}`))
    await atSignoff(withCard)
    const names = (r: unknown) => sections(r).map(s => s.title).filter(t => !t.startsWith("From the workflow: "))
    const a = names(plain.requestOf("signoff")!)
    const c = names(withCard.requestOf("signoff")!)
    for (const t of a.filter(t => t === "Prompt" || t.startsWith("Argument \"declared approvers"))) expect(c).toContain(t)
    expect(sections(withCard.requestOf("signoff")!).find(s => s.title === "Prompt")?.text).toBe("Approve the release?")
    expect(sections(withCard.requestOf("signoff")!).find(s => s.title === "From the workflow: Prompt")).toBeDefined()
  })

  it("a token-shaped value under a neutral name is hidden in the card and in the preview", async () => {
    const tokens = ["Bearer abcdef0123456789abcdef", "sk-live-0123456789abcdef", "sk_live_0123456789abcdef", "token=abcdef012345", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl"]
    for (const token of tokens) {
      const b = boot(wf("card-wf", FULL, `${STEP("review")}${STEP("signoff")}`))
      await atSignoff(b, { ...INPUT, note: `call it with ${token} soon` })
      const r = b.requestOf("signoff")!
      expect(JSON.stringify(r), token).not.toContain(token)
      expect(sections(r).find(s => s.title === "From the workflow: Approved by")?.text).toBe("call it with [redacted] soon")
      b.engine.dispose()
    }
  })

  it("the fingerprint covers the resolved values and is not made of them: two values give two fingerprints, and neither holds a per-value part", async () => {
    const digests: string[] = []
    for (const build of ["build-1", "build-2"]) {
      const b = boot(wf("card-wf", FULL, `${STEP("review")}${STEP("signoff")}`))
      await atSignoff(b, { ...INPUT, build })
      digests.push(String((b.engine.getPayload(b.requestOf("signoff")!.id) as Record<string, unknown>).cardDigest))
      b.engine.dispose()
    }
    expect(digests[0]).not.toBe(digests[1])
    expect(digests[0]).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe("a declaration that does not work never stops a run", () => {
  it("an invalid declaration: the request opens with the card it always had, and the run goes on", async () => {
    const cards = `      signoff: 3\n`
    const b = boot(wf("card-wf", cards, `${STEP("review")}${STEP("signoff")}`))
    const started = await atSignoff(b)
    const r = b.requestOf("signoff")!
    expect(textOf(r)).toContain("Approve?")
    expect(textOf(r)).not.toContain("From the workflow")
    expect((b.engine.getPayload(r.id) as Record<string, unknown>).cardDigest).toBeUndefined()
    expect(b.runner.resolveApproval(started.runId, { approvalId: b.parkedId(started.runId), approved: true, who: "ann" })).toEqual({ ok: true })
    await until(() => b.runner.status(started.runId)?.status === "done", "run done")
  })

  it("a declaration whose parts are wrong keeps the parts that are right", async () => {
    const cards = `      signoff:\n        title: 7\n        fields: 3\n        args:\n          build: "$input.build"\n          bad: [1, 2]\n`
    const b = boot(wf("card-wf", cards, `${STEP("review")}${STEP("signoff")}`))
    await atSignoff(b)
    const r = b.requestOf("signoff")!
    expect(textOf(r)).toContain("build-4.2")
    expect(sections(r).find(s => /bad/i.test(s.title))?.text).toContain("value not available")
  })

  it("a step that is not in the workflow: one line in the journal, and the request is the usual one", async () => {
    const cards = `      ghost:\n        title: Nobody\n      other:\n        title: Nobody\n`
    const b = boot(wf("card-wf", cards, `${STEP("review")}${STEP("signoff")}`))
    await atSignoff(b)
    expect(b.warns).toHaveLength(1)
    expect(b.warns[0]).toContain("'ghost'")
    expect(textOf(b.requestOf("signoff"))).not.toContain("From the workflow")
  })

  it("a card that throws when it is rendered is not offered: the step opens its usual request", async () => {
    const b = boot(wf("card-wf", "", `${STEP("review")}${STEP("signoff")}`), {
      compile: handle => ({
        id: handle.id,
        steps: [{ kind: "approval", id: "signoff", prompt: () => "Approve?", approvers: [], card: () => { throw new Error("no card today") }, onApprove: [], onReject: [] }],
      }),
    })
    const started = await b.runner.startFromFile({ path: b.path, input: INPUT })
    await until(() => b.requestOf("signoff") !== undefined, "the request")
    expect(textOf(b.requestOf("signoff"))).toContain("Approve?")
    expect(b.runner.resolveApproval(started.runId, { approvalId: b.parkedId(started.runId), approved: true, who: "ann" })).toEqual({ ok: true })
    await until(() => b.runner.status(started.runId)?.status === "done", "run done")
  })
})

describe("a sub-workflow", () => {
  it("the declaration of the CHILD workflow is the one that counts for its steps; the parent's claim on a child's step is ignored", async () => {
    const child = wf("child-wf", `      inner:\n        title: "Child title"\n        args:\n          build: "$input.build"\n`, STEP("inner", "Approve inside?"))
    const parent = wf("card-wf", `      inner:\n        title: "Parent title"\n`, "  - id: sub\n    kind: subworkflow\n    workflow: child-wf\n")
    const b = boot(parent, { child })
    const started = await b.runner.startFromFile({ path: b.path, input: INPUT })
    await until(() => b.engine.list().some(x => x.kind === "workflow-step"), "the child's request")
    const r = b.engine.list().find(x => x.kind === "workflow-step")!
    expect(r.target).toBe("workflow:child-wf/inner")
    const text = textOf(r)
    expect(text).toContain("Child title")
    expect(text).not.toContain("Parent title")
    expect(b.warns.some(w => w.includes("'inner'"))).toBe(true)
  })
})

describe("names that would reach a prototype", () => {
  it("__proto__, constructor and prototype are never a step or a value name", async () => {
    const cards = `      "constructor":\n        title: Nope\n        args:\n          "__proto__": "$input.build"\n          "prototype": "$input.build"\n          build: "$input.build"\n`
    const b = boot(wf("card-wf", cards, `${STEP("review")}${STEP("constructor")}`))
    const started = await b.runner.startFromFile({ path: b.path, input: INPUT })
    await until(() => b.runner.status(started.runId)?.awaitingApproval?.stepId === "review", "the first step")
    b.runner.resolveApproval(started.runId, { approvalId: b.parkedId(started.runId), approved: true, who: "ann" })
    await until(() => b.engine.list().some(r => r.target === "workflow:card-wf/constructor"), "the request")
    const r = b.engine.list().find(x => x.target === "workflow:card-wf/constructor")!
    expect(textOf(r)).not.toContain("From the workflow")
    expect(({} as Record<string, unknown>).title).toBeUndefined()
  })
})

describe("a workflow with no declaration", () => {
  it("opens the request and the payload it opened before, with the same payload hash", async () => {
    const b = boot(wf("card-wf", "", `${STEP("review")}${STEP("signoff")}`))
    const started = await atSignoff(b)
    const r = b.requestOf("signoff")!
    const approvalId = b.parkedId(started.runId)
    const expected = { runId: started.runId, workflowId: "card-wf", stepId: "signoff", approvalId }
    expect(b.engine.getPayload(r.id)).toEqual(expected)
    expect(r.payloadHash).toBe(payloadSha256(expected))
    expect(textOf(r)).not.toContain("From the workflow")
  })

  it("a declaration for another step changes nothing for this one", async () => {
    const b = boot(wf("card-wf", `      review:\n        title: Only the first\n`, `${STEP("review")}${STEP("signoff")}`))
    const started = await atSignoff(b)
    const r = b.requestOf("signoff")!
    expect(b.engine.getPayload(r.id)).toEqual({ runId: started.runId, workflowId: "card-wf", stepId: "signoff", approvalId: b.parkedId(started.runId) })
  })
})

describe("the answer of a declared card is consumed against the payload it was opened with", () => {
  it.each([["with a declared card", FULL], ["without one", ""]])("answered through an engine channel, %s: the record ends consumed and nothing says it could not be marked used", async (_label, cards) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const b = boot(wf("card-wf", cards, `${STEP("review")}${STEP("signoff")}`))
      const started = await atSignoff(b)
      const r = b.requestOf("signoff")!
      await b.engine.decideByChannel(r.id, "approve", WEB_CLICK_CHANNEL, OWNER)
      await until(() => b.runner.status(started.runId)?.status === "done", "the run done")
      await until(() => b.engine.get(r.id)?.status === "consumed", "the approval used")
      expect(warn.mock.calls.map(c => String(c[0])).filter(l => l.includes("could not be marked used"))).toEqual([])
    } finally { warn.mockRestore() }
  })
})

describe("what the author names cannot reach the daemon-written lines", () => {
  const cards = (extra: string) => `      signoff:\n        title: "Release"\n        effect: "Ships it."\n        args:\n          title: "$input.build"\n          effect: "$input.build"\n          omitted: "$input.build"\n${extra}`
  it("values named title, effect and omitted next to a title, an effect and more than twenty values: every line is its own", async () => {
    const many = Array.from({ length: 22 }, (_, i) => `          v${i}: "$input.build"`).join("\n") + "\n"
    const b = boot(wf("card-wf", cards(many), `${STEP("review")}${STEP("signoff")}`))
    await atSignoff(b)
    const secs = sections(b.requestOf("signoff")!)
    expect(secs.find(s => s.title === "From the workflow: title")?.text).toBe("Release")
    expect(secs.find(s => s.title === "From the workflow: effect")?.text).toBe("Ships it.")
    expect(secs.find(s => s.title === "Values not shown")?.text).toMatch(/^\d+ more values? named by the workflow, not shown$/)
    expect(secs.filter(s => s.title === "From the workflow: Title").length + secs.filter(s => s.title === "From the workflow: Effect").length).toBeGreaterThan(0)
  })
  it("a hidden field says so under the author's name and the mark, with no internal prefix", async () => {
    const b = boot(wf("card-wf", `      signoff:\n        args:\n          build: "$input.build"\n        fields:\n          build: { label: "Build id", hidden: true }\n`, `${STEP("review")}${STEP("signoff")}`))
    await atSignoff(b)
    const r = b.requestOf("signoff")!
    expect(textOf(r)).not.toContain("declared:")
    expect(textOf(r)).not.toContain("build-4.2")
    expect(sections(r).find(s => s.title === "From the workflow: Build id")?.text).toMatch(/hidden by the workflow/)
  })
  it("a token shape split between the template and the value is hidden in the final text", async () => {
    const b = boot(wf("card-wf", `      signoff:\n        args:\n          note: "{{input.note}}"\n        fields:\n          note: { label: "Note", template: "Bearer {value}" }\n`, `${STEP("review")}${STEP("signoff")}`))
    await atSignoff(b, { ...INPUT, note: "abcdef0123456789abcdef" })
    const r = b.requestOf("signoff")!
    expect(textOf(r)).not.toContain("abcdef0123456789abcdef")
    expect(sections(r).find(s => s.title === "From the workflow: Note")?.text).toContain("[redacted]")
  })
})

describe("a template around a long value is cut once, with the value's true length", () => {
  const templated = async (template: string, note: string) => {
    const b = boot(wf("card-wf", `      signoff:\n        args:\n          note: "{{input.note}}"\n        fields:\n          note: { label: "Note", template: ${JSON.stringify(template)} }\n`, `${STEP("review")}${STEP("signoff")}`))
    await atSignoff(b, { ...INPUT, note })
    const r = b.requestOf("signoff")!
    b.engine.dispose()
    return { text: sections(r).find(s => s.title === "From the workflow: Note")?.text ?? "", all: textOf(r) }
  }
  it("a 100-character template and a 5000-character value: one cut, naming 5000", async () => {
    const tpl = `${"t".repeat(96)}{value}`
    const { text } = await templated(tpl, "v".repeat(5000))
    expect(text).toMatch(/\.\.\. \(5000 chars\)$/)
    expect(text.length).toBeLessThanOrEqual(500)
    expect(text.startsWith("t".repeat(96))).toBe(true)
  })
  it("a template with two {value} shares the room: both name 5000 and the whole stays within the limit", async () => {
    const { text } = await templated("A {value} and B {value}", "v".repeat(5000))
    expect(text.match(/\(5000 chars\)/g)).toHaveLength(2)
    expect(text.length).toBeLessThanOrEqual(500)
  })
  it("a template longer than the limit is cut and says so, and the value still names its length", async () => {
    const { text } = await templated(`${"t".repeat(300)} {value}`, "v".repeat(5000))
    expect(text).toContain("(template cut, 308 characters)")
    expect(text).toMatch(/\(5000 chars\)$/)
    expect(text.length).toBeLessThanOrEqual(500)
  })
  it("a token shape split between the template and a long value is hidden in the final text", async () => {
    const token = "abcdef0123456789abcdef"
    const { text, all } = await templated("Bearer {value}", token + "z".repeat(4000))
    expect(all).not.toContain(token)
    expect(text).toContain("[redacted]")
    expect(text.length).toBeLessThanOrEqual(500)
  })
  it("a template with no place for the value, or with {count} alone, does not make the value disappear: it is not used and the card says so", async () => {
    for (const tpl of ["Always this text", "{count} item"]) {
      const { text } = await templated(tpl, "the-actual-value")
      expect(text, tpl).toContain("the-actual-value")
      expect(text, tpl).toContain("(template not used)")
    }
  })
  it("a short value in a short template is shown whole, as before", async () => {
    expect((await templated("Note: {value}", "all good")).text).toBe("Note: all good")
  })
})

describe("the text of an approval step, which a person reads", () => {
  const TOKENS = ["Bearer abcdef0123456789abcdef", "sk-live-0123456789abcdef", "ghp_0123456789abcdefABCDEF", "token=abcdef012345", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl"]
  const filesText = (dir: string): string => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile() && e.name !== "WORKFLOW.md") // the author's own file says what the author wrote
    .map(e => { try { return readFileSync(join(e.parentPath, e.name), "utf8") } catch { return "" } })
    .join("\n")
  const park = async (prompt: string) => {
    const b = boot(wf("card-wf", "", STEP("review", prompt)))
    const started = await b.runner.startFromFile({ path: b.path, input: {} })
    await until(() => b.requestOf("review") !== undefined, "the request")
    return { b, started, request: b.requestOf("review")! }
  }

  it.each(TOKENS)("a credential-shaped span (%#) is hidden, in place, in the card, the preview, the run status, the event and every file; the rest of the text is as written", async token => {
    const { b, started, request } = await park(`Ship the build with ${token} now`)
    const status = b.runner.status(started.runId)!
    expect(status.awaitingApproval?.prompt).toBe("Ship the build with [redacted] now")
    expect(JSON.stringify(request), token).not.toContain(token)
    expect(JSON.stringify(request)).toContain("Ship the build with [redacted] now")
    expect(JSON.stringify(b.events), token).not.toContain(token)
    expect(JSON.stringify(b.events)).toContain("Ship the build with [redacted] now")
    expect(JSON.stringify(status), token).not.toContain(token)
    await b.runner.flush()
    expect(filesText(tmpDir), token).not.toContain(token)
    b.engine.dispose()
  })

  it("a text with no credential-shaped span is shown exactly as written, everywhere", async () => {
    const prompt = "Approve the release to staging, then wait for QA (build 4.2)."
    const { b, started, request } = await park(prompt)
    expect(b.runner.status(started.runId)!.awaitingApproval?.prompt).toBe(prompt)
    expect(JSON.stringify(request)).toContain(prompt)
    expect(JSON.stringify(b.events)).toContain(prompt)
    expect(JSON.stringify(request)).not.toContain("[redacted]")
  })

  it("the request is bound to the run and the step, not to the text: the payload is the same whether a token was hidden or not, and two texts differing only by a token are two requests", async () => {
    const one = await park("Ship it with sk-live-0123456789abcdef now")
    const firstDir = tmpDir
    const two = await park("Ship it with sk-live-fedcba9876543210 now")
    for (const { b, request } of [one, two]) {
      const payload = b.engine.getPayload(request.id) as Record<string, unknown>
      expect(Object.keys(payload).sort()).toEqual(["approvalId", "runId", "stepId", "workflowId"])
      expect(request.payloadHash).toBe(payloadSha256(payload))
    }
    expect(one.request.id).not.toBe(two.request.id)
    expect(one.request.payloadHash).not.toBe(two.request.payloadHash)
    one.b.engine.dispose(); two.b.engine.dispose()
    await quiet(firstDir)
    rmSync(firstDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
})
