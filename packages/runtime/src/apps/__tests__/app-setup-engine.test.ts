/**
 * App setup engine (AIP-53 `setup[]`): idempotence, `when`, optional steps,
 * live `check`, convergence after a lost ledger, named unsupported errors,
 * and reading the older harness ledger format.
 */

import { describe, it, expect } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AppSetupChoiceStep, AppSetupStep } from "@agentproto/app"
import { makeSetupLedger, type SetupLedgerRecord } from "@agentproto/provider-kit"
import { runAppSetup } from "../setup/engine.js"
import { appSetupSlug, makeAppSetupStore, type AppSetupStore } from "../setup/ledger.js"
import { parseSetupRunInput } from "../setup/input.js"
import type { SetupDeps, SetupInput } from "../setup/types.js"

function memStore(initial: SetupLedgerRecord | null = null): AppSetupStore & { record: SetupLedgerRecord | null; writes: number } {
  const s = {
    record: initial,
    writes: 0,
    async read() {
      return s.record
    },
    async write(r: SetupLedgerRecord) {
      s.writes++
      s.record = r
    },
  }
  return s
}

const CHOICE: AppSetupStep = {
  id: "where",
  kind: "choice",
  prompt: "Where?",
  options: [
    { value: "none", label: "None" },
    { value: "cloud", label: "Cloud" },
  ],
  default: "none",
  persist: { answer: "host.kind" },
}
const NAME: AppSetupStep = { id: "name", kind: "prompt", prompt: "Name?" }
const LINK: AppSetupStep = { id: "link", kind: "external", url: "https://example.com/start" }
const PROFILES: AppSetupStep = { id: "login", kind: "auth-profile" }
const CHECK: AppSetupStep = { id: "ping", kind: "check", check: { tool: { id: "daemon_health", expect: { ok: true } } } }

const run = (steps: AppSetupStep[], store: AppSetupStore, input: SetupInput = {}, deps: SetupDeps = {}) =>
  runAppSetup({ appId: "@example/demo-app", appVersion: "1.0.0", steps, store, deps, input })

const statusOf = (r: Awaited<ReturnType<typeof run>>, id: string) => r.steps.find(s => s.id === id)?.status

describe("each supported kind goes pending to done and is not replayed", () => {
  const profiles: SetupDeps = { listAuthProfiles: async () => [{ id: "p1" }] }

  it("prompt, choice, external and auth-profile", async () => {
    const store = memStore()
    const steps = [NAME, CHOICE, LINK, PROFILES]
    const first = await run(steps, store, {}, { listAuthProfiles: async () => [] })
    expect(first.steps.map(s => s.status)).toEqual(["pending", "pending", "pending", "pending"])
    expect(first.state).toBe("required")
    expect(first.steps[1]!.needs).toMatchObject({ type: "answer", default: "none" })
    expect(first.steps[2]!.needs).toMatchObject({ type: "confirm", url: "https://example.com/start" })

    const second = await run(steps, store, { answers: { name: "Ada", where: "cloud", link: true } }, profiles)
    expect(second.steps.map(s => s.status)).toEqual(["done", "done", "done", "done"])
    expect(second.steps.every(s => s.ran || s.satisfiedBy === "probe")).toBe(true)
    expect(second.state).toBe("ready")
    expect(second.answers).toMatchObject({ name: "Ada", "host.kind": "cloud" })
    expect(store.record!.steps.find(s => s.id === "where")).toMatchObject({ status: "done", persistedTo: "answers.host.kind", fingerprint: expect.any(String) })

    // Same inputs again: answers are not asked and nothing runs.
    const third = await run(steps, store, {}, { listAuthProfiles: async () => [] })
    expect(third.steps.map(s => s.status)).toEqual(["done", "done", "done", "done"])
    expect(third.steps.every(s => !s.ran)).toBe(true)
    expect(third.steps.map(s => s.satisfiedBy)).toEqual(["ledger", "ledger", "ledger", "ledger"])
  })

  it("--force replays them", async () => {
    const store = memStore()
    await run([CHOICE], store, { yes: true })
    const forced = await run([CHOICE], store, { force: true, answers: { where: "cloud" } })
    expect(forced.steps[0]).toMatchObject({ status: "done", ran: true })
    expect(forced.answers["host.kind"]).toBe("cloud")
  })

  it("yes applies a default, and never an external confirmation", async () => {
    const store = memStore()
    const r = await run([CHOICE, LINK], store, { yes: true })
    expect(statusOf(r, "where")).toBe("done")
    expect(r.answers["host.kind"]).toBe("none")
    expect(statusOf(r, "link")).toBe("pending")
  })

  it("refuses an answer that is not valid for the step, and an unknown step id", async () => {
    const bad = await run([CHOICE], memStore(), { answers: { where: "mars" } })
    expect(bad.steps[0]!.error?.code).toBe("setup_failed")
    await expect(run([CHOICE], memStore(), { answers: { nope: "x" } })).rejects.toThrow(/no such setup step: nope/)
    await expect(run([CHOICE], memStore(), { only: ["nope"] })).rejects.toThrow(/no such setup step/)
  })

  it("dry-run records nothing", async () => {
    const store = memStore()
    const r = await run([CHOICE], store, { yes: true, dryRun: true })
    expect(r.steps[0]!.status).toBe("done")
    expect(store.writes).toBe(0)
  })
})

describe("review fixes", () => {
  it("an external step records its confirmation under the step id, so a later `when` can read it", async () => {
    const after: AppSetupStep = { id: "after", kind: "prompt", prompt: "Next?", when: { step: "link", equals: true } }
    const r = await run([LINK, after], memStore(), { answers: { link: true, after: "x" } })
    expect(r.answers.link).toBe(true)
    expect(statusOf(r, "after")).toBe("done")
  })

  it("an invalid default is not applied by yes", async () => {
    const bad: AppSetupStep = { id: "flag", kind: "prompt", type: "boolean", prompt: "On?", default: "maybe" }
    const r = await run([bad], memStore(), { yes: true })
    expect(r.steps[0]!.error?.code).toBe("setup_failed")
  })

  it("answers sent as text are read as booleans where a boolean is expected, and stay text elsewhere", async () => {
    const flag: AppSetupStep = { id: "flag", kind: "prompt", type: "boolean", prompt: "On?" }
    const r = await run([flag, NAME, LINK], memStore(), { answers: { flag: "true", name: "true", link: "true" } })
    expect(r.answers).toMatchObject({ flag: true, name: "true", link: true })
    expect(r.state).toBe("ready")
  })

  it("a probe that throws fails its step with a report instead of rejecting the whole run", async () => {
    const other: AppSetupStep = { id: "x", kind: "prompt", prompt: "X?" }
    const store = memStore()
    const r = await run([other, PROFILES], store, { answers: { x: "1" } }, { listAuthProfiles: async () => { throw new Error("store unreadable") } })
    expect(statusOf(r, "x")).toBe("done")
    expect(r.steps[1]!.error?.code).toBe("setup_failed")
    expect(store.record!.steps.find(s => s.id === "x")?.status).toBe("done")
  })

  it("a failed check leaves no entry in the ledger", async () => {
    const store = memStore()
    await run([CHECK], store, {}, { toolAllowed: () => true, callTool: async () => ({ ok: false }) })
    expect(store.record!.steps.find(s => s.id === "ping")).toBeUndefined()
  })
})

describe("when", () => {
  const SECRETLESS_DEPENDENT: AppSetupStep = { id: "key-name", kind: "prompt", prompt: "Key name?", when: { step: "where", equals: "cloud" } }

  it("a false `when` is not-applicable and never blocks ready", async () => {
    const r = await run([CHOICE, SECRETLESS_DEPENDENT], memStore(), { answers: { where: "none" } })
    expect(statusOf(r, "key-name")).toBe("not-applicable")
    expect(r.state).toBe("ready")
  })

  it("a true `when` applies, and changing the answer with --force makes the dependent pending again", async () => {
    const store = memStore()
    const steps = [CHOICE, SECRETLESS_DEPENDENT]
    const a = await run(steps, store, { answers: { where: "cloud", "key-name": "k" } })
    expect(a.state).toBe("ready")
    const b = await run(steps, store, { only: ["where"], force: true, answers: { where: "cloud" } })
    expect(statusOf(b, "key-name")).toBe("done")
    const c = await run(steps, store, { only: ["where"], force: true, answers: { where: "none" } })
    expect(statusOf(c, "key-name")).toBe("not-applicable")
  })

  it("`done: false` runs a step only while the earlier one is not complete", async () => {
    const fallback: AppSetupStep = { id: "fallback", kind: "prompt", prompt: "Fallback?", when: { step: "name", done: false } }
    const r = await run([NAME, fallback], memStore(), { answers: { name: "x" } })
    expect(statusOf(r, "fallback")).toBe("not-applicable")
  })
})

describe("optional steps", () => {
  it("a declined optional step does not block ready and is not re-offered by an unattended run", async () => {
    const store = memStore()
    const optional: AppSetupStep = { id: "extra", kind: "prompt", prompt: "Extra?", optional: true }
    const first = await run([NAME, optional], store, { answers: { name: "x" }, decline: ["extra"] })
    expect(statusOf(first, "extra")).toBe("declined")
    expect(first.state).toBe("ready")
    const again = await run([NAME, optional], store, { yes: true })
    expect(statusOf(again, "extra")).toBe("declined")
    expect(again.steps[1]!.ran).toBe(false)
    // an explicit re-run offers it again
    const offered = await run([NAME, optional], store, { only: ["extra"] })
    expect(statusOf(offered, "extra")).toBe("pending")
    expect(offered.state).toBe("ready")
  })

  it("a step that is not optional cannot be declined", async () => {
    const r = await run([NAME], memStore(), { decline: ["name"] })
    expect(r.errors[0]).toMatchObject({ code: "setup_failed", stepId: "name" })
    expect(r.state).toBe("required")
  })
})

describe("check", () => {
  it("is evaluated on every pass and never ledgered as done", async () => {
    const store = memStore()
    let calls = 0
    const deps: SetupDeps = {
      toolAllowed: () => true,
      callTool: async () => {
        calls++
        return { ok: true }
      },
    }
    const a = await run([CHECK], store, {}, deps)
    const b = await run([CHECK], store, {}, deps)
    expect(calls).toBe(2)
    expect(a.steps[0]).toMatchObject({ status: "done", live: true, ran: true })
    expect(b.steps[0]).toMatchObject({ status: "done", live: true, ran: true })
    expect(store.record!.steps.find(s => s.id === "ping")).toBeUndefined()
  })

  it("a required check that fails fails the pass with setup_failed and stops it; a warn check carries on", async () => {
    const deps: SetupDeps = { toolAllowed: () => true, callTool: async () => ({ ok: false }) }
    const store = memStore()
    const r = await run([CHECK, NAME], store, { yes: true, answers: { name: "x" } }, deps)
    expect(r.errors).toEqual([expect.objectContaining({ code: "setup_failed", stepId: "ping" })])
    expect(r.steps[1]!.ran).toBe(false)
    expect(r.state).toBe("required")

    const warn: AppSetupStep = { ...CHECK, severity: "warn" } as AppSetupStep
    const w = await run([warn, NAME], memStore(), { answers: { name: "x" } }, deps)
    expect(w.errors).toEqual([])
    expect(statusOf(w, "name")).toBe("done")
    expect(w.state).toBe("ready")
  })

  it("a later pass goes ready once the live system does", async () => {
    let ok = false
    const deps: SetupDeps = { toolAllowed: () => true, callTool: async () => ({ ok }) }
    const store = memStore()
    expect((await run([CHECK], store, {}, deps)).state).toBe("required")
    ok = true
    expect((await run([CHECK], store, {}, deps)).state).toBe("ready")
    expect(store.record!.steps.find(s => s.id === "ping")).toBeUndefined()
  })

  it("a tool outside the allowed set is refused", async () => {
    const r = await run([CHECK], memStore(), {}, { toolAllowed: () => false, callTool: async () => ({ ok: true }) })
    expect(r.steps[0]!.error?.code).toBe("setup_failed")
  })

  it("a check whose `when` is false is not-applicable and is never written to the ledger", async () => {
    const gated: AppSetupStep = { id: "gated", kind: "check", check: { tool: { id: "daemon_health" } }, when: { step: "where", equals: "cloud" } }
    const store = memStore()
    const r = await run([CHOICE, gated], store, { answers: { where: "none" } })
    expect(statusOf(r, "gated")).toBe("not-applicable")
    expect(store.record?.steps.some(s => s.id === "gated")).toBe(false)
  })

  it("a command that is killed or times out is reported with its real message", async () => {
    const cmdCheck: AppSetupStep = { id: "bin", kind: "check", check: { cmd: { run: "sleep 99" } } }
    const r = await run([cmdCheck], memStore(), { allowSetupCmd: true }, { runCommand: async () => { throw new Error("command ended by SIGTERM (timeout 30s)") } })
    expect(r.errors[0]).toMatchObject({ code: "setup_failed", stepId: "bin" })
    expect(r.errors[0]!.message).toContain("SIGTERM (timeout 30s)")
    expect(r.errors[0]!.message).not.toContain("failed to start")
  })

  it("a command check needs explicit consent, and yes does not give it", async () => {
    const cmdCheck: AppSetupStep = { id: "bin", kind: "check", check: { cmd: { run: "true" } } }
    let ran = 0
    const deps: SetupDeps = { runCommand: async () => { ran++; return { exitCode: 0 } } }
    const no = await run([cmdCheck], memStore(), { yes: true }, deps)
    expect(no.errors[0]).toMatchObject({ code: "setup_consent_required", stepId: "bin" })
    expect(no.steps[0]!.command).toBe("true")
    expect(ran).toBe(0)
    const dry = await run([cmdCheck], memStore(), { allowSetupCmd: true, dryRun: true }, deps)
    expect(dry.steps[0]!.command).toBe("true")
    expect(ran).toBe(0)
    const yes = await run([cmdCheck], memStore(), { allowSetupCmd: true }, deps)
    expect(yes.state).toBe("ready")
    expect(ran).toBe(1)
  })
})

describe("a lost ledger converges through the probes", () => {
  it("auth-profile is found satisfied without asking, and a recorded answer survives a changed definition", async () => {
    const deps: SetupDeps = { listAuthProfiles: async () => [{ id: "p" }] }
    const lost = await run([PROFILES], memStore(), {}, deps)
    expect(lost.steps[0]).toMatchObject({ status: "done", ran: false, satisfiedBy: "probe" })
    expect(lost.state).toBe("ready")

    // A disabled profile does not count.
    const none = await run([PROFILES], memStore(), {}, { listAuthProfiles: async () => [{ id: "p", disabled: true }] })
    expect(none.state).toBe("required")

    // The definition changed (new option) but the recorded answer is still valid: not asked again.
    const store = memStore()
    await run([CHOICE], store, { answers: { where: "cloud" } })
    const changed: AppSetupStep = { ...CHOICE, options: [...(CHOICE as AppSetupChoiceStep).options, { value: "edge", label: "Edge" }] } as AppSetupStep
    const r = await run([changed], store, {})
    expect(r.steps[0]).toMatchObject({ status: "done", ran: false, satisfiedBy: "probe" })
    expect(r.answers["host.kind"]).toBe("cloud")
  })

  it("a changed step is the only one that re-runs; a removed step's entry is ignored", async () => {
    const store = memStore()
    await run([NAME, LINK], store, { answers: { name: "x", link: true } })
    const changed: AppSetupStep = { ...LINK, url: "https://example.com/other" } as AppSetupStep
    const r = await run([NAME, changed], store, {})
    expect(r.steps.map(s => [s.id, s.status, s.satisfiedBy ?? null])).toEqual([["name", "done", "ledger"], ["link", "pending", null]])
    const removed = await run([NAME], store, {})
    expect(removed.state).toBe("ready")
  })
})

describe("unsupported steps", () => {
  const cases: [string, AppSetupStep][] = [
    ["cmd", { id: "u", kind: "cmd", cmd: "echo hi" }],
    ["secret prompt", { id: "u", kind: "prompt", type: "secret", prompt: "Token?", persist: { secret_slug: "x/y" } }],
    ["pairing", { id: "u", kind: "pairing", channel: "telegram" }],
    ["oauth", { id: "u", kind: "oauth", secret_slug: "x/y" }],
    ["vendor", { id: "u", kind: "x-thing" }],
    ["env persist", { id: "u", kind: "prompt", prompt: "A?", persist: { env: "A" } }],
  ]
  for (const [label, step] of cases) {
    it(`${label} returns setup_unsupported_step and does not block the other steps`, async () => {
      const store = memStore()
      const r = await run([step, NAME], store, { answers: { name: "x" } })
      expect(r.errors).toEqual([expect.objectContaining({ code: "setup_unsupported_step", stepId: "u" })])
      expect(r.steps[0]!.error?.code).toBe("setup_unsupported_step")
      expect(statusOf(r, "name")).toBe("done")
      expect(r.state).toBe("required")
    })
  }

  it("an optional unsupported step still names the error but does not block ready", async () => {
    const r = await run([{ id: "u", kind: "x-thing", optional: true } as AppSetupStep, NAME], memStore(), { answers: { name: "x" } })
    expect(r.errors[0]!.code).toBe("setup_unsupported_step")
    expect(r.state).toBe("ready")
  })

  it("an unsupported step whose `when` is false is not-applicable, not an error", async () => {
    const r = await run([CHOICE, { id: "u", kind: "pairing", channel: "telegram", when: { step: "where", equals: "cloud" } } as AppSetupStep], memStore(), { answers: { where: "none" } })
    expect(r.errors).toEqual([])
    expect(statusOf(r, "u")).toBe("not-applicable")
  })
})

describe("the ledger on disk", () => {
  it("reads a record written in the older harness format, and rewrites it in the extended one", async () => {
    const home = await mkdtemp(join(tmpdir(), "app-setup-"))
    try {
      const key = { appId: "@example/demo-app", workspaceId: "default", userId: "local" }
      const slug = appSetupSlug(key)
      await mkdir(join(home, "setup"), { recursive: true })
      await writeFile(
        join(home, "setup", `${slug}.json`),
        JSON.stringify({ slug, completedAt: "2026-01-01T00:00:00.000Z", steps: { login: { completedAt: "2026-01-01T00:00:00.000Z" } } }),
      )
      const store = makeAppSetupStore(key, makeSetupLedger({ home }))
      expect((await store.read())!.steps).toEqual([{ id: "login", completedAt: "2026-01-01T00:00:00.000Z" }])
      // The entry has no fingerprint, so it is not trusted; the probe settles the step.
      const r = await run([PROFILES, NAME], store, { answers: { name: "x" } }, { listAuthProfiles: async () => [{ id: "p" }] })
      expect(r.steps[0]).toMatchObject({ status: "done", satisfiedBy: "probe" })
      const after = await store.read()
      expect(after!.steps.find(s => s.id === "login")).toMatchObject({ status: "done", fingerprint: expect.any(String) })
      expect(after).toMatchObject({ appId: "@example/demo-app", workspaceId: "default", userId: "local" })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("keeps one ledger per (app, workspace, user)", () => {
    const a = appSetupSlug({ appId: "@example/demo-app", workspaceId: "w1", userId: "u" })
    const b = appSetupSlug({ appId: "@example/demo-app", workspaceId: "w2", userId: "u" })
    expect(a).not.toBe(b)
    expect(a).not.toContain("/")
  })
})

describe("the tool and the command share one input contract", () => {
  const ok = { appId: "@example/demo-app", only: ["a"], force: true, dryRun: false, yes: true, answers: { a: "x", b: true }, decline: ["c"], allowSetupCmd: true }
  it("accepts the same inputs", () => {
    expect(parseSetupRunInput(ok)).toMatchObject({ ok: true, appId: "@example/demo-app", input: { only: ["a"], answers: { a: "x", b: true }, allowSetupCmd: true } })
  })
  it("refuses an unknown field, a missing appId and a wrongly typed value", () => {
    expect(parseSetupRunInput({ ...ok, extra: 1 }).ok).toBe(false)
    expect(parseSetupRunInput({ only: ["a"] }).ok).toBe(false)
    expect(parseSetupRunInput({ ...ok, answers: { a: 3 } }).ok).toBe(false)
    expect(parseSetupRunInput({ ...ok, force: "yes" }).ok).toBe(false)
  })
})
