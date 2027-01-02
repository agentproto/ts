/**
 * Loads the REAL shipped `repo-maintenance` app's `maintain` WORKFLOW.md
 * (+ its `entry.mjs`) exactly as the daemon would via `workflow_run_file`,
 * and compiles + runs it end to end against a fake `dispatchTool` and a
 * fake agent host — no live daemon, no real branch_gc/worktree_gc
 * execution, no real agent spawn. Mirrors the pattern
 * `worktree-gc-notify-workflow.test.ts` uses for the sibling
 * `@agentproto/worktree` routine.
 */

import { describe, it, expect, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadWorkflowHandle } from "@agentproto/workflow-loader"
import { compileWorkflow, runWorkflow } from "@agentproto/workflow-runtime"
import type { AgentSessionHost } from "@agentproto/workflow-runtime"
import { createDaemonToolRegistry, type DispatchTool } from "../tools/workflow-tool-registry.js"
import { modelRoles } from "../model-roles-tools.js"
import { MODEL_ROLE_PRESETS } from "../model-roles.js"

const WORKFLOW_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "apps",
  "repo-maintenance",
  ".agentproto",
  "workflows",
  "maintain",
  "WORKFLOW.md",
)

const SHA_A = "a".repeat(40) // small residual — reviewed twice (local + remote twin)
const SHA_B = "b".repeat(40) // large residual — never gets a verdict (the "gap")
const BASE_SHA = "c".repeat(40)

function branchGcPlanFixture(withVerdictOnA: boolean, verdictOnB?: { triage: string; agree: boolean | null }) {
  const verdictA = withVerdictOnA
    ? { verdict: { triage: "obsolete", agree: true, reviewer: "repo-maintenance-reviewer" } }
    : {}
  const verdictB = verdictOnB ? { verdict: { ...verdictOnB, reviewer: "repo-maintenance-reviewer" } } : {}
  return {
    mode: "plan",
    plan: {
      repoRoot: "/repo",
      repoName: "repo",
      base: "origin/main",
      baseSha: BASE_SHA,
      scopes: ["local", "remote", "orphan"],
      otherRemoteRefs: 0,
      entries: [
        {
          kind: "local",
          name: "wt/small-residual",
          ref: "refs/heads/wt/small-residual",
          sha: SHA_A,
          date: "2026-01-01T00:00:00Z",
          author: "a",
          subject: "small",
          ageDays: 10,
          class: "review",
          status: "unmerged",
          history: "current",
          ahead: 1,
          behind: 0,
          residualFiles: ["a.txt"],
          residualFileCount: 2,
          ...verdictA,
        },
        {
          kind: "remote",
          name: "wt/small-residual",
          ref: "refs/remotes/origin/wt/small-residual",
          remote: "origin",
          sha: SHA_A, // same tip as the local ref above — must dedupe to ONE review candidate
          date: "2026-01-01T00:00:00Z",
          author: "a",
          subject: "small",
          ageDays: 10,
          class: "review",
          status: "unmerged",
          history: "current",
          ahead: 1,
          behind: 0,
          residualFiles: ["a.txt"],
          residualFileCount: 2,
          ...verdictA,
        },
        {
          kind: "local",
          name: "wt/large-residual",
          ref: "refs/heads/wt/large-residual",
          sha: SHA_B,
          date: "2026-01-01T00:00:00Z",
          author: "b",
          subject: "large",
          ageDays: 20,
          class: "review",
          status: "unmerged",
          history: "current",
          ahead: 5,
          behind: 0,
          residualFiles: ["b1.txt", "b2.txt", "b3.txt", "b4.txt"],
          residualFileCount: 4,
          ...verdictB,
        },
        {
          kind: "local",
          name: "wt/merged-already",
          ref: "refs/heads/wt/merged-already",
          sha: "d".repeat(40),
          date: "2026-01-01T00:00:00Z",
          author: "c",
          subject: "merged",
          ageDays: 30,
          class: "reclaim",
          reclaimReason: "merged",
          status: "merged",
          history: "current",
          ahead: 0,
          behind: 3,
        },
      ],
    },
    summary: {
      byClass: {
        local: { reclaim: 1, review: 2, hold: 0 },
        remote: { reclaim: 0, review: 1, hold: 0 },
        orphan: { reclaim: 0, review: 0, hold: 0 },
      },
      byStatus: {},
    },
  }
}

function mcpResult(value: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

/** Daemon `models` block the fake `model_roles` tool resolves against (reset by each test that sets it). */
let daemonModels: Record<string, unknown> = {}

/** The REAL `model_roles` resolver over an in-memory daemon config — no disk, no workspace layer. */
async function modelRolesResult(inputs: Record<string, unknown>) {
  return mcpResult(
    await modelRoles(inputs as never, { loadCfg: async () => ({ models: daemonModels }) as never, resolveRoot: async () => undefined }),
  )
}

/** What `branch_gc_review_worktree` answers (no real git here). */
function reviewWorktreeResult(inputs: Record<string, unknown>) {
  return mcpResult(inputs.action === "add" ? { path: inputs.path, sha: inputs.sha } : { removed: inputs.paths ?? [] })
}

function fakeAgentHost(spawn: AgentSessionHost["spawn"]): AgentSessionHost {
  return {
    spawn,
    sendPromptAndWait: vi.fn(async () => {}),
    resolveByLabel: vi.fn(() => undefined),
  }
}

/** What `worktree_gc` really returns for a dry run (`makeWorktreeGcRunner`,
 *  cli/src/commands/worktree.ts): `plan` IS the entry array. */
function worktreeGcPlanFixture() {
  const wt = (path: string, cls: "reclaim" | "salvage" | "hold") => ({
    path,
    branch: `wt/${path}`,
    head: "1".repeat(40),
    class: cls,
    tree: "clean",
    integration: { state: "merged" },
    liveness: { state: "idle", sessionCount: 0 },
  })
  return { mode: "plan", plan: [wt("a", "reclaim"), wt("b", "reclaim"), wt("c", "salvage"), wt("d", "hold")] }
}

/** A fake `worktree_gc` that falls back like the real tool: without
 *  `wait: true` a big repo outlasts the 25 s default `waitMs`, so the caller
 *  gets a bare running job instead of the plan / outcomes. */
function fakeWorktreeGc(inputs: Record<string, unknown>, applyOutcomes: Array<Record<string, unknown>> = []) {
  if (inputs.wait !== true) {
    return mcpResult({ jobId: "wgc_test", status: "running", followUp: { tool: "worktree_gc_status", pollAfterMs: 5000 } })
  }
  return mcpResult(inputs.apply ? { mode: "apply", outcomes: applyOutcomes } : worktreeGcPlanFixture())
}


/** A fake `sandbox_checkpoint_gc`: an empty plan, or an empty apply. */
function fakeCheckpointGc(inputs: Record<string, unknown>) {
  const plan = {
    repoRoot: "/repo",
    remote: "origin",
    base: "refs/remotes/origin/main",
    prCheckAvailable: true,
    refs: [],
  }
  const summary = { total: 0, safe: 0, keep: 0, unknown: 0 }
  return mcpResult(
    inputs.apply
      ? { mode: "apply", plan, summary, outcomes: [], applySummary: { status: "noop", deleted: 0, skipped: 0, failed: 0 } }
      : { mode: "plan", plan, summary },
  )
}

/**
 * A mock host that behaves like `SessionsRegistryAgentHost` where the retry
 * path cares: every spawn is indexed under its `stepKey` (`reviewOne[0]`), so
 * a `sessionRef: "reviewOne[{{index}}]"` step resolves to that item's own
 * session. Records every spawn and every prompt sent.
 */
function recordingAgentHost() {
  const byLabel = new Map<string, string>()
  const spawns: Array<{
    id: string
    adapter: string
    stepId?: string
    stepKey?: string
    model?: string
    access?: { profileRef?: string }
    route?: string
  }> = []
  const sends: Array<{ sessionId: string; prompt: string }> = []
  const host: AgentSessionHost = {
    spawn: vi.fn(async (adapter, opts) => {
      const o = opts as {
        stepId?: string
        stepKey?: string
        harness?: { model?: string }
        access?: { profileRef?: string }
        route?: string
      }
      const id = `sess_${spawns.length + 1}`
      spawns.push({ id, adapter, stepId: o.stepId, stepKey: o.stepKey, model: o.harness?.model, access: o.access, route: o.route })
      if (o.stepKey) byLabel.set(o.stepKey, id)
      return id
    }),
    sendPromptAndWait: vi.fn(async (sessionId: string, prompt: string) => {
      sends.push({ sessionId, prompt })
    }),
    resolveByLabel: vi.fn((label: string) => byLabel.get(label)),
  }
  return { host, spawns, sends }
}

describe("repo-maintenance maintain workflow — shape", () => {
  it("loads and compiles with the expected top-level step sequence", async () => {
    const dispatchTool: DispatchTool = vi.fn(async () => mcpResult({}))
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    expect(handle.id).toBe("maintain")
    const stepIds = handle.steps.map(s => `${s.id}:${s.kind}`)
    expect(stepIds).toEqual([
      "modelRoles:tool",
      "worktreeGcPlan:tool",
      "planTargets:transform",
      "branchGcPlanTry:map",
      "branchGcPlan:transform",
      "checkpointGcPlanTry:map",
      "checkpointGcPlan:transform",
      "gcPlanStatus:transform",
      "reviewQueue:transform",
      "reviewCandidatesPlanned:transform",
      "reviewProbeTargets:transform",
      "reviewProbe:map",
      "reviewProbeHealth:transform",
      "reviewCandidates:transform",
      "reviewWorktreePaths:transform",
      "review:map",
      "reviewCleanup:tool",
      "branchGcVerifyTry:map",
      "branchGcVerify:transform",
      "salvageFollowUp:transform",
      "draftPrConfigTargets:transform",
      "draftPrConfig:map",
      "draftPrTargets:transform",
      "draftPrs:map",
      "gaps:transform",
      "verdictLookupTips:transform",
      "verdictRecords:map",
      "reviewedWorktreePaths:transform",
      "leftoverRequests:transform",
      "leftoverTargets:transform",
      "leftoverResolveTry:map",
      "leftoverResolve:transform",
      "worktreeGcApply:tool",
      "branchGcApplyTry:map",
      "branchGcApply:transform",
      "checkpointGcApplyTry:map",
      "checkpointGcApply:transform",
      "approvalScript:transform",
      "runHealth:transform",
      "leftoverQuestions:transform",
      "partFailures:transform",
      "diskSpace:transform",
      "report:transform",
      "notifyPlan:transform",
      "shouldNotify:transform",
      "maybeNotify:branch",
      "notify:map",
      "skip-notify:gate",
      "reportFinal:transform",
      "maybeFail:branch",
      "failRun:gate",
      "runHealthy:gate",
      "runSettled:transform",
    ])
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    expect(compiled.id).toBe("maintain")
  })

  it("maps the notify input to a provider-agnostic transmit_message target", async () => {
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const plan = handle.steps.find(s => s.id === "notifyPlan") as unknown as {
      compute: (b: unknown) => Record<string, unknown>
    }
    const run = (notify: unknown) => plan.compute({ input: { notify }, steps: { report: "REPORT" } })

    // agentpush: source is the agentpush channel, address the recipient.
    expect(run({ provider: "agentpush", alias: "my-ap", address: "alice", source: "whatsapp" })).toMatchObject({
      provider: "agentpush",
      alias: "my-ap",
      source: "whatsapp",
      contactRef: "alice",
      text: "REPORT",
    })
    // Legacy channel: `telegram`/`agentpush` name the provider...
    expect(run({ channel: "telegram", address: "carol" })).toMatchObject({ provider: "telegram", contactRef: "carol" })
    // ...any other value is the agentpush channel (the old meaning).
    expect(run({ channel: "whatsapp", address: "bob" })).toMatchObject({
      provider: "agentpush",
      source: "whatsapp",
      contactRef: "bob",
    })
    // Default provider, and telegram mirrors address into the required source.
    expect(run({ address: "dave" })).toMatchObject({ provider: "telegram", source: "dave", contactRef: "dave" })
    // agentpush never substitutes the recipient for the channel: no source
    // means no send, with a clean skipReason instead of a schema failure.
    const noChannel = run({ provider: "agentpush", alias: "my-ap", address: "erin" })
    expect(noChannel.source).toBeUndefined()
    expect(noChannel.skipReason).toBe("agentpush source/channel required")
    expect(noChannel.targets).toEqual([])
    // `channel: agentpush` names the provider, not a channel: same skip.
    const keywordChannel = run({ channel: "agentpush", alias: "my-ap", address: "frank" })
    expect(keywordChannel.provider).toBe("agentpush")
    expect(keywordChannel.source).toBeUndefined()
    expect(keywordChannel.skipReason).toBe("agentpush source/channel required")
    expect(keywordChannel.targets).toEqual([])
    // A missing address is skipped before any schema validation too.
    expect(run({ provider: "telegram" }).skipReason).toBe("address required")
    // No notify input at all: nothing to check, no skipReason.
    expect(run(undefined).skipReason).toBeUndefined()
    expect(run(undefined).targets).toEqual([true])
  })
})

describe("repo-maintenance maintain workflow — run (fake tools + fake agent)", () => {
  it("dedupes review candidates by tip sha, picks model by residual size, reports gaps, and skips notify with nothing new to say", async () => {
    const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      calls.push({ name, inputs })
      if (name === "worktree_gc") {
        return fakeWorktreeGc(inputs)
      }
      if (name === "branch_gc") {
        branchGcCallCount++
        // 1st call: branchGcPlan. 2nd: branchGcVerify (sha A now has a
        // verdict — simulates the review map having recorded one). 3rd:
        // branchGcApply.
        return mcpResult(branchGcPlanFixture(branchGcCallCount >= 2))
      }
      if (name === "branch_gc_verdict_get") {
        // SHA_A's reviewer recorded a verdict; SHA_B's never does, whatever
        // the workflow tries.
        const missing = inputs.sha !== SHA_A
        return mcpResult({ sha: inputs.sha, found: !missing, missing, record: missing ? null : { sha: inputs.sha } })
      }
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })

    const { host, spawns, sends } = recordingAgentHost()
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({
      workflow: compiled,
      agents: host,
      input: { repoRoot: "/repo", probeReviewer: false, applyMerged: false, applyReviewed: false },
    })

    // One reviewOne spawn per UNIQUE tip sha, not per ref — the local+remote
    // twin of SHA_A must collapse into one reviewer turn.
    const reviewSpawns = spawns.filter(s => s.stepId === "reviewOne")
    expect(reviewSpawns).toHaveLength(2)
    const byModel = new Map(reviewSpawns.map(s => [s.model, s]))
    expect(byModel.get("claude-sonnet-5-5")).toBeDefined() // SHA_A: residualFileCount 2 <= 3 (review.small)
    expect(byModel.get("claude-opus-5-5")).toBeDefined() // SHA_B: residualFileCount 4 > 3 (review.large)

    // SHA_B (no verdict): nudged in its OWN session, then one fresh
    // large-model retry — and still a gap. SHA_A: neither.
    const reviewerOfB = sends.find(s => s.prompt.includes(`(tip ${SHA_B})`))!.sessionId
    const nudges = sends.filter(s => s.prompt.startsWith("You did not call branch_gc_verdict"))
    expect(nudges).toHaveLength(1)
    expect(nudges[0]!.sessionId).toBe(reviewerOfB)
    expect(nudges[0]!.prompt).toContain(SHA_B)
    const retries = spawns.filter(s => s.stepId === "reviewRetryLarge")
    expect(retries).toHaveLength(1)
    expect(retries[0]!.model).toBe("claude-opus-5-5")
    expect(sends.find(s => s.sessionId === retries[0]!.id)!.prompt).toContain(`(tip ${SHA_B})`)
    const checkedShas = calls.filter(c => c.name === "branch_gc_verdict_get").map(c => c.inputs.sha)
    // Per-tip checks inside the review map, plus one record read per tip
    // afterwards for the report's one-line reasons (verdictRecords).
    expect(checkedShas.filter(sha => sha === SHA_A)).toHaveLength(2)
    expect(checkedShas.filter(sha => sha === SHA_B)).toHaveLength(3)

    // branch_gc plan called once up front, once again to verify verdicts,
    // once more as the (dry-run, since applyMerged is false) apply step.
    const branchGcCalls = calls.filter(c => c.name === "branch_gc")
    expect(branchGcCalls).toHaveLength(3)
    expect(branchGcCalls[0]!.inputs).toMatchObject({ apply: false })
    expect(branchGcCalls[2]!.inputs).toMatchObject({ apply: false, includeReviewed: false, scopes: ["local", "remote", "orphan"] })

    const worktreeGcCalls = calls.filter(c => c.name === "worktree_gc")
    expect(worktreeGcCalls).toHaveLength(2)
    expect(worktreeGcCalls[0]!.inputs).toMatchObject({ apply: false, wait: true })
    expect(worktreeGcCalls[1]!.inputs).toMatchObject({ apply: false, wait: true })

    // transmit_message (the notify step) is never dispatched — no notify
    // input was given at all.
    expect(calls.some(c => c.name === "transmit_message")).toBe(false)

    const result = output as { report: string; gaps: Array<{ name: string }>; applyMerged: boolean }
    // No notify input: the report must not grow a skip line.
    expect(result.report).not.toContain("notify skipped")
    expect(result.applyMerged).toBe(false)
    expect(result.gaps).toEqual([{ name: "wt/large-residual", sha: SHA_B, refs: ["refs/heads/wt/large-residual"] }])
    expect(result.report).toMatch(/wt\/large-residual/)
    expect(result.report).toMatch(/applyMerged.*is false|dry run only/i)
    // Worktrees: per-class counts off the real plan shape (P0-1).
    expect(result.report).toContain("4 worktree(s) classified")
    expect(result.report).toContain("reclaim=2 salvage=1 hold=1")
    // Review: the verdict tally, and no stale PLAN.md pointer.
    expect(result.report).toContain("verdicts: obsolete=1 (deletion agreed on 1)")
    expect(result.report).not.toContain("PLAN.md")
  })

  it("applies (apply:true) when applyMerged is true, and notifies when notify is set and there's something to report", async () => {
    const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      calls.push({ name, inputs })
      if (name === "worktree_gc") {
        return fakeWorktreeGc(inputs, [{ path: "/repo/_wt/a", branch: "wt/a", result: "reclaimed" }])
      }
      if (name === "branch_gc") {
        branchGcCallCount++
        if (branchGcCallCount === 3) {
          // branchGcApply: pretend the one reclaim-class entry got deleted.
          return mcpResult({
            mode: "apply",
            outcomes: [{ kind: "local", name: "wt/merged-already", sha: "d".repeat(40), result: "deleted", reclaimReason: "merged" }],
            restoreLog: "/tmp/restore.json",
          })
        }
        return mcpResult(branchGcPlanFixture(branchGcCallCount >= 2))
      }
      if (name === "branch_gc_verdict_get") {
        return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha } })
      }
      if (name === "transmit_message") {
        return mcpResult({ sent: true, bound: false, message_id: "msg-1" })
      }
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })

    const spawn: AgentSessionHost["spawn"] = vi.fn(async () => "sess_x")

    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({
      workflow: compiled,
      agents: fakeAgentHost(spawn),
      input: {
        repoRoot: "/repo",
        applyMerged: true,
        applyReviewed: false,
        notify: { channel: "telegram", address: "chat-1" },
      },
    })

    const branchGcCalls = calls.filter(c => c.name === "branch_gc")
    expect(branchGcCalls[2]!.inputs).toMatchObject({ apply: true, includeReviewed: false })
    const worktreeGcCalls = calls.filter(c => c.name === "worktree_gc")
    expect(worktreeGcCalls[1]!.inputs).toMatchObject({ apply: true, salvageDirty: false, wait: true })
    // The apply runs the SAME plan the review saw, so worktree_gc can skip whatever changed since.
    expect(worktreeGcCalls[1]!.inputs.expectedPlan).toEqual(worktreeGcPlanFixture().plan)

    const notifyCall = calls.find(c => c.name === "transmit_message")
    expect(notifyCall).toBeDefined()
    expect(notifyCall!.inputs.provider).toBe("telegram")
    expect(notifyCall!.inputs.contact_ref).toBe("chat-1")
    expect(notifyCall!.inputs.bind).toBe(false)
    expect(typeof notifyCall!.inputs.text).toBe("string")
    expect(notifyCall!.inputs.text).toMatch(/wt\/large-residual/)

    const result = output as { applyMerged: boolean; report: string }
    expect(result.applyMerged).toBe(true)
    // The apply's real outcomes reach the report, not a background jobId.
    expect(result.report).toContain("worktree_gc: 1 outcome(s) — reclaimed=1")
    // A successful send adds no skip note.
    expect(result.report).not.toContain("notify skipped")
  })

  it("does not fail the run when the notify provider is unconfigured; the report records the skip", async () => {
    const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      calls.push({ name, inputs })
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") {
        branchGcCallCount++
        return mcpResult(branchGcPlanFixture(branchGcCallCount >= 2))
      }
      if (name === "branch_gc_verdict_get") {
        return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha } })
      }
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "transmit_message") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ sent: false, bound: false, error: "telegram_creds_not_configured" }),
            },
          ],
          isError: true,
        }
      }
      throw new Error(`unexpected tool '${name}'`)
    })

    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({
      workflow: compiled,
      agents: fakeAgentHost(vi.fn(async () => "sess_x")),
      input: {
        repoRoot: "/repo",
        applyMerged: false,
        applyReviewed: false,
        notify: { provider: "telegram", address: "chat-1" },
      },
    })

    const notifyCall = calls.find(c => c.name === "transmit_message")
    expect(notifyCall).toBeDefined()
    expect(notifyCall!.inputs.bind).toBe(false)

    const result = output as { report: string }
    expect(result.report).toContain("notify skipped: telegram_creds_not_configured")
  })

  it("dispatches agentpush's channel as source and the recipient as contact_ref", async () => {
    const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      calls.push({ name, inputs })
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") {
        branchGcCallCount++
        return mcpResult(branchGcPlanFixture(branchGcCallCount >= 2))
      }
      if (name === "branch_gc_verdict_get") {
        return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha } })
      }
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "transmit_message") return mcpResult({ sent: true, bound: false, message_id: "m" })
      throw new Error(`unexpected tool '${name}'`)
    })

    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    await runWorkflow({
      workflow: compiled,
      agents: fakeAgentHost(vi.fn(async () => "sess_x")),
      input: {
        repoRoot: "/repo",
        applyMerged: false,
        applyReviewed: false,
        notify: { provider: "agentpush", alias: "my-agentpush", address: "alice", source: "whatsapp" },
      },
    })

    const notifyCall = calls.find(c => c.name === "transmit_message")
    expect(notifyCall).toBeDefined()
    expect(notifyCall!.inputs).toMatchObject({
      provider: "agentpush",
      alias: "my-agentpush",
      source: "whatsapp",
      contact_ref: "alice",
      bind: false,
    })
  })

  it("skips instead of dispatching when the legacy channel is the provider keyword agentpush", async () => {
    const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      calls.push({ name, inputs })
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") {
        branchGcCallCount++
        return mcpResult(branchGcPlanFixture(branchGcCallCount >= 2))
      }
      if (name === "branch_gc_verdict_get") {
        return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha } })
      }
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "transmit_message") return mcpResult({ sent: true, bound: false })
      throw new Error(`unexpected tool '${name}'`)
    })

    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({
      workflow: compiled,
      agents: fakeAgentHost(vi.fn(async () => "sess_x")),
      input: {
        repoRoot: "/repo",
        applyMerged: false,
        applyReviewed: false,
        notify: { channel: "agentpush", alias: "my-agentpush", address: "alice" },
      },
    })

    expect(calls.some(c => c.name === "transmit_message")).toBe(false)
    const result = output as { report: string }
    expect(result.report).toContain("notify skipped: agentpush source/channel required")
  })

  it("applyReviewed applies with includeReviewed true and reports reclaimed reviewed branches + guard refusals", async () => {
    const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      calls.push({ name, inputs })
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") {
        branchGcCallCount++
        if (branchGcCallCount === 3) {
          return mcpResult({
            mode: "apply",
            outcomes: [
              { kind: "local", name: "wt/small-residual", sha: SHA_A, result: "deleted", reclaimReason: "reviewed" },
              { kind: "local", name: "wt/large-residual", sha: SHA_B, result: "refused-guard", guard: "line coverage 80% of 50 added lines (< 95%)" },
            ],
            restoreLog: "/tmp/restore.json",
          })
        }
        return mcpResult(branchGcPlanFixture(branchGcCallCount >= 2))
      }
      if (name === "branch_gc_verdict_get") {
        return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha } })
      }
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })

    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({
      workflow: compiled,
      agents: fakeAgentHost(vi.fn(async () => "sess_x")),
      input: { repoRoot: "/repo", probeReviewer: false, applyMerged: true, applyReviewed: true },
    })

    const branchGcCalls = calls.filter(c => c.name === "branch_gc")
    expect(branchGcCalls[2]!.inputs).toMatchObject({ apply: true, includeReviewed: true })

    const result = output as { applyReviewed: boolean; report: string }
    expect(result.applyReviewed).toBe(true)
    expect(result.report).toContain("reviewed: 1 reclaimed (includeReviewed true), 1 refused by the line-coverage guard")
    expect(result.report).toContain("reclaimed (1): `wt/small-residual`")
    expect(result.report).toContain("reviewer agreed, refused by the line guard: 1")
    expect(result.report).toContain("## Human decision queue — reviewer agreed, refused by line guard (1)")
    expect(result.report).toContain("`wt/large-residual`")
    expect(result.report).toContain("80% line coverage")
    expect(result.report).toContain("line coverage 80% of 50 added lines (< 95%)")
    expect(result.report).not.toContain("documented seam")
  })

  it("verified-pr, dep-bump and history-covered: auto-passed tips get their own sections, the queue keeps only refusals with why, and the opt-out reaches branch_gc", async () => {
    const SHA_DEP = "d".repeat(40)
    const SHA_HIST = "e".repeat(40)
    const OLD = "1".repeat(40)
    const NEW = "2".repeat(40)
    const run = async (input: Record<string, unknown>) => {
      const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
      let branchGcCallCount = 0
      const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
        calls.push({ name, inputs })
        if (name === "worktree_gc") return fakeWorktreeGc(inputs)
        if (name === "branch_gc") {
          branchGcCallCount++
          if (branchGcCallCount === 3) {
            return mcpResult({
              mode: "apply",
              outcomes: [
                {
                  kind: "local",
                  name: "wt/small-residual",
                  sha: SHA_A,
                  result: "deleted",
                  reclaimReason: "reviewed",
                  guard: "verified-pr",
                  verifiedPr: {
                    prs: [1101],
                    files: [
                      { file: "src/b.ts", why: "pr-touched", pr: 1101 },
                      { file: ".changeset/x.md", why: "changeset" },
                      { file: "driver/agent-cli/run.ts", why: "gone-on-base" },
                      { file: "packages/vscode/package.json", why: "manifest-proven" },
                    ],
                  },
                },
                {
                  kind: "local",
                  name: "wt/large-residual",
                  sha: SHA_B,
                  result: "refused-guard",
                  guard: "line coverage 40% of 50 added lines (< 95%)",
                  verifiedPrRefusal: "1 uncovered file(s) not explained by #949: src/new.ts",
                  depBumpRefusal: 'src/new.ts: "export const fresh = 1" is not a dependency, lockfile or changeset line',
                  historyRefusal: 'src/new.ts: "export const fresh = 1" was never added to src/new.ts on base',
                },
                {
                  kind: "local",
                  name: "wt/dep-bump-2026-w31-a",
                  sha: SHA_DEP,
                  result: "deleted",
                  reclaimReason: "reviewed",
                  guard: "dep-bump",
                  depBump: { dependencies: 3, versions: 1, lockfileLines: 12, changesetLines: 5, packageFiles: ["package.json", "packages/a/package.json"] },
                },
                {
                  kind: "local",
                  name: "bot/request",
                  sha: SHA_HIST,
                  result: "deleted",
                  reclaimReason: "reviewed",
                  guard: "history-covered",
                  historyCovered: { filesChecked: 2, linesMatched: 7, files: [{ file: "catalog/snapshot.json", lines: 7, oldest: OLD, newest: NEW }] },
                },
              ],
              restoreLog: "/tmp/restore.json",
            })
          }
          return mcpResult(branchGcPlanFixture(branchGcCallCount >= 2))
        }
        if (name === "branch_gc_verdict_get") return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha } })
        if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
        if (name === "model_roles") return modelRolesResult(inputs)
        if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
        throw new Error(`unexpected tool '${name}'`)
      })
      const handle = await loadWorkflowHandle(WORKFLOW_PATH)
      const compiled = compileWorkflow(handle, {
        ...createDaemonToolRegistry(handle, dispatchTool),
        agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
      })
      const { output } = await runWorkflow({ workflow: compiled, agents: fakeAgentHost(vi.fn(async () => "sess_x")), input })
      return { calls: calls.filter(c => c.name === "branch_gc"), report: (output as { report: string }).report }
    }

    const on = await run({ repoRoot: "/repo", applyMerged: true, applyReviewed: true })
    expect(on.calls[2]!.inputs).toMatchObject({ apply: true, includeReviewed: true })
    // Unset = the pass is on (the tool only turns it off for `true`).
    expect(on.calls[2]!.inputs.requireOperatorBelowGuard).not.toBe(true)
    expect(on.report).toContain(
      "reviewed: 3 reclaimed (includeReviewed true; 1 of them past the line guard by verified-pr; 1 past the line guard by dep-bump; 1 past the line guard by history-covered), 1 refused",
    )
    const history = on.report.slice(on.report.indexOf("## Auto-passed by history-covered (1)"), on.report.indexOf("## Human decision queue"))
    expect(history).toContain(
      "- `bot/request` (" + SHA_HIST + ") [local] - 7 line(s) found in base history: catalog/snapshot.json (7, 1111111111..2222222222)",
    )
    const depBump = on.report.slice(on.report.indexOf("## Auto-passed by dep-bump (1)"), on.report.indexOf("## Auto-passed by history-covered"))
    expect(depBump).toContain(
      "- `wt/dep-bump-2026-w31-a` (" + SHA_DEP + ") [local] - 3 dependency, 1 version, 12 lockfile, 5 changeset line(s) in package.json, packages/a/package.json",
    )
    const auto = on.report.slice(on.report.indexOf("## Auto-passed by verified-pr (1)"), on.report.indexOf("## Auto-passed by dep-bump"))
    expect(auto).toContain(
      "- `wt/small-residual` (" + SHA_A + ") [local] - PR #1101 - uncovered files: 1 touched by #1101, 1 changeset, 1 moved/deleted on base, 1 manifest-proven",
    )
    expect(auto).not.toContain("wt/large-residual")
    const queue = on.report.slice(on.report.indexOf("## Human decision queue"))
    expect(queue).toContain("(1)")
    expect(queue).toContain(
      'verified-pr refused: 1 uncovered file(s) not explained by #949: src/new.ts - dep-bump refused: src/new.ts: "export const fresh = 1" is not a dependency, lockfile or changeset line' +
        ' - history refused: src/new.ts: "export const fresh = 1" was never added to src/new.ts on base',
    )
    expect(queue).toContain("none of the verified-pr, dep-bump and history-covered passes could prove it")
    expect(queue).not.toContain("wt/small-residual")

    const off = await run({ repoRoot: "/repo", applyMerged: true, applyReviewed: true, requireOperatorBelowGuard: true })
    expect(off.calls[2]!.inputs).toMatchObject({ requireOperatorBelowGuard: true })
    expect(off.report).toContain("`requireOperatorBelowGuard` is true")
  })

  it("lists the WHOLE human decision queue, lowest line coverage first, with how to record an operator approval", async () => {
    // 30 refusals: over the 20-name cap every other list keeps.
    const pcts = Array.from({ length: 30 }, (_, i) => 90 - ((i * 7) % 60))
    const refused = pcts.map((pct, i) => ({
      kind: "local",
      name: `wt/guarded-${i}`,
      sha: (i + 1).toString(16).padStart(40, "0"),
      result: "refused-guard",
      guard: `line coverage ${pct}% of 50 added lines (< 95%)`,
    }))
    const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      calls.push({ name, inputs })
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") {
        branchGcCallCount++
        if (branchGcCallCount === 3) return mcpResult({ mode: "apply", outcomes: refused, restoreLog: null })
        return mcpResult(branchGcPlanFixture(true, { triage: "obsolete", agree: true }))
      }
      if (name === "branch_gc_verdict_get") return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha } })
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({
      workflow: compiled,
      agents: fakeAgentHost(vi.fn(async () => "sess_x")),
      input: { repoRoot: "/repo", probeReviewer: false, applyMerged: true, applyReviewed: true },
    })
    const report = (output as { report: string }).report
    const queue = report.slice(report.indexOf("## Human decision queue"))
    expect(queue).toContain("(30)")
    expect(queue).not.toContain("more")
    const listed = [...queue.matchAll(/^- `(wt\/guarded-\d+)` .* - (\d+)% line coverage/gm)]
    expect(listed).toHaveLength(30)
    const listedPcts = listed.map(m => Number(m[2]))
    expect(listedPcts).toEqual([...pcts].sort((a, b) => a - b))
    // How to act on it: ONE ready-to-run script, one approve command per
    // full sha in queue order with its coverage in a comment; the operator
    // types only their name. No JSON template to fill in.
    const approves = [...queue.matchAll(/^agentproto branch gc approve ([0-9a-f]{40}) --by "\$BY" --repo "\$REPO" \|\| failed=\$\(\(failed \+ 1\)\) {2}# (\d+)% line coverage: (\S+)$/gm)]
    expect(approves.map(m => m[1])).toEqual(listed.map(m => refused.find(r => r.name === m[1])?.sha))
    expect(approves.map(m => Number(m[2]))).toEqual(listedPcts)
    expect(approves.map(m => m[3])).toEqual(listed.map(m => m[1]))
    expect(queue.match(/^#!\/bin\/sh$/gm)).toHaveLength(1)
    expect(queue).toContain("REPO=/repo\n")
    expect(queue).not.toContain('"operator"')
    expect(queue).not.toContain("no CLI command")
  })

  it("counts and lists the decision queue and the reclaimed list once per tip sha, with the ref kinds on one line", async () => {
    const twin = (name: string, sha: string, extra: Record<string, unknown>) => [
      { kind: "local", name, sha, ...extra },
      { kind: "remote", name, sha, ...extra },
    ]
    const guard = { result: "refused-guard", guard: "line coverage 40% of 50 added lines (< 95%)" }
    const outcomes = [
      ...twin("fix/ci-failures", "c2df0084".padEnd(40, "0"), guard),
      ...twin("wt/vscode-activity-panel", "1".repeat(40), { ...guard, guard: "line coverage 70% of 50 added lines (< 95%)" }),
      { kind: "local", name: "wt/only-local", sha: "2".repeat(40), ...guard },
      ...twin("perf/agent-start-compact-descriptor", "3".repeat(40), { result: "deleted", reclaimReason: "reviewed" }),
    ]
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") {
        branchGcCallCount++
        if (branchGcCallCount === 3) return mcpResult({ mode: "apply", outcomes, restoreLog: null })
        return mcpResult(branchGcPlanFixture(true))
      }
      if (name === "branch_gc_verdict_get") return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha } })
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({
      workflow: compiled,
      agents: fakeAgentHost(vi.fn(async () => "sess_x")),
      input: { repoRoot: "/repo", probeReviewer: false, applyMerged: true, applyReviewed: true },
    })
    const report = (output as { report: string }).report
    expect(report).toContain("reviewed: 1 reclaimed (includeReviewed true), 3 refused by the line-coverage guard")
    expect(report).toContain("reclaimed (1): `perf/agent-start-compact-descriptor` [local, remote]")
    expect(report).toContain("## Human decision queue — reviewer agreed, refused by line guard (3)")
    const queue = report.slice(report.indexOf("## Human decision queue"))
    expect(queue.match(/^- `fix\/ci-failures`/gm)).toHaveLength(1)
    expect(queue).toContain(`- \`fix/ci-failures\` (${"c2df0084".padEnd(40, "0")}) [local, remote] - 40% line coverage`)
    expect(queue).toContain("- `wt/only-local` (" + "2".repeat(40) + ") [local] - 40% line coverage")
    // One approve command per tip (twins share one), and the bundle keeps
    // every ref of every tip, twins included, minus base.
    expect(queue.match(/^agentproto branch gc approve [0-9a-f]{40} /gm)).toHaveLength(3)
    const bundle = queue.slice(queue.indexOf('git -C "$REPO" bundle create'), queue.indexOf("^origin/main"))
    expect(bundle).toContain("  refs/heads/fix/ci-failures \\\n  refs/remotes/origin/fix/ci-failures \\\n")
    expect(bundle).toContain("  refs/heads/wt/only-local \\\n")
    expect(bundle).not.toContain("perf/agent-start-compact-descriptor")
  })

  it("gives every decision queue row its verdict, PR state (by head branch name) and reason, and says mode apply when worktree_gc applied", async () => {
    // SHA_E: reviewed in an EARLIER run (agreeing verdict, not a candidate
    // now), refused by the guard in this one.
    const SHA_E = "e".repeat(40)
    const plan = (withVerdicts: boolean) => {
      const p = branchGcPlanFixture(withVerdicts, withVerdicts ? { triage: "superseded", agree: true } : undefined)
      const headPrs: Record<string, unknown> = {
        "wt/small-residual": { state: "merged", number: 2092 },
        "wt/large-residual": { state: "closed-unmerged", number: 2189 },
      }
      const entries: Array<Record<string, unknown>> = p.plan.entries.map(e =>
        headPrs[e.name] ? { ...e, headPr: headPrs[e.name] } : e,
      )
      entries.push({
        kind: "local",
        name: "wt/old-review",
        ref: "refs/heads/wt/old-review",
        sha: SHA_E,
        date: "2025-12-01T00:00:00Z",
        author: "e",
        subject: "old",
        ageDays: 60,
        class: "review",
        status: "unmerged",
        history: "current",
        ahead: 1,
        behind: 0,
        headPr: { state: "none" },
        verdict: { triage: "obsolete", agree: true, reviewer: "repo-maintenance-reviewer" },
      })
      return { ...p, plan: { ...p.plan, entries } }
    }
    const reasons: Record<string, unknown> = {
      [SHA_A]: { triage: { verdict: "obsolete", reason: "squash-merged as #2092" } },
      [SHA_B]: { triage: { verdict: "superseded", reason: "replaced by #2201" }, gate: { agree: true, reason: "closed-unmerged #2189, work redone in #2201" } },
      [SHA_E]: { triage: { verdict: "obsolete", reason: "experiment abandoned" } },
    }
    const verdictGets: string[] = []
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      if (name === "worktree_gc") {
        return fakeWorktreeGc(inputs, [
          { path: "/repo/_wt/a", branch: "wt/a", result: "reclaimed" },
          { path: "/repo/_wt/d", branch: "wt/d", result: "held" },
          { path: "/repo/_wt/x", branch: "wt/x", result: "held" },
        ])
      }
      if (name === "branch_gc") {
        branchGcCallCount++
        if (branchGcCallCount === 3) {
          return mcpResult({
            mode: "apply",
            outcomes: [
              { kind: "local", name: "wt/large-residual", sha: SHA_B, result: "refused-guard", guard: "line coverage 40% of 50 added lines (< 95%)" },
              { kind: "local", name: "wt/old-review", sha: SHA_E, result: "refused-guard", guard: "line coverage 70% of 10 added lines (< 95%)" },
            ],
            restoreLog: null,
          })
        }
        return mcpResult(plan(branchGcCallCount >= 2))
      }
      if (name === "branch_gc_verdict_get") {
        verdictGets.push(String(inputs.sha))
        const record = reasons[String(inputs.sha)]
        return mcpResult({ sha: inputs.sha, found: !!record, missing: !record, ...(record ? { record } : {}) })
      }
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({
      workflow: compiled,
      agents: fakeAgentHost(vi.fn(async () => "sess_x")),
      input: { repoRoot: "/repo", probeReviewer: false, applyMerged: true, applyReviewed: true },
    })
    const report = (output as { report: string }).report
    // The plan step is a dry run, but the run applied: the header says so.
    expect(report).toContain("- mode: `apply` - 4 worktree(s) classified by the plan, 3 apply outcome(s): reclaimed=1 held=2")
    expect(report).not.toContain("mode: `plan`")
    // Verdict reasons: the PR found by head branch name, never `unknown`.
    expect(report).toContain("- `wt/small-residual` - obsolete - PR: merged #2092 (by branch name) - cherry:")
    expect(report).toContain("- `wt/large-residual` - superseded - PR: closed-unmerged #2189 - cherry:")
    expect(report).not.toContain("PR: unknown")
    // The earlier-run tip's record was looked up too, for its queue row.
    expect(verdictGets).toContain(SHA_E)
    const queue = report.slice(report.indexOf("## Human decision queue"))
    expect(queue).toContain(
      `- \`wt/large-residual\` (${SHA_B}) [local] - 40% line coverage (line coverage 40% of 50 added lines (< 95%))` +
        " - verdict: superseded - PR: closed-unmerged #2189 - reason: closed-unmerged #2189, work redone in #2201",
    )
    expect(queue).toContain(
      `- \`wt/old-review\` (${SHA_E}) [local] - 70% line coverage (line coverage 70% of 10 added lines (< 95%))` +
        " - verdict: obsolete - PR: none - reason: experiment abandoned",
    )
    // One approval per tip, lowest coverage first.
    expect(queue).toContain(
      [
        `agentproto branch gc approve ${SHA_B} --by "$BY" --repo "$REPO" || failed=$((failed + 1))  # 40% line coverage: wt/large-residual`,
        `agentproto branch gc approve ${SHA_E} --by "$BY" --repo "$REPO" || failed=$((failed + 1))  # 70% line coverage: wt/old-review`,
      ].join("\n"),
    )
    expect(queue).toContain("`--dry-run`")
  })

  it("asks branch_gc for its full reply on every call (the plan entries feed the review queue, the apply output is reported)", async () => {
    const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      calls.push({ name, inputs })
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") return mcpResult(branchGcPlanFixture(true))
      if (name === "branch_gc_verdict_get") return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha } })
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    await runWorkflow({ workflow: compiled, agents: fakeAgentHost(vi.fn(async () => "sess_x")), input: { repoRoot: "/repo", probeReviewer: false } })
    const branchGcCalls = calls.filter(c => c.name === "branch_gc")
    expect(branchGcCalls).toHaveLength(3)
    for (const c of branchGcCalls) expect(c.inputs.full).toBe(true)
  })

  it("headlines distinct branch counts next to the ref counts", async () => {
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") {
        const p = branchGcPlanFixture(true)
        return mcpResult({
          ...p,
          summary: { ...p.summary, distinct: { branches: 3, refs: 4, byClass: { reclaim: 1, review: 2, hold: 0 }, byStatus: { unmerged: 2, merged: 1 } } },
        })
      }
      if (name === "branch_gc_verdict_get") return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha } })
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({ workflow: compiled, agents: fakeAgentHost(vi.fn(async () => "sess_x")), input: { repoRoot: "/repo", probeReviewer: false } })
    const report = (output as { report: string }).report
    expect(report).toContain("- 3 branches (4 refs): reclaim=1 review=2 hold=0")
    expect(report).toContain("- unmerged: 2 branches")
  })
})

describe("repo-maintenance maintain workflow — missing-verdict retry", () => {
  /** Run the workflow with SHA_A always reviewed, and SHA_B's verdict landing
   *  only once `landsAfter` verdict checks for it have come back missing. */
  async function runWithVerdictLandingAfter(landsAfter: number) {
    const checksOfB = { n: 0 }
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") {
        branchGcCallCount++
        return mcpResult(
          branchGcPlanFixture(branchGcCallCount >= 2, branchGcCallCount >= 2 ? { triage: "salvage", agree: false } : undefined),
        )
      }
      if (name === "branch_gc_verdict_get") {
        let missing = false
        if (inputs.sha === SHA_B) missing = checksOfB.n++ < landsAfter
        return mcpResult({ sha: inputs.sha, found: !missing, missing, record: missing ? null : { sha: inputs.sha } })
      }
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const { host, spawns, sends } = recordingAgentHost()
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({ workflow: compiled, agents: host, input: { repoRoot: "/repo", probeReviewer: false } })
    return { spawns, sends, output: output as { report: string; gaps: unknown[] } }
  }

  it("a verdict already stored after the first turn: no nudge, no retry", async () => {
    const { spawns, sends } = await runWithVerdictLandingAfter(0)
    expect(sends.some(s => s.prompt.startsWith("You did not call branch_gc_verdict"))).toBe(false)
    expect(spawns.map(s => s.stepId)).toEqual(["reviewOne", "reviewOne"])
  })

  it("the same-session nudge recovers it: no large-model retry", async () => {
    const { spawns, sends, output } = await runWithVerdictLandingAfter(1)
    const nudges = sends.filter(s => s.prompt.startsWith("You did not call branch_gc_verdict"))
    expect(nudges).toHaveLength(1)
    const reviewerOfB = sends.find(s => s.prompt.includes(`(tip ${SHA_B})`))!.sessionId
    expect(nudges[0]!.sessionId).toBe(reviewerOfB)
    expect(spawns.some(s => s.stepId === "reviewRetryLarge")).toBe(false)
    expect(output.gaps).toEqual([])
  })

  it("the large-model retry recovers it: not a gap, and a salvage verdict is named in the report", async () => {
    const { spawns, output } = await runWithVerdictLandingAfter(2)
    expect(spawns.filter(s => s.stepId === "reviewRetryLarge")).toHaveLength(1)
    expect(output.gaps).toEqual([])
    expect(output.report).toContain("every review candidate has a recorded verdict")
    expect(output.report).toContain("verdicts: obsolete=1 salvage=1 (deletion agreed on 1)")
    expect(output.report).toContain("**salvage: next action in \"Salvage follow-up\"**: `wt/large-residual`")
  })
})

describe("repo-maintenance maintain workflow — rendered reviewer prompt", () => {
  const ANCHOR_SHA = "e".repeat(40)
  const TREE_SHA = "f".repeat(40)

  function reviewEntry(over: Record<string, unknown>) {
    return {
      kind: "local",
      date: "2026-01-01T00:00:00Z",
      author: "a",
      subject: "s",
      ageDays: 10,
      class: "review",
      status: "unmerged",
      ahead: 1,
      behind: 0,
      mergeBase: "9".repeat(40),
      residualFiles: ["a.txt"],
      residualFileCount: 1,
      ...over,
    }
  }

  async function renderPrompts(): Promise<Map<string, string>> {
    const plan = {
      mode: "plan",
      plan: {
        repoRoot: "/repo",
        repoName: "repo",
        base: "origin/main",
        baseSha: BASE_SHA,
        scopes: ["local"],
        entries: [
          // What branch_gc really emits for a current-history tip: compareBase
          // is base itself — NOT pre-rewrite. Merge conflicts ⇒ mergedTree null.
          reviewEntry({
            name: "wt/current",
            ref: "refs/heads/wt/current",
            sha: SHA_A,
            history: "current",
            compareBase: BASE_SHA,
            mergedTree: null,
          }),
          reviewEntry({
            name: "wt/old",
            ref: "refs/heads/wt/old",
            sha: SHA_B,
            history: "pre-rewrite",
            compareBase: ANCHOR_SHA,
            mergedTree: TREE_SHA,
          }),
        ],
      },
      summary: { byClass: { local: { reclaim: 0, review: 2, hold: 0 } }, byStatus: {} },
    }
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      if (name === "worktree_gc") return mcpResult({ mode: "plan", outcomes: [] })
      if (name === "branch_gc") return mcpResult(plan)
      if (name === "branch_gc_verdict_get") return mcpResult({ found: true, missing: false })
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const sessionToSha = new Map<string, string>()
    const prompts = new Map<string, string>()
    let n = 0
    const host: AgentSessionHost = {
      spawn: vi.fn(async () => `sess_${++n}`),
      sendPromptAndWait: vi.fn(async (sessionId: string, prompt: string) => {
        const sha = prompt.includes(SHA_A) ? SHA_A : SHA_B
        sessionToSha.set(sessionId, sha)
        prompts.set(sha, prompt)
      }),
      resolveByLabel: vi.fn(() => undefined),
    }
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    await runWorkflow({ workflow: compiled, agents: host, input: { repoRoot: "/repo", probeReviewer: false } })
    return prompts
  }

  it("keeps the opening sentence (branch, tip, repo, base) and omits the pre-rewrite note for a current-history branch", async () => {
    const prompt = (await renderPrompts()).get(SHA_A)!
    expect(prompt.startsWith(
      `Review the local branch \`wt/current\` (tip ${SHA_A}) in the repo at ${join(tmpdir(), "agentproto-maintain-review", `repo-${SHA_A}`)}. ` +
        `It is unmerged relative to base origin/main (base sha ${BASE_SHA}). `,
    )).toBe(true)
    expect(prompt).not.toMatch(/pre-rewrite/)
    expect(prompt).not.toMatch(/compare base/)
    // Agree is the reviewer's honest safety judgement; the line guard is a
    // later, deterministic policy step and must not cause self-censoring.
    expect(prompt).toContain("`gate.agree` is your HONEST judgement")
    expect(prompt).toContain("do NOT lower it because lineCoverage is under minLineCoverage")
    expect(prompt).toContain("human decision queue item")
    // A conflicting merge renders `null` explicitly, not an empty string.
    expect(prompt).toContain("or null when the merge conflicts): null. Ahead")
  })

  it("adds the compare base + pre-rewrite note only for a pre-rewrite branch", async () => {
    const prompt = (await renderPrompts()).get(SHA_B)!
    expect(prompt.startsWith(`Review the local branch \`wt/old\` (tip ${SHA_B}) in the repo at ${join(tmpdir(), "agentproto-maintain-review", `repo-${SHA_B}`)}.`)).toBe(true)
    expect(prompt).toContain(
      `(base sha ${BASE_SHA}), compare base ${ANCHOR_SHA} (pre-rewrite history — commit shas`,
    )
    expect(prompt).toContain(`or null when the merge conflicts): ${TREE_SHA}. Ahead`)
  })
})

describe("repo-maintenance maintain workflow — review queue grouping (FIX-4: one reviewer per branch name)", () => {
  const SHA_NEW = "1".repeat(40)
  const SHA_OLD = "2".repeat(40)
  const sha = (c: string) => c.repeat(40)

  function reviewEntry(over: Record<string, unknown>) {
    return {
      kind: "local",
      date: "2026-01-01T00:00:00Z",
      author: "a",
      subject: "s",
      ageDays: 10,
      class: "review",
      status: "unmerged",
      history: "current",
      ahead: 1,
      behind: 0,
      residualFiles: [],
      residualFileCount: 1,
      ...over,
    }
  }

  function planOf(entries: Array<Record<string, unknown>>) {
    return {
      mode: "plan",
      plan: { repoRoot: "/repo", repoName: "repo", base: "origin/main", baseSha: sha("c"), scopes: ["local", "remote"], entries },
      summary: { byClass: { local: { reclaim: 0, review: entries.length, hold: 0 }, remote: { reclaim: 0, review: 0, hold: 0 }, orphan: { reclaim: 0, review: 0, hold: 0 } }, byStatus: {} },
    }
  }

  async function buildQueue(plan: unknown) {
    const entry = await import(join(dirname(WORKFLOW_PATH), "entry.mjs")) as { buildReviewQueue: (p: unknown) => { queue: Array<Record<string, unknown>>; alreadyReviewed: number } }
    return entry.buildReviewQueue(plan)
  }

  it("merges a local branch and its DIVERGED remote twin into one candidate: newest tip primary, older tip in otherTips, refs unioned", async () => {
    const { queue, alreadyReviewed } = await buildQueue(planOf([
      // Local `foo` moved on to a NEWER tip than its remote twin.
      reviewEntry({
        kind: "local",
        name: "foo",
        ref: "refs/heads/foo",
        sha: SHA_NEW,
        date: "2026-02-02T00:00:00Z",
        ageDays: 5,
      }),
      reviewEntry({
        kind: "remote",
        remote: "origin",
        name: "foo",
        ref: "refs/remotes/origin/foo",
        sha: SHA_OLD,
        date: "2026-01-01T00:00:00Z",
        ageDays: 10,
      }),
    ]))
    expect(queue).toHaveLength(1)
    const item = queue[0]!
    expect(item.name).toBe("foo")
    expect(item.sha).toBe(SHA_NEW) // primary = the NEWEST tip
    expect(item.otherTips).toEqual([{ sha: SHA_OLD, refs: ["refs/remotes/origin/foo"] }])
    expect(item.allTips).toEqual([
      { sha: SHA_NEW, refs: ["refs/heads/foo"] },
      { sha: SHA_OLD, refs: ["refs/remotes/origin/foo"] },
    ])
    expect(item.refs).toEqual(["refs/heads/foo", "refs/remotes/origin/foo"])
    expect(alreadyReviewed).toBe(0)
  })

  it("a name with one reviewed and one unreviewed tip stays queued with only the unreviewed tips; a fully reviewed name counts as alreadyReviewed", async () => {
    const { queue, alreadyReviewed } = await buildQueue(planOf([
      // `foo`: local tip reviewed, remote tip not — still needs a review.
      reviewEntry({
        kind: "local",
        name: "foo",
        ref: "refs/heads/foo",
        sha: SHA_NEW,
        verdict: { triage: "obsolete", agree: true, reviewer: "repo-maintenance-reviewer" },
      }),
      reviewEntry({
        kind: "remote",
        remote: "origin",
        name: "foo",
        ref: "refs/remotes/origin/foo",
        sha: SHA_OLD,
      }),
      // `bar`: its only tip carries a verdict — fully reviewed.
      reviewEntry({
        name: "bar",
        ref: "refs/heads/bar",
        sha: sha("3"),
        verdict: { triage: "obsolete", agree: true, reviewer: "repo-maintenance-reviewer" },
      }),
    ]))
    expect(queue).toHaveLength(1)
    expect(queue[0]!.name).toBe("foo")
    expect(queue[0]!.sha).toBe(SHA_OLD) // only the UNREVIEWED tip remains; it is the primary
    expect(queue[0]!.allTips).toEqual([{ sha: SHA_OLD, refs: ["refs/remotes/origin/foo"] }])
    expect(queue[0]!.otherTips).toBeUndefined()
    expect(alreadyReviewed).toBe(1)
  })

  it("same-tip local+remote twins still collapse to one candidate with no otherTips (unchanged behavior)", async () => {
    const { queue, alreadyReviewed } = await buildQueue(planOf([
      reviewEntry({ name: "twin", ref: "refs/heads/twin", sha: SHA_NEW }),
      reviewEntry({ kind: "remote", remote: "origin", name: "twin", ref: "refs/remotes/origin/twin", sha: SHA_NEW }),
    ]))
    expect(queue).toHaveLength(1)
    expect(queue[0]!.sha).toBe(SHA_NEW)
    expect(queue[0]!.refs).toEqual(["refs/heads/twin", "refs/remotes/origin/twin"])
    expect(queue[0]!.allTips).toEqual([{ sha: SHA_NEW, refs: ["refs/heads/twin", "refs/remotes/origin/twin"] }])
    expect(queue[0]!.otherTips).toBeUndefined()
    expect(alreadyReviewed).toBe(0)
  })
})

describe("repo-maintenance maintain workflow — at scale (FIX-3 dogfood)", () => {
  const sha = (i: number) => i.toString(16).padStart(40, "0")
  /** Every tool call of the most recent `run` (also when it rejected). */
  let lastCalls: Array<{ name: string; inputs: Record<string, unknown> }> = []
  /** `n` unreviewed review candidates `wt/c<i>` (ageDays = `ages[i]`,
   *  residualFileCount = `residuals[i]`), plus one tip already reviewed. */
  function scalePlan(n: number, ages: (i: number) => number, residuals: (i: number) => number) {
    const entries: Array<Record<string, unknown>> = Array.from({ length: n }, (_, i) => ({
      kind: "local",
      name: `wt/c${i}`,
      ref: `refs/heads/wt/c${i}`,
      sha: sha(i + 1),
      date: "2026-01-01T00:00:00Z",
      author: "a",
      subject: "s",
      ageDays: ages(i),
      class: "review",
      status: "unmerged",
      history: "current",
      ahead: 1,
      behind: 0,
      residualFiles: [],
      residualFileCount: residuals(i),
    }))
    entries.push({
      kind: "local",
      name: "wt/already-reviewed",
      ref: "refs/heads/wt/already-reviewed",
      sha: "f".repeat(40),
      ageDays: 0,
      class: "review",
      status: "unmerged",
      history: "current",
      residualFileCount: 9,
      verdict: { triage: "obsolete", agree: true, reviewer: "repo-maintenance-reviewer" },
    })
    return {
      mode: "plan",
      plan: { repoRoot: "/repo", repoName: "repo", base: "origin/main", baseSha: BASE_SHA, scopes: ["local"], entries },
      summary: { byClass: { local: { reclaim: 0, review: n + 1, hold: 0 } }, byStatus: {} },
    }
  }

  async function run(opts: {
    plan: unknown
    input?: Record<string, unknown>
    spawn?: AgentSessionHost["spawn"]
    verdictLands?: boolean
    onBranchGc?: () => void
    onWorktreeGc?: (inputs: Record<string, unknown>) => void
  }) {
    const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
    lastCalls = calls
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      calls.push({ name, inputs })
      if (name === "worktree_gc") {
        opts.onWorktreeGc?.(inputs)
        return fakeWorktreeGc(inputs)
      }
      if (name === "branch_gc") {
        opts.onBranchGc?.()
        return mcpResult(opts.plan)
      }
      if (name === "branch_gc_verdict_get") {
        const missing = opts.verdictLands !== true
        return mcpResult({ sha: inputs.sha, found: !missing, missing, record: null })
      }
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const spawns: Array<{ stepId?: string; stepKey?: string; cwd?: string }> = []
    const sends: Array<{ sessionId: string; prompt: string }> = []
    const byLabel = new Map<string, string>()
    const host: AgentSessionHost = {
      spawn: vi.fn(async (adapter, o) => {
        spawns.push({ stepId: o.stepId, stepKey: o.stepKey, cwd: o.cwd })
        if (opts.spawn) return opts.spawn(adapter, o)
        const id = `sess_${spawns.length}`
        if (o.stepKey) byLabel.set(o.stepKey, id)
        return id
      }),
      sendPromptAndWait: vi.fn(async (sessionId: string, prompt: string) => {
        sends.push({ sessionId, prompt })
      }),
      resolveByLabel: vi.fn((label: string) => byLabel.get(label)),
    }
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({
      workflow: compiled,
      agents: host,
      // The run cwd (the app's own directory in the daemon) — NOT where
      // reviewers run.
      cwd: tmpdir(),
      input: { repoRoot: "/repo", probeReviewer: false, ...opts.input },
    })
    return { spawns, sends, calls, output: output as { report: string; gaps: Array<{ name: string }> } }
  }

  it("P0-1: every reviewer runs in its own detached review worktree — never the repo's main worktree — and the prompt names that worktree, not the live repo", async () => {
    const { spawns, sends, calls } = await run({ plan: scalePlan(2, i => i, () => 9) })
    const reviewerSpawns = spawns.filter(s => s.stepId === "reviewOne" || s.stepId === "reviewRetryLarge")
    expect(reviewerSpawns.length).toBeGreaterThanOrEqual(2)
    const adds = calls.filter(c => c.name === "branch_gc_review_worktree" && c.inputs.action === "add")
    expect(adds.map(c => c.inputs.sha).sort()).toEqual([sha(1), sha(2)].sort())
    const addedPaths = new Set(adds.map(c => c.inputs.path as string))
    for (const s of reviewerSpawns) {
      expect(s.cwd).not.toBe("/repo")
      expect(s.cwd!.startsWith(join(tmpdir(), "agentproto-maintain-review", "repo-"))).toBe(true)
      expect(addedPaths.has(s.cwd!)).toBe(true)
    }
    for (const send of sends) expect(send.prompt).not.toContain("/repo\"")
    expect(sends[0]!.prompt).toContain(`in the repo at ${join(tmpdir(), "agentproto-maintain-review")}`)
    expect(sends[0]!.prompt).toContain("disposable detached worktree")
  })

  it("review worktrees are removed on success: per item, after the map, and in finally", async () => {
    const { calls } = await run({ plan: scalePlan(2, i => i, () => 1), verdictLands: true })
    const wt = calls.filter(c => c.name === "branch_gc_review_worktree")
    const adds = wt.filter(c => c.inputs.action === "add").map(c => c.inputs.path as string)
    const removes = wt.filter(c => c.inputs.action === "remove").map(c => c.inputs.paths as string[])
    expect(adds).toHaveLength(2)
    // one per item, then reviewCleanup and the finally sweep over all of them
    expect(removes.filter(p => p.length === 1).flat().sort()).toEqual([...adds].sort())
    const sweeps = removes.filter(p => p.length === 2)
    expect(sweeps).toHaveLength(2)
    for (const sw of sweeps) expect([...sw].sort()).toEqual([...adds].sort())
    // finally is the very last tool call of the run
    expect(calls.at(-1)).toMatchObject({ name: "branch_gc_review_worktree", inputs: { action: "remove" } })
  })

  it("review worktrees are removed on failure: a reviewer that dies leaves its item's worktree to the sweep, and a run that fails still cleans up in finally", async () => {
    // Reviewers can't spawn: items fail before their own remove step.
    const failedItems = await run({
      plan: scalePlan(2, i => i, () => 1),
      spawn: async () => {
        throw new Error("spawn failed")
      },
    })
    const wt1 = failedItems.calls.filter(c => c.name === "branch_gc_review_worktree")
    const added1 = wt1.filter(c => c.inputs.action === "add").map(c => c.inputs.path as string).sort()
    expect(added1).toHaveLength(2)
    expect(wt1.filter(c => c.inputs.action === "remove" && (c.inputs.paths as string[]).length === 1)).toHaveLength(0)
    const sweeps1 = wt1.filter(c => c.inputs.action === "remove").map(c => [...(c.inputs.paths as string[])].sort())
    expect(sweeps1).toEqual([added1, added1])

    // The whole run fails after the map (worktreeGcApply throws; a failed
    // branch_gc call no longer fails the run): finally still sweeps.
    const failedRun = run({
      plan: scalePlan(2, i => i, () => 1),
      verdictLands: true,
      onWorktreeGc: inputs => {
        if (inputs.expectedPlan !== undefined) throw new Error("worktree apply exploded")
      },
    })
    await expect(failedRun).rejects.toThrow("worktree apply exploded")
    const calls2 = lastCalls
    const added2 = calls2.filter(c => c.name === "branch_gc_review_worktree" && c.inputs.action === "add").map(c => c.inputs.path as string).sort()
    expect(calls2.at(-1)).toMatchObject({ name: "branch_gc_review_worktree", inputs: { action: "remove" } })
    expect([...(calls2.at(-1)!.inputs.paths as string[])].sort()).toEqual(added2)
  })

  it("P1-5: reviews at most maxReviews (default 40), newest tip first then larger residual; the backlog is 'not reviewed this run', never a gap; a reviewed tip is skipped", async () => {
    // 45 candidates: ages 0..44 reversed so index order != priority order.
    const { spawns, output } = await run({
      plan: scalePlan(45, i => 44 - i, () => 1),
      verdictLands: true,
    })
    const reviewed = spawns.filter(s => s.stepId === "reviewOne")
    expect(reviewed).toHaveLength(40)
    expect(output.report).toContain("queue: 45 unreviewed tip(s)")
    expect(output.report).toContain("not reviewed this run (5)")
    expect(output.report).toContain("1 tip(s) already carry a verdict from an earlier run")
    // The verify plan (same fixture) has no verdict for any c<i>: the 40
    // reviewed ones are gaps, the 5 backlog ones are not.
    expect(output.gaps).toHaveLength(40)
    const gapNames = new Set(output.gaps.map(g => g.name))
    // Newest first: ages 0..39 are c44..c5 — c0..c4 (oldest) wait.
    for (const i of [0, 1, 2, 3, 4]) expect(gapNames.has(`wt/c${i}`)).toBe(false)
    expect(gapNames.has("wt/already-reviewed")).toBe(false)

    // Ties on age: the larger residual goes first.
    const tie = await run({
      plan: scalePlan(3, () => 5, i => [1, 7, 3][i]!),
      input: { maxReviews: 2 },
      verdictLands: true,
    })
    const reviewedSends = tie.sends.filter(s => s.prompt.startsWith("Review the"))
    expect(reviewedSends.map(s => /branch `([^`]+)`/.exec(s.prompt)![1])).toEqual(["wt/c1", "wt/c2"])
    expect(tie.output.report).toContain("not reviewed this run (1)")
  })

  it("P1-6: the report inlines at most 20 names per list, the run output keeps them all", async () => {
    const { output } = await run({ plan: scalePlan(25, i => i, () => 1), verdictLands: true })
    expect(output.gaps).toHaveLength(25)
    const gapsLine = output.report.split("\n").find(l => l.includes("with no recorded verdict"))!
    expect(gapsLine).toContain("… and 5 more")
    expect(gapsLine.match(/`wt\/c\d+`/g)).toHaveLength(20)
  })

  it("P0-3/P0-4: a systemic spawn failure opens the circuit — the report lists each distinct error with its count, and unstarted candidates aren't gaps", async () => {
    const { spawns, output } = await run({
      plan: scalePlan(10, i => i, () => 1),
      spawn: async () => {
        throw new Error("spawn node ENOENT")
      },
    })
    // parallelism 4: all four workers are already spawning when the third
    // failure opens the breaker — in-flight items finish, nothing new starts.
    expect(spawns.filter(s => s.stepId === "reviewOne")).toHaveLength(4)
    expect(output.report).toContain("0 ok, 4 failed, 6 not started")
    expect(output.report).toContain("spawn circuit open")
    expect(output.report).toContain("failure reasons (1 distinct):")
    expect(output.report).toContain("  - 4× step 'reviewOne': agent spawn failed — spawn node ENOENT")
    expect(output.gaps).toHaveLength(4)
    expect(output.report).not.toContain("every review candidate has a recorded verdict")
  })

  it("one systemic failure naming each item's own review worktree groups as ONE reason, not one per branch", async () => {
    const { output } = await run({
      plan: scalePlan(6, i => i, () => 1),
      spawn: async (_adapter, o) => {
        throw new Error(`agent step spawn refused (app_boundary_cwd_outside): path is outside the app boundary: '${String(o.cwd)}'`)
      },
    })
    expect(output.report).toContain("failure reasons (1 distinct):")
    expect(output.report).toMatch(/ {2}- 4× .*app_boundary_cwd_outside.*'<review worktree>'/)
  })
})

describe("repo-maintenance maintain workflow — reviewer models come from model roles", () => {
  async function reviewerSpawns(input: Record<string, unknown>) {
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") {
        branchGcCallCount++
        return mcpResult(branchGcPlanFixture(branchGcCallCount >= 2))
      }
      if (name === "branch_gc_verdict_get") {
        const missing = inputs.sha !== SHA_A
        return mcpResult({ sha: inputs.sha, found: !missing, missing, record: missing ? null : { sha: inputs.sha } })
      }
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const { host, spawns } = recordingAgentHost()
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    lastOutput = (
      await runWorkflow({ workflow: compiled, agents: host, input: { repoRoot: "/repo", probeReviewer: false, applyMerged: false, ...input } })
    ).output as { report?: string }
    return spawns
  }
  let lastOutput: { report?: string } | undefined

  async function reviewerModels(input: Record<string, unknown>) {
    const spawns = await reviewerSpawns(input)
    return {
      small: spawns.find(s => s.stepId === "reviewOne" && s.stepKey === "reviewOne[0]")?.model,
      large: spawns.find(s => s.stepId === "reviewOne" && s.stepKey === "reviewOne[1]")?.model,
      retry: spawns.find(s => s.stepId === "reviewRetryLarge")?.model,
    }
  }

  async function reviewerAdapters(input: Record<string, unknown>) {
    const spawns = await reviewerSpawns(input)
    return {
      small: spawns.find(s => s.stepId === "reviewOne" && s.stepKey === "reviewOne[0]")?.adapter,
      large: spawns.find(s => s.stepId === "reviewOne" && s.stepKey === "reviewOne[1]")?.adapter,
      retry: spawns.find(s => s.stepId === "reviewRetryLarge")?.adapter,
    }
  }

  it("passes the resolved role profile (as access.profileRef) and route to every reviewer spawn", async () => {
    const profile = "my-profile"
    const model = "opencode-go/deepseek-v4.1-flash"
    daemonModels = {
      "review.small": { model, profile, route: "opencode-go" },
      "review.large": { model, profile, route: "opencode-go" },
    }
    try {
      const spawns = await reviewerSpawns({})
      const reviewSpawns = spawns.filter(s => s.stepId === "reviewOne")
      expect(reviewSpawns).toHaveLength(2)
      for (const spawn of reviewSpawns) {
        expect(spawn.model).toBe(model)
        expect(spawn.access).toEqual({ profileRef: profile })
        expect(spawn.route).toBe("opencode-go")
      }
      const retry = spawns.find(s => s.stepId === "reviewRetryLarge")!
      expect(retry.access).toEqual({ profileRef: profile })
      expect(retry.route).toBe("opencode-go")
    } finally {
      daemonModels = {}
    }
  })

  it("the daemon `models` config drives the small, large and retry reviewers", async () => {
    daemonModels = { "review.small": "claude-opus-5-5", "review.large": "claude-sonnet-5-5" }
    try {
      expect(await reviewerModels({})).toEqual({ small: "claude-opus-5-5", large: "claude-sonnet-5-5", retry: "claude-sonnet-5-5" })
    } finally {
      daemonModels = {}
    }
  })

  it("an explicit reviewModelSmall/Large input beats the configured role", async () => {
    daemonModels = { "review.small": "claude-opus-5-5", "review.large": "claude-sonnet-5-5" }
    try {
      expect(await reviewerModels({ reviewModelSmall: "explicit-small-model", reviewModelLarge: "explicit-large-model" })).toEqual({
        small: "explicit-small-model",
        large: "explicit-large-model",
        retry: "explicit-large-model",
      })
    } finally {
      daemonModels = {}
    }
  })

  // reviewPreset picks the model AND the adapter that model requires.
  it("go-free runs every reviewer on the opencode Go free model, on the opencode adapter", async () => {
    const free = MODEL_ROLE_PRESETS["go-free"]!.roles["review.small"]
    expect(await reviewerModels({ reviewPreset: "go-free" })).toEqual({ small: free, large: free, retry: free })
    expect(await reviewerAdapters({ reviewPreset: "go-free" })).toEqual({ small: "opencode", large: "opencode", retry: "opencode" })
  })

  it("free-sonnet mixes adapters per item: opencode for the small residual, claude-code for large + retry", async () => {
    expect(await reviewerAdapters({ reviewPreset: "free-sonnet" })).toEqual({
      small: "opencode",
      large: "claude-code",
      retry: "claude-code",
    })
  })

  it("haiku runs every reviewer on claude-haiku-5-5", async () => {
    const haiku = "claude-haiku-5-5"
    expect(await reviewerModels({ reviewPreset: "haiku" })).toEqual({ small: haiku, large: haiku, retry: haiku })
  })

  it("an explicit model input still beats the preset", async () => {
    expect((await reviewerModels({ reviewPreset: "go-free", reviewModelLarge: "claude-opus-5-5" })).large).toBe("claude-opus-5-5")
    expect((await reviewerAdapters({ reviewPreset: "go-free", reviewModelLarge: "claude-opus-5-5" })).large).toBe("claude-code")
  })

  it("reviewProfileSmall/Large ride along with the explicit model as the reviewer's access.profileRef", async () => {
    const spawns = await reviewerSpawns({
      reviewModelSmall: "claude-sonnet-5-5",
      reviewProfileSmall: "team-small",
      reviewModelLarge: "claude-opus-5-5",
      reviewProfileLarge: "team-large",
    })
    const small = spawns.find(s => s.stepId === "reviewOne" && s.stepKey === "reviewOne[0]")!
    const large = spawns.find(s => s.stepId === "reviewOne" && s.stepKey === "reviewOne[1]")!
    const retry = spawns.find(s => s.stepId === "reviewRetryLarge")!
    expect([small.model, small.access]).toEqual(["claude-sonnet-5-5", { profileRef: "team-small" }])
    expect([large.model, large.access]).toEqual(["claude-opus-5-5", { profileRef: "team-large" }])
    expect(retry.access).toEqual({ profileRef: "team-large" })
  })

  it("a profile without its model overrides nothing", async () => {
    const spawns = await reviewerSpawns({ reviewProfileSmall: "team-small" })
    expect(spawns.find(s => s.stepId === "reviewOne" && s.stepKey === "reviewOne[0]")?.access).toBeUndefined()
  })

  it("the report names each role where a pinned model masked the requested reviewPreset", async () => {
    const pin = "opencode-go/deepseek-v4.1-flash"
    daemonModels = { "review.small": pin }
    try {
      const models = await reviewerModels({ reviewPreset: "sonnet" })
      expect(models.small).toBe(pin)
      expect(lastOutput?.report).toContain("Reviewer preset `sonnet` masked for 1 role(s)")
      expect(lastOutput?.report).toContain(
        `\`review.small\`: kept \`${pin}\` from the daemon config \`models\` (source \`daemon\`), not the preset's \`claude-sonnet-5-5\``,
      )
      expect(lastOutput?.report).not.toContain("`review.large`: kept")

      // The explicit input (maintain_run `models`) wins: nothing masked, nothing reported.
      await reviewerModels({ reviewPreset: "sonnet", reviewModelSmall: "claude-sonnet-5-5" })
      expect(lastOutput?.report).not.toContain("masked")
    } finally {
      daemonModels = {}
    }
  })

  it("a model id that implies no adapter keeps the reviewer agent's own adapter", async () => {
    expect(await reviewerAdapters({ reviewModelSmall: "some-model", reviewModelLarge: "other-model" })).toEqual({
      small: "mock-agent",
      large: "mock-agent",
      retry: "mock-agent",
    })
  })
})

describe("repo-maintenance maintain workflow — held worktrees (reviewHeldWorktrees)", () => {
  const SHA_IDLE = "1".repeat(40)
  const SHA_LIVE = "2".repeat(40)
  const SHA_DIRTY = "3".repeat(40)
  const SHA_YOUNG = "4".repeat(40)
  const SHA_PR = "5".repeat(40)

  /** branch_gc's real shape for a branch checked out in a worktree: the
   *  content ladder still ran (status/coverage/residual), then `holdFor`
   *  won with `holdReason: "worktree"` and the worktree path as detail. */
  function heldEntry(name: string, sha: string, over: Record<string, unknown> = {}) {
    return {
      kind: "local",
      name,
      ref: `refs/heads/${name}`,
      sha,
      date: "2026-01-01T00:00:00Z",
      ageDays: 10,
      author: "dev",
      subject: `work on ${name}`,
      status: "unmerged",
      history: "current",
      compareBase: BASE_SHA,
      mergeBase: "9".repeat(40),
      mergedTree: null,
      ahead: 2,
      behind: 7,
      residualFiles: ["src/x.ts"],
      residualFileCount: 1,
      class: "hold",
      holdReason: "worktree",
      holdDetail: `/wt/${name}`,
      ...over,
    }
  }

  function branchPlan(withVerdict: boolean, idleExtra: Record<string, unknown> = {}) {
    const verdict = withVerdict ? { verdict: { triage: "obsolete", agree: true, reviewer: "r" } } : {}
    return {
      mode: "plan",
      plan: {
        repoRoot: "/repo",
        repoName: "repo",
        base: "origin/main",
        baseSha: BASE_SHA,
        scopes: ["local"],
        entries: [
          heldEntry("idle", SHA_IDLE, { ...verdict, ...idleExtra }),
          heldEntry("live", SHA_LIVE),
          heldEntry("dirty", SHA_DIRTY),
          heldEntry("young", SHA_YOUNG, { ageDays: 1 }),
          heldEntry("pr", SHA_PR),
          // The main checkout's branch: held for `worktree` too, but worktree_gc
          // never lists the main checkout, so it is never a candidate.
          heldEntry("main-co", "6".repeat(40), { holdDetail: "/repo" }),
        ],
      },
      summary: { byClass: { local: { reclaim: 0, review: 0, hold: 6 } }, byStatus: {} },
    }
  }

  function worktreePlan(idleIntegration?: Record<string, unknown>) {
    const wt = (name: string, over: Record<string, unknown> = {}) => ({
      path: `/wt/${name}`,
      branch: name,
      head: "1".repeat(40),
      class: "hold",
      // The daemon's real `worktree_gc` projection: `tree` is the bare
      // discriminant, `liveness` carries a count, not the sessions.
      tree: "clean",
      integration: { state: "diverged" },
      liveness: { state: "idle", sessionCount: 0 },
      ...over,
    })
    return {
      mode: "plan",
      plan: [
        wt("idle", idleIntegration ? { integration: idleIntegration } : {}),
        wt("live", { liveness: { state: "sessions", sessionCount: 1 } }),
        wt("dirty", { tree: "dirty" }),
        wt("young"),
        wt("pr", { integration: { state: "open", pr: 7 } }),
      ],
    }
  }

  async function run(
    input: Record<string, unknown>,
    opts: {
      integration?: Record<string, unknown>
      idleExtra?: Record<string, unknown>
      record?: Record<string, unknown>
      wtOutcomes?: Array<Record<string, unknown>>
    } = {},
  ) {
    let branchGcCalls = 0
    const wtApplyCalls: Array<Record<string, unknown>> = []
    const callOrder: string[] = []
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      if (name === "worktree_gc") {
        if (inputs.wait !== true) return mcpResult({ jobId: "wgc_test", status: "running" })
        if (inputs.expectedPlan) {
          wtApplyCalls.push(inputs)
          callOrder.push("worktreeGcApply")
        }
        return mcpResult(inputs.apply ? { mode: "apply", outcomes: opts.wtOutcomes ?? [] } : worktreePlan(opts.integration))
      }
      if (name === "branch_gc" && inputs.scopes) callOrder.push("branchGcApply")
      if (name === "branch_gc") return mcpResult(branchPlan(++branchGcCalls >= 2, opts.idleExtra))
      if (name === "branch_gc_verdict_get") {
        return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha, ...opts.record } })
      }
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const { host, spawns, sends } = recordingAgentHost()
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({ workflow: compiled, agents: host, input: { repoRoot: "/repo", probeReviewer: false, ...input } })
    return { spawns, sends, wtApplyCalls, callOrder, report: (output as { report: string }).report }
  }

  it("reviews only the idle, clean, no-PR, old-enough worktree branch, telling the reviewer why it was held", async () => {
    const { spawns, sends } = await run({})
    expect(spawns.filter(s => s.stepId === "reviewOne")).toHaveLength(1)
    expect(sends).toHaveLength(1)
    const prompt = sends[0]!.prompt
    expect(prompt).toContain(`Review the local branch \`idle\` (tip ${SHA_IDLE})`)
    expect(prompt).toContain("checked out in the linked worktree /wt/idle")
    expect(prompt).toContain("Never touch that worktree")
    for (const sha of [SHA_LIVE, SHA_DIRTY, SHA_YOUNG, SHA_PR]) expect(prompt).not.toContain(sha)
  })

  it("reports the verdict with a removal command that KEEPS the branch when the reviewer agreed — and removes nothing itself", async () => {
    const { report, wtApplyCalls } = await run({})
    expect(report).toContain("## Held worktrees reviewed (1)")
    expect(report).toContain("- `idle` - obsolete - PR: none")
    expect(report).toContain("nothing of value lost: `agentproto worktree rm /wt/idle --keep-branch`")
    expect(report).toContain("branch_gc's line-coverage guard then decides it")
    // A bare `worktree rm` deletes the branch too, outside branch_gc's guard: never printed.
    expect(report).not.toMatch(/`agentproto worktree rm \/wt\/idle`/)
    expect(report).toContain("dry run only, nothing was deleted")
    expect(wtApplyCalls[0]?.reviewedPaths).toEqual([])
  })

  it("applyMerged alone never hands worktree_gc a reviewed path", async () => {
    const { wtApplyCalls, report } = await run({ applyMerged: true })
    expect(wtApplyCalls[0]?.reviewedPaths).toEqual([])
    expect(report).toContain("`agentproto worktree rm /wt/idle --keep-branch`")
  })

  it("applyMerged + applyReviewed: worktree_gc gets only the agreed held worktree, BEFORE branch_gc applies, and the report gives its outcome", async () => {
    const { wtApplyCalls, callOrder, report } = await run(
      { applyMerged: true, applyReviewed: true },
      { wtOutcomes: [{ path: "/wt/idle", branch: "idle", result: "removed-keep-branch" }] },
    )
    expect(wtApplyCalls[0]?.reviewedPaths).toEqual(["/wt/idle"])
    expect(callOrder).toEqual(["worktreeGcApply", "branchGcApply"])
    expect(report).toContain("worktree removed, branch kept for branch_gc's line-coverage guard (/wt/idle)")
    expect(report).not.toContain("agentproto worktree rm")
  })

  it("applyReviewed reports a worktree worktree_gc refused at apply time, with its reason", async () => {
    const { report } = await run(
      { applyMerged: true, applyReviewed: true },
      { wtOutcomes: [{ path: "/wt/idle", branch: "idle", result: "skipped-stale", reason: "HEAD moved since the plan (111111111 -> 222222222)" }] },
    )
    expect(report).toContain("not removed (skipped-stale): HEAD moved since the plan (111111111 -> 222222222) (/wt/idle)")
  })

  describe("reviewer evidence: PR state + git cherry", () => {
    const CLOSED = { state: "closed-unmerged", pr: 9 }
    const CHERRY = { total: 5, unmatched: 2 }
    const RECORD = {
      triage: { verdict: "obsolete", confidence: 0.9, reason: "superseded by #12\nsecond line is dropped" },
      gate: { agree: true, verdict: "obsolete", reason: "all hunks re-landed in #12", evidence: ["git cherry shows -"] },
    }

    it("hands the reviewer the PR state + number and the cherry summary of a held worktree", async () => {
      const { sends } = await run({}, { integration: CLOSED, idleExtra: { cherry: CHERRY } })
      const prompt = sends[0]!.prompt
      expect(prompt).toContain("PR state: closed-unmerged PR #9")
      expect(prompt).toContain("git cherry: 2 of 5 commit(s) have no patch-equivalent on base")
    })

    it("tells the reviewer how to weigh the evidence: closed-unmerged is a strong signal not proof, an open PR is never safe to delete", async () => {
      const { sends } = await run({}, { integration: CLOSED })
      const prompt = sends[0]!.prompt
      expect(prompt).toMatch(/closed-unmerged PR is a strong signal[^.]*abandon[^.]*supersed[^.]*not proof/i)
      expect(prompt).toMatch(/open PR is live work[^.]*never[^.]*gate\.agree/i)
      expect(prompt).toContain("git cherry: unavailable")
    })

    it("prints exactly ONE line per verdict: branch, PR state, cherry summary and the reviewer's one-line reason", async () => {
      const { report } = await run({}, { integration: CLOSED, idleExtra: { cherry: CHERRY }, record: RECORD })
      const lines = report.split("\n").filter(l => l.includes("`idle`") && l.includes("reason:"))
      expect(lines).toEqual([
        "- `idle` - obsolete - PR: closed-unmerged #9 - cherry: 2/5 not patch-equivalent on base - " +
          "reason: all hunks re-landed in #12 - nothing of value lost: `agentproto worktree rm /wt/idle --keep-branch`" +
          " (keeps the branch; branch_gc's line-coverage guard then decides it)",
      ])
      expect(report).not.toContain("second line is dropped")
    })

    it("falls back to the triage reason when the reviewer recorded no gate, and says so when no reason was stored", async () => {
      const triageOnly = await run({}, { integration: CLOSED, record: { triage: RECORD.triage } })
      expect(triageOnly.report).toContain("reason: superseded by #12 -")
      expect(triageOnly.report).not.toContain("second line is dropped")
      const none = await run({}, { integration: CLOSED })
      expect(none.report).toContain("reason: (none recorded)")
    })

    it("renders unavailable cherry data as such, never as zero", async () => {
      const { report } = await run({}, { integration: CLOSED, record: RECORD })
      expect(report).toContain("cherry: unavailable")
    })
  })

  it("reviewHeldWorktrees:false leaves held worktrees alone", async () => {
    const { spawns, report } = await run({ reviewHeldWorktrees: false })
    expect(spawns).toHaveLength(0)
    expect(report).not.toContain("## Held worktrees reviewed")
  })
})

describe("repo-maintenance maintain workflow - reviewer evidence (pure functions)", () => {
  const sha = (c: string) => c.repeat(40)
  type Fn = (...a: any[]) => any
  const load = async () =>
    (await import(join(dirname(WORKFLOW_PATH), "entry.mjs"))) as {
      normalizePrState: Fn
      formatPrState: Fn
      formatCherry: Fn
      buildReviewQueue: Fn
    }

  it("normalizePrState maps worktree_gc integration onto {open, merged, closed-unmerged, none} and carries the PR number", async () => {
    const { normalizePrState } = await load()
    expect(normalizePrState({ state: "open", pr: 3 })).toEqual({ state: "open", number: 3 })
    expect(normalizePrState({ state: "merged", pr: 4 })).toEqual({ state: "merged", number: 4 })
    expect(normalizePrState({ state: "closed-unmerged", pr: 5 })).toEqual({ state: "closed-unmerged", number: 5 })
    // partial = merged PR plus commits made after it: still merged, but flagged.
    expect(normalizePrState({ state: "partial", pr: 6, aheadBy: 2 })).toEqual({ state: "merged", number: 6, partial: true, aheadBy: 2 })
    for (const state of ["pushed-no-pr", "unpushed", "local-only", "diverged"]) {
      expect(normalizePrState({ state })).toEqual({ state: "none", number: null })
    }
    // No PR number means no PR, whatever the state says.
    expect(normalizePrState({ state: "closed-unmerged" })).toEqual({ state: "none", number: null })
    expect(normalizePrState(undefined)).toEqual({ state: "none", number: null })
  })

  it("formatPrState / formatCherry render the evidence strings, cherry unavailable stays unavailable", async () => {
    const { formatPrState, formatCherry } = await load()
    expect(formatPrState({ state: "closed-unmerged", number: 9 })).toBe("closed-unmerged PR #9")
    expect(formatPrState({ state: "merged", number: 6, partial: true, aheadBy: 2 })).toBe("merged PR #6 (partial: +2 commit(s) made after it)")
    expect(formatPrState({ state: "none", number: null })).toBe("none")
    expect(formatPrState({ state: "unknown", number: null })).toBe("unknown")
    expect(formatCherry({ total: 5, unmatched: 2 })).toBe("2 of 5 commit(s) have no patch-equivalent on base")
    expect(formatCherry(null)).toBe("unavailable")
    expect(formatCherry(undefined)).toBe("unavailable")
  })

  function branchPlan(entries: Array<Record<string, unknown>>) {
    return { mode: "plan", plan: { repoRoot: "/repo", repoName: "repo", base: "origin/main", baseSha: sha("c"), entries } }
  }
  const base = {
    kind: "local",
    date: "2026-01-01T00:00:00Z",
    author: "a",
    subject: "s",
    ageDays: 10,
    status: "unmerged",
    history: "current",
    ahead: 2,
    behind: 0,
    residualFiles: ["x.ts"],
    residualFileCount: 1,
  }

  it("buildReviewQueue takes a worktree-held candidate's PR state from the matching worktree_gc entry (path + branch) and passes the cherry summary through", async () => {
    const { buildReviewQueue } = await load()
    const wtPlan = {
      mode: "plan",
      plan: [
        {
          path: "/wt/held",
          branch: "held",
          class: "hold",
          tree: "clean",
          integration: { state: "closed-unmerged", pr: 9 },
          liveness: { state: "idle", sessionCount: 0 },
        },
      ],
    }
    const { queue } = buildReviewQueue(
      branchPlan([
        { ...base, name: "held", ref: "refs/heads/held", sha: sha("1"), class: "hold", holdReason: "worktree", holdDetail: "/wt/held", cherry: { total: 2, unmatched: 2 } },
      ]),
      wtPlan,
    ) as { queue: Array<Record<string, unknown>> }
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({
      worktree: "/wt/held",
      pr: { state: "closed-unmerged", number: 9 },
      prState: "closed-unmerged",
      prNumber: 9,
      prSummary: "closed-unmerged PR #9",
      cherry: { total: 2, unmatched: 2 },
      cherrySummary: "2 of 2 commit(s) have no patch-equivalent on base",
    })
  })

  it("buildReviewQueue never invents a PR state or a cherry result for a plain branch candidate", async () => {
    const { buildReviewQueue } = await load()
    const { queue } = buildReviewQueue(
      branchPlan([{ ...base, name: "plain", ref: "refs/heads/plain", sha: sha("2"), class: "review" }]),
      { mode: "plan", plan: [] },
    ) as { queue: Array<Record<string, unknown>> }
    expect(queue[0]).toMatchObject({ prState: "unknown", prNumber: null, prSummary: "unknown", cherry: null, cherrySummary: "unavailable" })
  })

  it("buildReviewQueue reads a plain branch's PR state from branch_gc's headPr (by head branch name)", async () => {
    const { buildReviewQueue } = await load()
    const { queue } = buildReviewQueue(
      branchPlan([
        { ...base, name: "merged-by-name", ref: "refs/heads/merged-by-name", sha: sha("4"), class: "review", headPr: { state: "merged", number: 2092 } },
        { ...base, name: "closed", ref: "refs/heads/closed", sha: sha("5"), class: "review", headPr: { state: "closed-unmerged", number: 2189 }, ageDays: 11 },
        { ...base, name: "no-pr", ref: "refs/heads/no-pr", sha: sha("6"), class: "review", headPr: { state: "none" }, ageDays: 12 },
        { ...base, name: "exact", ref: "refs/heads/exact", sha: sha("7"), class: "review", mergedPr: 5, headPr: { state: "merged", number: 9 }, ageDays: 13 },
      ]),
      { mode: "plan", plan: [] },
    ) as { queue: Array<Record<string, unknown>> }
    const byName = new Map(queue.map(c => [c.name, c]))
    expect(byName.get("merged-by-name")).toMatchObject({ prState: "merged", prNumber: 2092, prSummary: "merged PR #2092 (by branch name)" })
    expect(byName.get("closed")).toMatchObject({ prState: "closed-unmerged", prNumber: 2189, prSummary: "closed-unmerged PR #2189" })
    expect(byName.get("no-pr")).toMatchObject({ prState: "none", prNumber: null, prSummary: "none" })
    // An exact-head merged PR outranks the by-name answer.
    expect(byName.get("exact")).toMatchObject({ prState: "merged", prNumber: 5, prSummary: "merged PR #5" })
  })

  it("buildReviewQueue uses the PR number a branch_gc entry does expose (forgePr / mergedPr) without claiming a state", async () => {
    const { buildReviewQueue } = await load()
    const { queue } = buildReviewQueue(
      branchPlan([{ ...base, name: "mirror", ref: "refs/heads/mirror", sha: sha("3"), class: "review", forgePr: 77 }]),
      { mode: "plan", plan: [] },
    ) as { queue: Array<Record<string, unknown>> }
    expect(queue[0]).toMatchObject({ prState: "unknown", prNumber: 77, prSummary: "unknown (PR #77)" })
  })
})

describe("repo-maintenance maintain workflow - one-time re-review of uncited superseded verdicts", () => {
  const sha = (c: string) => c.repeat(40)
  const SHA_FRESH = sha("1")
  const SHA_UNCITED = sha("2")
  const UNCITED = {
    triage: "superseded",
    agree: true,
    reviewer: "repo-maintenance-reviewer",
    gateVerdict: "superseded",
    citedPrs: [] as number[],
  }

  function reviewEntry(over: Record<string, unknown>) {
    return {
      kind: "local",
      date: "2026-01-01T00:00:00Z",
      author: "a",
      subject: "s",
      ageDays: 10,
      class: "review",
      status: "unmerged",
      history: "current",
      ahead: 1,
      behind: 0,
      residualFiles: ["a.txt"],
      residualFileCount: 1,
      lineCoverage: { added: 10, inBase: 5, pct: 50, missing: [], missingFiles: ["a.txt"] },
      ...over,
    }
  }

  function planOf(entries: Array<Record<string, unknown>>) {
    return {
      mode: "plan",
      plan: { repoRoot: "/repo", repoName: "repo", base: "origin/main", baseSha: sha("c"), scopes: ["local"], minLineCoverage: 95, entries },
      summary: { byClass: { local: { reclaim: 0, review: entries.length, hold: 0 } }, byStatus: {} },
    }
  }

  type Queue = { queue: Array<Record<string, unknown>>; alreadyReviewed: number; rereviewQueued: number }
  async function buildQueue(plan: unknown, opts?: Record<string, unknown>): Promise<Queue> {
    const entry = (await import(join(dirname(WORKFLOW_PATH), "entry.mjs"))) as {
      buildReviewQueue: (p: unknown, w: unknown, o?: Record<string, unknown>) => Queue
    }
    return entry.buildReviewQueue(plan, undefined, opts)
  }

  it("queues an agreed superseded verdict that cites no PR under the guard, after every unreviewed tip; nothing else with a verdict", async () => {
    const plan = planOf([
      reviewEntry({ name: "uncited", ref: "refs/heads/uncited", sha: SHA_UNCITED, ageDays: 1, verdict: UNCITED }),
      reviewEntry({ name: "fresh", ref: "refs/heads/fresh", sha: SHA_FRESH, ageDays: 30 }),
      // Each of these misses one condition.
      reviewEntry({ name: "cited", ref: "refs/heads/cited", sha: sha("3"), verdict: { ...UNCITED, citedPrs: [12] } }),
      reviewEntry({ name: "rereviewed", ref: "refs/heads/rereviewed", sha: sha("4"), verdict: { ...UNCITED, revision: 1 } }),
      reviewEntry({ name: "covered", ref: "refs/heads/covered", sha: sha("5"), verdict: UNCITED, lineCoverage: { added: 10, inBase: 10, pct: 100, missing: [] } }),
      reviewEntry({ name: "approved", ref: "refs/heads/approved", sha: sha("6"), verdict: { ...UNCITED, operator: { by: "human" } } }),
      reviewEntry({ name: "obsolete", ref: "refs/heads/obsolete", sha: sha("7"), verdict: { ...UNCITED, triage: "obsolete", gateVerdict: "obsolete" } }),
      reviewEntry({ name: "gate-only", ref: "refs/heads/gate-only", sha: sha("8"), verdict: { ...UNCITED, gateVerdict: "obsolete" } }),
      reviewEntry({ name: "disagreed", ref: "refs/heads/disagreed", sha: sha("9"), verdict: { ...UNCITED, agree: false } }),
      // An older engine reports no citedPrs: never guess.
      reviewEntry({ name: "old-engine", ref: "refs/heads/old-engine", sha: sha("a"), verdict: { triage: "superseded", agree: true, reviewer: "r" } }),
    ])
    const { queue, rereviewQueued, alreadyReviewed } = await buildQueue(plan)
    // The unreviewed tip goes first even though the re-review tip is newer.
    expect(queue.map(c => c.name)).toEqual(["fresh", "uncited"])
    expect(queue[0]!.rereview).toBeUndefined()
    expect(queue[1]!.rereview).toMatch(/cites no PR/)
    expect(queue[1]!.allTips).toEqual([{ sha: SHA_UNCITED, refs: ["refs/heads/uncited"] }])
    expect(rereviewQueued).toBe(1)
    expect(alreadyReviewed).toBe(8)

    expect((await buildQueue(plan, { rereviewUncited: false })).queue.map(c => c.name)).toEqual(["fresh"])
  })

  it("a name with an unreviewed tip is reviewed for that tip only; its re-review waits", async () => {
    const { queue, rereviewQueued } = await buildQueue(planOf([
      reviewEntry({ name: "foo", ref: "refs/heads/foo", sha: SHA_UNCITED, verdict: UNCITED }),
      reviewEntry({ kind: "remote", remote: "origin", name: "foo", ref: "refs/remotes/origin/foo", sha: SHA_FRESH }),
    ]))
    expect(queue).toHaveLength(1)
    expect(queue[0]!.sha).toBe(SHA_FRESH)
    expect(queue[0]!.rereview).toBeUndefined()
    expect(rereviewQueued).toBe(0)
  })

  async function run(opts: { input?: Record<string, unknown>; rerecorded: boolean }) {
    const firstPlan = planOf([
      reviewEntry({ name: "fresh", ref: "refs/heads/fresh", sha: SHA_FRESH }),
      reviewEntry({ name: "uncited", ref: "refs/heads/uncited", sha: SHA_UNCITED, verdict: UNCITED }),
    ])
    // After review: both tips carry a verdict; the re-review replaced the old one only when `rerecorded`.
    const rerecordedVerdict = opts.rerecorded ? { ...UNCITED, citedPrs: [42], revision: 1 } : UNCITED
    const verifyPlan = planOf([
      reviewEntry({ name: "fresh", ref: "refs/heads/fresh", sha: SHA_FRESH, verdict: { triage: "obsolete", agree: true, reviewer: "r", citedPrs: [] } }),
      reviewEntry({ name: "uncited", ref: "refs/heads/uncited", sha: SHA_UNCITED, verdict: rerecordedVerdict }),
    ])
    let branchGcCalls = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") return mcpResult(++branchGcCalls === 1 ? firstPlan : verifyPlan)
      if (name === "branch_gc_verdict_get") {
        // The old record of the uncited tip is in the store from the start.
        const record =
          inputs.sha === SHA_UNCITED
            ? { sha: inputs.sha, ...(opts.rerecorded ? { revision: 1, landedIn: [{ pr: 42 }] } : {}) }
            : { sha: inputs.sha }
        return mcpResult({ sha: inputs.sha, found: true, missing: false, record })
      }
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const { host, spawns, sends } = recordingAgentHost()
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({ workflow: compiled, agents: host, input: { repoRoot: "/repo", probeReviewer: false, ...opts.input } })
    return { spawns, sends, output: output as { report: string; gaps: Array<{ name: string; sha: string }> } }
  }

  const reviewPromptOf = (sends: Array<{ prompt: string }>, s: string) => sends.find(x => x.prompt.startsWith("Review the") && x.prompt.includes(`(tip ${s})`))?.prompt

  it("re-reviews the uncited tip with a prompt that says why, and the report counts it", async () => {
    const { sends, output } = await run({ rerecorded: true })
    const rereview = reviewPromptOf(sends, SHA_UNCITED)!
    expect(rereview).toContain("This is a RE-REVIEW.")
    expect(rereview).toContain("Find the merged PR that landed this work and cite it: pass landedIn")
    expect(rereview).toContain("change the verdict")
    expect(reviewPromptOf(sends, SHA_FRESH)).not.toContain("RE-REVIEW")
    expect(sends.some(s => s.prompt.startsWith("You did not call branch_gc_verdict"))).toBe(false)
    expect(output.gaps).toEqual([])
    expect(output.report).toContain("queue: 1 unreviewed tip(s) then 1 re-review(s), newest first — 2 picked for this run")
    expect(output.report).toContain("- re-reviewed 1 of 1 tip(s) whose stored superseded verdict agreed but cites no PR, under the 95% line guard")
    expect(output.report).toContain("cite it in `landedIn` or change the verdict")
  })

  it("a re-review that recorded nothing new is missing: nudged, retried, then a gap (the old verdict does not count)", async () => {
    const { sends, spawns, output } = await run({ rerecorded: false })
    expect(sends.filter(s => s.prompt.startsWith("You did not call branch_gc_verdict"))).toHaveLength(1)
    expect(spawns.filter(s => s.stepId === "reviewRetryLarge")).toHaveLength(1)
    expect(output.gaps).toEqual([{ name: "uncited", sha: SHA_UNCITED, refs: ["refs/heads/uncited"] }])
  })

  it("re-reviews count against maxReviews after the unreviewed tips", async () => {
    const { sends, output } = await run({ rerecorded: true, input: { maxReviews: 1 } })
    expect(reviewPromptOf(sends, SHA_FRESH)).toBeDefined()
    expect(reviewPromptOf(sends, SHA_UNCITED)).toBeUndefined()
    expect(output.report).toContain("- re-reviewed 0 of 1 tip(s)")
    expect(output.report).toContain("not reviewed this run (1)")
  })

  it("rereviewUncited:false and requireOperatorBelowGuard:true turn re-reviews off", async () => {
    for (const input of [{ rereviewUncited: false }, { requireOperatorBelowGuard: true }]) {
      const { sends, output } = await run({ rerecorded: true, input })
      expect(reviewPromptOf(sends, SHA_UNCITED)).toBeUndefined()
      expect(output.report).not.toContain("re-review")
    }
  })
})

// ── fail loud: probe + empty-turn share ──────────────────────────────────

describe("repo-maintenance maintain: fail loud on a dead reviewer", () => {
  const sha = (i: number) => i.toString(16).padStart(40, "0")
  const EMPTY = "reviewer produced an empty turn (commonly an auth failure or an invalid model id)"

  function plan(n: number) {
    const entries = Array.from({ length: n }, (_, k) => ({
      kind: "local",
      name: `feat/b${k + 1}`,
      ref: `refs/heads/feat/b${k + 1}`,
      sha: sha(k + 1),
      date: "2026-01-01T00:00:00Z",
      author: "a",
      subject: "s",
      ageDays: 10 + k,
      class: "review",
      status: "unmerged",
      history: "current",
      ahead: 1,
      behind: 0,
      residualFiles: ["a.txt"],
      residualFileCount: 1,
    }))
    return {
      mode: "plan",
      plan: { repoRoot: "/repo", repoName: "repo", base: "origin/main", baseSha: "c".repeat(40), scopes: ["local"], minLineCoverage: 95, entries },
      summary: { byClass: { local: { reclaim: 0, review: n, hold: 0 } }, byStatus: {} },
    }
  }

  /** `failWhen(prompt)` true ⇒ that agent turn throws `EMPTY`. */
  async function run(opts: { n: number; failWhen: (prompt: string) => boolean; input?: Record<string, unknown> }) {
    const notifications: string[] = []
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      if (name === "worktree_gc") return fakeWorktreeGc(inputs)
      if (name === "branch_gc") return mcpResult(plan(opts.n))
      if (name === "branch_gc_verdict_get") return mcpResult({ sha: inputs.sha, found: true, missing: false, record: null })
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "transmit_message") {
        notifications.push(String(inputs.text))
        return mcpResult({ ok: true })
      }
      throw new Error(`unexpected tool '${name}'`)
    })
    const spawns: Array<{ stepId?: string; access?: { profileRef?: string } }> = []
    const host: AgentSessionHost = {
      spawn: vi.fn(async (_adapter, o) => {
        spawns.push({ stepId: (o as { stepId?: string }).stepId, access: (o as { access?: { profileRef?: string } }).access })
        return `sess_${spawns.length}`
      }),
      sendPromptAndWait: vi.fn(async (_id: string, prompt: string) => {
        if (opts.failWhen(prompt)) throw new Error(EMPTY)
      }),
      resolveByLabel: vi.fn(() => undefined),
    }
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const settled = await runWorkflow({
      workflow: compiled,
      agents: host,
      cwd: tmpdir(),
      input: { repoRoot: "/repo", notify: { provider: "telegram", address: "1" }, ...opts.input },
    }).then(
      r => ({ ok: true as const, output: r.output as { report: string; runHealth: { failed: boolean } } }),
      (e: Error) => ({ ok: false as const, error: String(e.message) }),
    )
    return { settled, notifications, spawns }
  }

  const isReview = (p: string) => p.startsWith("Review the")

  it("28 of 28 empty reviewer turns end the run failed (not done), and the alert names the role, model and profile", async () => {
    const { settled, notifications } = await run({ n: 4, failWhen: isReview, input: { probeReviewer: false } })
    expect(settled.ok).toBe(false)
    expect((settled as { error: string }).error).toContain("step 'failRun'")
    // The operator is alerted, and the text is a failure, not a success report.
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toContain("RUN FAILED")
    expect(notifications[0]).toContain("4 of 4 reviewer turns ended with an empty turn (100%, limit 50%)")
    expect(notifications[0]).toMatch(/role `review\.small`: 4 of 4 turns empty - model .*, adapter .*, profile /)
  })

  it("a minority of empty turns stays under maxEmptyTurnShare: the run is done", async () => {
    let seen = 0
    const { settled } = await run({ n: 4, failWhen: p => isReview(p) && ++seen === 1, input: { probeReviewer: false } })
    expect(settled.ok).toBe(true)
    expect((settled as { output: { report: string } }).output.report).not.toContain("RUN FAILED")
    // The share is configurable.
    seen = 0
    const strict = await run({ n: 4, failWhen: p => isReview(p) && ++seen === 1, input: { probeReviewer: false, maxEmptyTurnShare: 0.2 } })
    expect(strict.settled.ok).toBe(false)
  })

  it("a failing pre-flight probe aborts before any candidate is reviewed, naming the role", async () => {
    const { settled, notifications, spawns } = await run({ n: 3, failWhen: p => p.startsWith("Pre-flight check") })
    expect(settled.ok).toBe(false)
    expect((settled as { error: string }).error).toContain("step 'failRun'")
    expect(spawns.filter(s => s.stepId === "reviewOne")).toHaveLength(0)
    expect(spawns.filter(s => s.stepId === "reviewProbeTurn")).toHaveLength(1)
    expect(notifications[0]).toContain("pre-flight probe failed; no candidate was reviewed (aborted early)")
    expect(notifications[0]).toContain("role `review.small`")
  })

  it("a healthy probe lets the run review as before", async () => {
    const { settled, spawns } = await run({ n: 2, failWhen: () => false })
    expect(settled.ok).toBe(true)
    expect(spawns.filter(s => s.stepId === "reviewProbeTurn")).toHaveLength(1)
    expect(spawns.filter(s => s.stepId === "reviewOne")).toHaveLength(2)
  })
})

// ── salvage follow-up ───────────────────────────────────────────────────

describe("repo-maintenance maintain: salvage follow-up", () => {
  const sha = (c: string) => c.repeat(40)
  const NOW = Date.parse("2026-11-17T00:00:00Z")
  const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString()
  type Entry = Record<string, unknown>
  type Item = { name: string; action: string; merge: string; title: string; verdictAgeDays: number | null; baseMoved: number | null; titleFromReviewer: boolean }

  const salvageVerdict = (over: Record<string, unknown> = {}) => ({
    triage: "salvage",
    agree: null,
    reviewer: "repo-maintenance-reviewer",
    citedPrs: [] as number[],
    recordedAt: daysAgo(3),
    baseMoved: 10,
    ...over,
  })
  function entry(over: Entry): Entry {
    return {
      kind: "local",
      date: "2026-01-01T00:00:00Z",
      author: "a",
      subject: "tip subject",
      ageDays: 30,
      class: "review",
      status: "unmerged",
      history: "current",
      ahead: 1,
      behind: 0,
      conflicts: false,
      mergedTree: sha("f"),
      ...over,
    }
  }
  const planOf = (entries: Entry[]) => ({
    mode: "plan",
    plan: { repoRoot: "/repo", repoName: "repo", base: "origin/main", baseSha: sha("c"), scopes: ["local"], minLineCoverage: 95, entries },
    summary: { byClass: { local: { reclaim: 0, review: entries.length, hold: 0 } }, byStatus: {} },
  })
  type Mod = {
    buildSalvageFollowUp: (e: unknown, o?: Record<string, unknown>) => Item[]
    buildReviewQueue: (p: unknown, w: unknown, o?: Record<string, unknown>) => { queue: Array<Record<string, unknown>>; rereviewQueued: number }
    buildReport: (b: unknown) => string
  }
  const load = async () => (await import(join(dirname(WORKFLOW_PATH), "entry.mjs"))) as Mod

  it("a fresh salvage verdict is a pr-candidate with the reviewer's title and its merge status; an old one is stale-salvage", async () => {
    const { buildSalvageFollowUp } = await load()
    const items = buildSalvageFollowUp(
      [
        entry({ name: "fresh-clean", ref: "refs/heads/fresh-clean", sha: sha("1"), verdict: salvageVerdict({ prTitle: "Add the retry queue" }) }),
        entry({ name: "fresh-conflict", ref: "refs/heads/fresh-conflict", sha: sha("2"), conflicts: true, mergedTree: null, verdict: salvageVerdict({ salvage: "Keep the parser fix\nand more" }) }),
        entry({ name: "old", ref: "refs/heads/old", sha: sha("3"), verdict: salvageVerdict({ recordedAt: daysAgo(29) }) }),
        // A twin ref of the same tip is one item.
        entry({ kind: "remote", name: "fresh-clean", ref: "refs/remotes/origin/fresh-clean", sha: sha("1"), verdict: salvageVerdict({ prTitle: "Add the retry queue" }) }),
        // Not salvage: ignored.
        entry({ name: "obsolete", ref: "refs/heads/obsolete", sha: sha("4"), verdict: { ...salvageVerdict(), triage: "obsolete" } }),
      ],
      { nowMs: NOW },
    )
    expect(items.map(i => [i.name, i.action, i.merge])).toEqual([
      ["fresh-clean", "pr-candidate", "clean"],
      ["old", "stale-salvage", "clean"],
      ["fresh-conflict", "pr-candidate", "conflict"],
    ])
    expect(items[0]).toMatchObject({ title: "Add the retry queue", titleFromReviewer: true, verdictAgeDays: 3 })
    expect(items[2]).toMatchObject({ title: "Keep the parser fix", titleFromReviewer: false })
    expect(items[1]!.verdictAgeDays).toBe(29)
    // The threshold is configurable: at 30 days the 29-day verdict is still a candidate.
    expect(buildSalvageFollowUp([entry({ name: "old", ref: "refs/heads/old", sha: sha("3"), verdict: salvageVerdict({ recordedAt: daysAgo(29) }) })], { nowMs: NOW, staleDays: 30 })[0]!.action).toBe("pr-candidate")
  })

  it("re-reviews a salvage tip once base moved more than M commits since the verdict; a calm base and an operator-approved tip are left", async () => {
    const { buildReviewQueue } = await load()
    const plan = planOf([
      entry({ name: "moved", ref: "refs/heads/moved", sha: sha("1"), verdict: salvageVerdict({ baseMoved: 101 }) }),
      entry({ name: "calm", ref: "refs/heads/calm", sha: sha("2"), verdict: salvageVerdict({ baseMoved: 100 }) }),
      entry({ name: "old-engine", ref: "refs/heads/old-engine", sha: sha("3"), verdict: { ...salvageVerdict(), baseMoved: undefined } }),
      entry({ name: "operator", ref: "refs/heads/operator", sha: sha("4"), verdict: salvageVerdict({ baseMoved: 900, operator: { by: "jeremy" } }) }),
      entry({ name: "fresh", ref: "refs/heads/fresh", sha: sha("5"), verdict: undefined }),
    ])
    const { queue, rereviewQueued } = await buildReviewQueue(plan, undefined)
    expect(queue.map(c => c.name)).toEqual(["fresh", "moved"])
    expect(queue[1]).toMatchObject({ rereviewKind: "salvage" })
    expect(String(queue[1]!.rereview)).toContain("base gained 101 commits")
    expect(rereviewQueued).toBe(1)
    expect((await buildReviewQueue(plan, undefined, { salvageRereviewMoved: 5 })).queue.map(c => c.name)).toEqual(["fresh", "moved", "calm"])
    expect((await buildReviewQueue(plan, undefined, { rereviewSalvage: false })).queue.map(c => c.name)).toEqual(["fresh"])
  })

  it("the report ends each salvage verdict in a next action and says it is report only", async () => {
    const { buildReport } = await load()
    const verify = planOf([
      entry({ name: "fresh-clean", ref: "refs/heads/fresh-clean", sha: sha("1"), verdict: salvageVerdict({ prTitle: "Add the retry queue" }) }),
      entry({ name: "old", ref: "refs/heads/old", sha: sha("3"), verdict: salvageVerdict({ recordedAt: daysAgo(29), baseMoved: 400 }) }),
    ])
    const report = buildReport({
      input: { nowMs: NOW },
      steps: { branchGcPlan: verify, branchGcVerify: verify, worktreeGcPlan: { mode: "plan", entries: [] }, reviewCandidates: [], reviewQueue: { queue: [], alreadyReviewed: 0 }, gaps: [] },
    })
    expect(report).toContain("## Salvage follow-up (2)")
    expect(report).toContain("**pr-candidate (1)**")
    expect(report).toContain("`fresh-clean` - clean - base +10 commits since the verdict - verdict 3d old - proposed title: Add the retry queue")
    expect(report).toContain("**stale-salvage (1)**")
    expect(report).toContain("`old` - re-review or abandon (verdict 29d old) - clean - base +400 commits since the verdict - title (no reviewer proposal): tip subject")
    expect(report).toContain("Nothing here deletes a branch")
    expect(report).toContain("No PR is opened by the run unless `maintain.salvage.openDraftPrs`")
    expect(report).not.toContain("needs a human")
  })

  it("gives each pr-candidate the command that opens its PR: title, branch, base; pushes a local-only branch first; none for an open PR", async () => {
    const { buildReport } = await load()
    const verify = planOf([
      // Pushed (a remote twin of the same tip).
      entry({ name: "feat/retry", ref: "refs/heads/feat/retry", sha: sha("1"), verdict: salvageVerdict({ prTitle: "Add the retry queue (it's back)" }) }),
      entry({ kind: "remote", remote: "origin", name: "feat/retry", ref: "refs/remotes/origin/feat/retry", sha: sha("1"), verdict: salvageVerdict({ prTitle: "Add the retry queue (it's back)" }) }),
      // Local only, and conflicting.
      entry({ name: "wt/parser", ref: "refs/heads/wt/parser", sha: sha("2"), conflicts: true, mergedTree: null, verdict: salvageVerdict({ prTitle: "Keep the parser fix" }) }),
      // Already has an open PR.
      entry({ name: "wt/open", ref: "refs/heads/wt/open", sha: sha("5"), headPr: { state: "open", number: 77 }, verdict: salvageVerdict({ prTitle: "Already proposed" }) }),
      // Stale: no command, a re-review-or-abandon line.
      entry({ name: "wt/old", ref: "refs/heads/wt/old", sha: sha("3"), verdict: salvageVerdict({ recordedAt: daysAgo(40) }) }),
    ])
    const report = buildReport({
      input: { nowMs: NOW },
      steps: { branchGcPlan: verify, branchGcVerify: verify, worktreeGcPlan: { mode: "plan", entries: [] }, reviewCandidates: [], reviewQueue: { queue: [], alreadyReviewed: 0 }, gaps: [] },
    })
    const block = report.slice(report.indexOf("```sh"), report.indexOf("```", report.indexOf("```sh") + 5))
    expect(block).toContain("cd /repo\n")
    expect(block).toContain(
      "# feat/retry\ngh pr create --base main --head feat/retry --title 'Add the retry queue (it'\\''s back)' --body 'Salvage of `feat/retry` (111111111111):",
    )
    expect(block).toContain("# wt/parser: conflicts with main, rebase it; not on the remote yet, pushed first\ngit push -u origin wt/parser && gh pr create --base main --head wt/parser --title 'Keep the parser fix'")
    expect(block).toContain("# wt/open: PR #77 is already open, nothing to do")
    expect(block).not.toContain("--head wt/open")
    expect(block).not.toContain("wt/old")
    expect(report).toContain("`wt/old` - re-review or abandon (verdict 40d old)")
  })

  it("openDraftPrs: opens each pushed pr-candidate with no open PR as a draft (title and body as argv), reports the url or the refusal; off by default", async () => {
    const verify = planOf([
      entry({ kind: "remote", remote: "origin", name: "feat/a", ref: "refs/remotes/origin/feat/a", sha: sha("1"), verdict: salvageVerdict({ prTitle: "Land A; rm -rf $HOME" }) }),
      entry({ kind: "remote", remote: "origin", name: "feat/b", ref: "refs/remotes/origin/feat/b", sha: sha("2"), verdict: salvageVerdict({ prTitle: "Land B" }) }),
      entry({ name: "wt/local", ref: "refs/heads/wt/local", sha: sha("3"), verdict: salvageVerdict({ prTitle: "Local only" }) }),
      entry({ kind: "remote", remote: "origin", name: "feat/open", ref: "refs/remotes/origin/feat/open", sha: sha("4"), headPr: { state: "open", number: 9 }, verdict: salvageVerdict() }),
      entry({ kind: "remote", remote: "origin", name: "feat/stale", ref: "refs/remotes/origin/feat/stale", sha: sha("5"), verdict: salvageVerdict({ recordedAt: daysAgo(30) }) }),
    ])
    const run = async (opts: { input?: Record<string, unknown>; config?: boolean | "throw" }) => {
      const gates: Array<{ command: string; args: readonly string[]; cwd: string }> = []
      const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
        if (name === "worktree_gc") return fakeWorktreeGc(inputs)
        if (name === "branch_gc") return mcpResult(verify)
        if (name === "config_get") {
          if (opts.config === "throw" || opts.config === undefined) throw new Error("config unreadable")
          return mcpResult({ revision: "r", path: "/x", keys: [{ path: "maintain.salvage.openDraftPrs", value: opts.config, effective: opts.config }] })
        }
        if (name === "branch_gc_verdict_get") return mcpResult({ sha: inputs.sha, found: false, missing: true })
        if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
        if (name === "model_roles") return modelRolesResult(inputs)
        if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
        throw new Error(`unexpected tool '${name}'`)
      })
      const handle = await loadWorkflowHandle(WORKFLOW_PATH)
      const compiled = compileWorkflow(handle, {
        ...createDaemonToolRegistry(handle, dispatchTool),
        agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
      })
      const { output } = await runWorkflow({
        workflow: compiled,
        agents: fakeAgentHost(vi.fn(async () => "sess_x")),
        input: { repoRoot: "/repo", probeReviewer: false, nowMs: NOW, ...opts.input },
        runGateCommand: async spec => {
          if (spec.command !== "sh" || spec.args[0] !== "-c") return { exitCode: 0, stdout: "", stderr: "" }
          gates.push(spec)
          if (spec.args[4] === "feat/b") return { exitCode: 1, stdout: "", stderr: "a pull request for branch feat/b already exists" }
          return { exitCode: 0, stdout: `{"url":"https://github.com/o/r/pull/${100 + gates.length}"}\n`, stderr: "" }
        },
      })
      return { gates, report: (output as { report: string }).report }
    }
    // Config on: two pushed, fresh, PR-less candidates; the local-only, open-PR and stale ones are not opened.
    const on = await run({ config: true })
    expect(on.gates.map(g => g.args.slice(3))).toEqual([
      ["main", "feat/a", "Land A; rm -rf $HOME", expect.stringContaining("Salvage of `feat/a`")],
      ["main", "feat/b", "Land B", expect.stringContaining("Salvage of `feat/b`")],
    ])
    expect(on.gates[0]!.cwd).toBe("/repo")
    // The script only sees the title through "$3": never interpolated into the shell source.
    expect(on.gates[0]!.args[1]).toContain('gh pr create --draft --base "$1" --head "$2" --title "$3" --body "$4"')
    expect(on.gates[0]!.args[1]).not.toContain("Land A")
    expect(on.report).toContain("`maintain.salvage.openDraftPrs` is on")
    expect(on.report).toMatch(/`feat\/a` - .* - draft PR opened: https:\/\/github\.com\/o\/r\/pull\/101/)
    expect(on.report).toMatch(/`feat\/b` - .* - draft PR failed: /)
    // An opened one gets no command; the refused and the local-only ones keep theirs.
    expect(on.report).not.toContain("--head feat/a")
    expect(on.report).toContain("--head feat/b")
    expect(on.report).toContain("git push -u origin wt/local && gh pr create")
    // Off by default (unreadable config), off when the config says false, and the input wins over the config.
    expect((await run({ config: "throw" })).gates).toEqual([])
    expect((await run({ config: false })).gates).toEqual([])
    expect((await run({ config: true, input: { openDraftPrs: false } })).gates).toEqual([])
    expect((await run({ config: "throw", input: { openDraftPrs: true } })).gates).toHaveLength(2)
  })
})

describe("repo-maintenance maintain: leftovers", () => {
  const sha = (c: string) => c.repeat(40)
  const NOW = Date.parse("2026-12-11T09:00:00Z")
  const verdict = (triage: string, over: Record<string, unknown> = {}) => ({
    triage,
    agree: false,
    reviewer: "r",
    recordedAt: new Date(NOW - 86_400_000).toISOString(),
    ...(triage === "salvage" ? { salvage: "keep it", prTitle: "feat: keep it" } : {}),
    ...over,
  })
  const branch = (name: string, c: string, v: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    kind: "local", name, ref: `refs/heads/${name}`, sha: sha(c), date: "2026-11-01T00:00:00Z", author: "a", subject: "s",
    ageDays: 40, class: "review", status: "unmerged", history: "current", ahead: 1, behind: 0, verdict: v, ...over,
  })
  const wt = (name: string, c: string, over: Record<string, unknown> = {}) => ({
    path: `/wt/${name}`, branch: name, head: sha(c), class: "hold", tree: "clean",
    integration: { state: "unpushed" }, liveness: { state: "idle", sessionCount: 0 }, ...over,
  })
  const held = { class: "hold", holdReason: "worktree" }
  const branches = [
    branch("feat/keep", "1", verdict("salvage"), { ...held, holdDetail: "/wt/feat/keep" }),
    branch("feat/no-worktree", "2", verdict("salvage", { recordedAt: "2026-09-01T00:00:00Z" })),
    branch("feat/busy", "3", verdict("salvage"), { ...held, holdDetail: "/wt/feat/busy" }),
    branch("feat/recent", "4", verdict("salvage"), { ...held, holdDetail: "/wt/feat/recent" }),
    branch("feat/pr-open", "5", verdict("salvage"), { headPr: { state: "open", number: 9 } }),
    branch("feat/unclear", "6", verdict("unclear")),
  ]
  const worktrees = [
    wt("feat/keep", "1"),
    wt("feat/busy", "3", { liveness: { state: "sessions", sessionCount: 1 } }),
    wt("feat/recent", "4", { holdReason: "recent-activity" }),
    wt("feat/dirty", "7", { tree: "dirty" }),
    wt("detached", "8", { branch: null }),
    wt("feat/unreviewed", "9"),
    wt("feat/merged", "a", { class: "reclaim", integration: { state: "merged", pr: 3 } }),
  ]
  const plan = {
    mode: "plan",
    summary: { total: branches.length, byClass: { local: { reclaim: 0, review: 3, hold: 3 } } },
    plan: { repoRoot: "/repo", repoName: "repo", base: "origin/main", baseSha: "abc", anchor: null, scopes: ["local"], entries: branches },
  }

  const run = async (input: Record<string, unknown>, settle: () => unknown = () => mcpResult({ mode: "apply", outcomes: [], leftovers: [] })) => {
    const calls: Array<Record<string, unknown>> = []
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      if (name === "worktree_gc") {
        calls.push(inputs)
        if (inputs.leftovers) return settle() as never
        return mcpResult(inputs.apply ? { mode: "apply", outcomes: [] } : { mode: "plan", plan: worktrees })
      }
      if (name === "branch_gc") return mcpResult(inputs.apply ? { mode: "apply", outcomes: [] } : plan)
      if (name === "config_get") throw new Error("config unreadable")
      if (name === "branch_gc_verdict_get") return mcpResult({ sha: inputs.sha, found: false, missing: true })
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
      throw new Error(`unexpected tool '${name}'`)
    })
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const prs: string[] = []
    const { output } = await runWorkflow({
      workflow: compiled,
      agents: fakeAgentHost(vi.fn(async () => "sess_x")),
      input: { repoRoot: "/repo", probeReviewer: false, rereviewSalvage: false, nowMs: NOW, ...input },
      runGateCommand: async spec => {
        if (spec.args[2] === "draft-pr") prs.push(String(spec.args[4]))
        return { exitCode: 0, stdout: '{"url":"u"}\n', stderr: "" }
      },
    })
    return { calls, prs, ...(output as { report: string; leftoverQuestions: Array<{ name: string; why: string }>; failures: unknown[] }) }
  }

  it("sends only idle work, before the applies, and never what a session or a recent change still holds", async () => {
    const r = await run({ applyMerged: true, resolveLeftovers: true })
    const at = r.calls.findIndex(c => c.leftovers)
    expect(at).toBeGreaterThan(0)
    expect(r.calls.findIndex(c => c.apply === true && !c.leftovers)).toBeGreaterThan(at)
    const { leftovers, maxNewPrs, apply } = r.calls[at] as { leftovers: Array<Record<string, unknown>>; maxNewPrs: number; apply: boolean }
    expect({ maxNewPrs, apply }).toEqual({ maxNewPrs: 5, apply: true })
    expect(leftovers.map(l => [l.action, l.branch ?? l.path, l.path])).toEqual([
      ["publish", "feat/keep", "/wt/feat/keep"],
      ["publish", "feat/no-worktree", undefined],
      ["park", "/wt/feat/dirty", "/wt/feat/dirty"],
      ["park", "/wt/detached", "/wt/detached"],
    ])
    expect(leftovers[0]).toMatchObject({ sha: sha("1"), title: "feat: keep it" })
  })

  it("is off without its own opt-in or without applyMerged, and then the report has no section", async () => {
    for (const input of [{ applyMerged: true }, { resolveLeftovers: true }, { applyMerged: false, resolveLeftovers: true }]) {
      const r = await run(input)
      expect(r.calls.some(c => c.leftovers)).toBe(false)
      expect(r.report).not.toContain("## Leftovers")
      expect(r.failures).toEqual([])
    }
  })

  it("replaces the openDraftPrs pass, so no PR is opened twice", async () => {
    const pushed = branches[1]!
    const kind = { kind: pushed.kind, ref: pushed.ref }
    Object.assign(pushed, { kind: "remote", remote: "origin", ref: "refs/remotes/origin/feat/no-worktree", verdict: verdict("salvage") })
    try {
      expect((await run({ openDraftPrs: true })).prs).toEqual(["feat/no-worktree"])
      expect((await run({ openDraftPrs: true, applyMerged: true, resolveLeftovers: true })).prs).toEqual([])
    } finally {
      Object.assign(pushed, kind)
    }
  })

  it("reports what was settled, what waits, and one list of questions", async () => {
    const r = await run({ applyMerged: true, resolveLeftovers: true, maxDraftPrs: 1 }, () =>
      mcpResult({
        mode: "apply",
        outcomes: [],
        leftovers: [
          { action: "publish", branch: "feat/keep", path: "/wt/feat/keep", result: "published", prOpened: true, prUrl: "https://forge.test/pull/1", worktreeRemoved: true },
          { action: "publish", branch: "feat/no-worktree", result: "skipped", reason: "waiting: this run reached its limit of new PRs" },
          { action: "park", branch: null, path: "/wt/feat/dirty", result: "needs-human", reason: "possible secret (env-file) in .env" },
          { action: "park", branch: "leftover/detached-8888888", path: "/wt/detached", result: "parked", sha: sha("8") },
        ],
      }),
    )
    expect(r.report).toContain("- settled: 1 worktree(s) removed, 1 draft PR(s) opened, 1 worktree(s) committed locally")
    expect(r.report).toContain("- waiting: 1 for a later run (1 new PRs at most per run), 0 in use")
    expect(r.report).toContain("draft PR for `feat/keep`: https://forge.test/pull/1")
    expect(r.report).toContain("- needs your answer: 2")
    expect(r.leftoverQuestions.map(q => q.name)).toEqual(["/wt/feat/dirty", "feat/unclear"])
    expect(r.report).toContain("possible secret (env-file) in .env")
  })

  it("asks once per kind of question, not once per worktree", async () => {
    const ignored = (n: number) => ({ action: "park", branch: null, path: `/wt/w${n}`, result: "needs-human", reason: `gitignored data only here: data${n}/` })
    const r = await run({ applyMerged: true, resolveLeftovers: true }, () =>
      mcpResult({ mode: "apply", outcomes: [], leftovers: [ignored(1), ignored(2), ignored(3)] }),
    )
    expect(r.report.match(/gitignored data only here/g)).toHaveLength(1)
    expect(r.report).toContain("- gitignored data only here (3): ")
    expect(r.leftoverQuestions).toHaveLength(4)
  })

  it("a failed call is reported and the rest of the run goes on", async () => {
    const r = await run({ applyMerged: true, resolveLeftovers: true }, () => {
      throw new Error("worktree_gc failed: boom")
    })
    expect(r.failures).toMatchObject([{ step: "leftoverResolve", status: "failed" }])
    expect(r.report).toMatch(/- not run: .*boom/)
    expect(r.calls.some(c => c.apply === true && !c.leftovers)).toBe(true)
  })
})

describe("repo-maintenance maintain: operator approval script", () => {
  const sha = (c: string) => c.repeat(40)
  const NOW = Date.parse("2026-12-11T09:00:00Z")
  const agreed = { triage: "superseded", gateVerdict: "superseded", agree: true, reviewer: "repo-maintenance-reviewer" }
  const reviewEntry = (over: Record<string, unknown>) => ({
    kind: "local",
    date: "2026-11-01T00:00:00Z",
    author: "a",
    subject: "s",
    ageDays: 40,
    class: "review",
    status: "unmerged",
    history: "current",
    ahead: 1,
    behind: 0,
    ...over,
  })
  // A dry run (no applyReviewed): agreed verdicts under the 95% guard,
  // as on 2026-12-11 when 24 of them sat in `review` with no next step.
  const plan = {
    mode: "plan",
    plan: {
      repoRoot: "/repo",
      repoName: "ts",
      base: "origin/main",
      baseSha: sha("c"),
      scopes: ["local", "remote"],
      minLineCoverage: 95,
      entries: [
        reviewEntry({ name: "wt/half", ref: "refs/heads/wt/half", sha: sha("1"), lineCoverage: { pct: 50, added: 40 }, verdict: agreed }),
        reviewEntry({ kind: "remote", remote: "origin", name: "wt/half", ref: "refs/remotes/origin/wt/half", sha: sha("1"), lineCoverage: { pct: 50, added: 40 }, verdict: agreed }),
        reviewEntry({ name: "wt/none", ref: "refs/heads/wt/none", sha: sha("2"), lineCoverage: { pct: 0, added: 12 }, verdict: { ...agreed, triage: "obsolete", gateVerdict: "obsolete" } }),
        // Not queued: over the guard, a verdict that did not agree, an operator already approved, no coverage.
        reviewEntry({ name: "wt/covered", ref: "refs/heads/wt/covered", sha: sha("3"), lineCoverage: { pct: 97, added: 40 }, verdict: agreed }),
        reviewEntry({ name: "wt/salvage", ref: "refs/heads/wt/salvage", sha: sha("4"), lineCoverage: { pct: 10, added: 40 }, verdict: { triage: "salvage", agree: false } }),
        reviewEntry({ name: "wt/approved", ref: "refs/heads/wt/approved", sha: sha("5"), lineCoverage: { pct: 10, added: 40 }, verdict: { ...agreed, operator: { by: "jeremy" } } }),
        reviewEntry({ name: "wt/unmeasured", ref: "refs/heads/wt/unmeasured", sha: sha("6"), verdict: agreed }),
      ],
    },
    summary: { byClass: { local: { reclaim: 0, review: 7, hold: 0 }, remote: { reclaim: 0, review: 1, hold: 0 } }, byStatus: {} },
  }

  it("a dry run ends in one approval script (bundle first, one approve per full sha with its coverage) and writes it under ~/.agentproto/branch-gc/<repo>/", async () => {
    const home = await mkdtemp(join(tmpdir(), "maintain-approve-"))
    vi.stubEnv("AGENTPROTO_HOME", home)
    try {
      const looked: string[] = []
      const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
        if (name === "worktree_gc") return fakeWorktreeGc(inputs)
        if (name === "branch_gc") return mcpResult(plan)
        if (name === "branch_gc_verdict_get") {
          looked.push(String(inputs.sha))
          return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha, gate: { reason: `landed upstream (${String(inputs.sha).slice(0, 1)})` } } })
        }
        if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
        if (name === "model_roles") return modelRolesResult(inputs)
        if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
        if (name === "config_get") throw new Error("no config")
        throw new Error(`unexpected tool '${name}'`)
      })
      const handle = await loadWorkflowHandle(WORKFLOW_PATH)
      const compiled = compileWorkflow(handle, {
        ...createDaemonToolRegistry(handle, dispatchTool),
        agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
      })
      const { output } = await runWorkflow({
        workflow: compiled,
        agents: fakeAgentHost(vi.fn(async () => "sess_x")),
        input: { repoRoot: "/repo", probeReviewer: false, nowMs: NOW },
      })
      const out = output as { report: string; approvalScript: { tips: number; path: string; written: boolean } }
      const path = join(home, "branch-gc", "ts", "approve-2026-12-11.sh")
      expect(out.approvalScript).toMatchObject({ tips: 2, path, written: true })
      const report = out.report
      const queue = report.slice(report.indexOf("## Human decision queue - reviewer agreed, under the line guard (2)"))
      expect(queue.length).toBeLessThan(report.length)
      // Rows, lowest coverage first, with the stored reason (looked up in a dry run too).
      expect(queue).toContain(`- \`wt/none\` (${sha("2")}) [local] - 0% line coverage`)
      expect(queue).toContain("reason: landed upstream (2)")
      expect(queue.indexOf("`wt/none`")).toBeLessThan(queue.indexOf("`wt/half`"))
      expect(looked).toEqual(expect.arrayContaining([sha("1"), sha("2")]))
      expect(queue).toContain(`Saved as \`${path}\`: run \`BY=<your name> sh ${path}\`.`)
      for (const skipped of ["wt/covered", "wt/salvage", "wt/approved", "wt/unmeasured"]) expect(queue).not.toContain(skipped)
      // The file on disk is the script the report shows, executable.
      const script = await readFile(path, "utf8")
      expect((await stat(path)).mode & 0o777).toBe(0o755)
      expect(queue).toContain(script.trimEnd())
      const lines = script.split("\n")
      const bundleAt = lines.findIndex(l => l.startsWith('git -C "$REPO" bundle create "$BUNDLE"'))
      const firstApprove = lines.findIndex(l => l.startsWith("agentproto branch gc approve "))
      expect(bundleAt).toBeGreaterThan(-1)
      expect(bundleAt).toBeLessThan(firstApprove)
      expect(lines.slice(bundleAt + 1, bundleAt + 5)).toEqual([
        "  refs/heads/wt/none \\",
        "  refs/heads/wt/half \\",
        "  refs/remotes/origin/wt/half \\",
        "  '^origin/main'",
      ])
      expect(script).toContain("set -eu\n")
      expect(script).toContain('OUT="${AGENTPROTO_HOME:-$HOME/.agentproto}/branch-gc/"ts\n')
      expect(script).toContain('BUNDLE="$OUT/approve-2026-12-11.bundle"\n')
      expect(lines.filter(l => l.startsWith("agentproto branch gc approve "))).toEqual([
        `agentproto branch gc approve ${sha("2")} --by "$BY" --repo "$REPO" || failed=$((failed + 1))  # 0% line coverage: wt/none`,
        `agentproto branch gc approve ${sha("1")} --by "$BY" --repo "$REPO" || failed=$((failed + 1))  # 50% line coverage: wt/half`,
      ])
      expect(script).toContain("an agent session is refused (HTTP 403), on purpose")
    } finally {
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  })

  it("the script runs: it bundles every queued ref minus base before approving, and a refused approval does not stop the others", async () => {
    type Mod = { operatorApprovalScript: (tips: unknown[], o?: Record<string, unknown>) => string }
    const { operatorApprovalScript } = (await import(join(dirname(WORKFLOW_PATH), "entry.mjs"))) as Mod
    const dir = await mkdtemp(join(tmpdir(), "maintain-approve-run-"))
    try {
      const git = (...a: string[]) => execFileSync("git", ["-C", join(dir, "repo"), ...a], { encoding: "utf8" }).trim()
      execFileSync("git", ["init", "-q", "-b", "main", join(dir, "repo")])
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base")
      git("update-ref", "refs/remotes/origin/main", "HEAD")
      git("checkout", "-q", "-b", "wt/a")
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "a")
      const tipA = git("rev-parse", "HEAD")
      git("checkout", "-q", "-b", "wt/b", "main")
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "b")
      const tipB = git("rev-parse", "HEAD")
      // A fake `agentproto` that logs its argv and refuses tip A.
      await mkdir(join(dir, "bin"))
      await writeFile(join(dir, "bin", "agentproto"), `#!/bin/sh\necho "$@" >> "${join(dir, "calls.log")}"\ncase "$4" in ${tipA}) exit 1;; esac\n`, { mode: 0o755 })
      const script = operatorApprovalScript(
        [
          { sha: tipA, names: ["wt/a"], refs: ["refs/heads/wt/a"], pct: 10 },
          { sha: tipB, names: ["wt/b"], refs: ["refs/heads/wt/b"], pct: 60 },
        ],
        { repoRoot: join(dir, "repo"), repoName: "repo", base: "origin/main", nowMs: Date.parse("2026-12-11T00:00:00Z") },
      )
      await writeFile(join(dir, "approve.sh"), script)
      const env = { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, AGENTPROTO_HOME: join(dir, "home"), BY: "Jeremy" }
      let code = 0
      try {
        execFileSync("sh", [join(dir, "approve.sh")], { env, stdio: "pipe" })
      } catch (err) {
        code = (err as { status: number }).status
      }
      expect(code).toBe(1)
      const calls = (await readFile(join(dir, "calls.log"), "utf8")).trim().split("\n")
      expect(calls).toEqual([
        `branch gc approve ${tipA} --by Jeremy --repo ${join(dir, "repo")}`,
        `branch gc approve ${tipB} --by Jeremy --repo ${join(dir, "repo")}`,
      ])
      const bundle = join(dir, "home", "branch-gc", "repo", "approve-2026-12-11.bundle")
      const heads = execFileSync("git", ["bundle", "list-heads", bundle], { encoding: "utf8" })
      expect(heads).toContain(`${tipA} refs/heads/wt/a`)
      expect(heads).toContain(`${tipB} refs/heads/wt/b`)
      // Without BY the script stops before touching anything.
      let noBy = 0
      try {
        execFileSync("sh", [join(dir, "approve.sh")], { env: { ...env, BY: "" }, stdio: "pipe" })
      } catch (err) {
        noBy = (err as { status: number }).status
      }
      expect(noBy).not.toBe(0)
      expect((await readFile(join(dir, "calls.log"), "utf8")).trim().split("\n")).toHaveLength(2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("repo-maintenance maintain: approval script and draft PRs when a branch_gc call fails", () => {
  const sha = (c: string) => c.repeat(40)
  const NOW = Date.parse("2026-12-12T09:00:00Z")
  const mcpError = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true })
  const agreed = { triage: "superseded", gateVerdict: "superseded", agree: true, reviewer: "repo-maintenance-reviewer" }
  const salvage = { triage: "salvage", agree: null, reviewer: "repo-maintenance-reviewer", recordedAt: new Date(NOW - 2 * 86_400_000).toISOString() }
  const e = (over: Record<string, unknown>) => ({ kind: "local", date: "2026-11-01T00:00:00Z", author: "a", subject: "s", ageDays: 40, class: "review", status: "unmerged", history: "current", ahead: 1, behind: 0, ...over })
  const plan = {
    mode: "plan",
    plan: {
      repoRoot: "/repo",
      repoName: "ts",
      base: "origin/main",
      baseSha: sha("c"),
      scopes: ["local", "remote"],
      minLineCoverage: 95,
      entries: [
        e({ name: "wt/agreed", ref: "refs/heads/wt/agreed", sha: sha("1"), lineCoverage: { pct: 40, added: 10 }, verdict: agreed }),
        e({ kind: "remote", remote: "origin", name: "wt/keep", ref: "refs/remotes/origin/wt/keep", sha: sha("2"), verdict: { ...salvage, prTitle: "Keep it" } }),
      ],
    },
    summary: { byClass: { local: { reclaim: 0, review: 1, hold: 0 }, remote: { reclaim: 0, review: 1, hold: 0 } }, byStatus: {} },
  }

  async function run(branchGc: (n: number) => unknown, input: Record<string, unknown>) {
    const home = await mkdtemp(join(tmpdir(), "maintain-approve-fail-"))
    vi.stubEnv("AGENTPROTO_HOME", home)
    let n = 0
    const gates: unknown[] = []
    try {
      const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
        if (name === "worktree_gc") return fakeWorktreeGc(inputs)
        if (name === "branch_gc") return branchGc(++n)
        if (name === "sandbox_checkpoint_gc") return fakeCheckpointGc(inputs)
        if (name === "branch_gc_verdict_get") return mcpResult({ sha: inputs.sha, found: false, missing: true })
        if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
        if (name === "model_roles") return modelRolesResult(inputs)
        throw new Error(`unexpected tool '${name}'`)
      })
      const handle = await loadWorkflowHandle(WORKFLOW_PATH)
      const compiled = compileWorkflow(handle, {
        ...createDaemonToolRegistry(handle, dispatchTool),
        agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
      })
      const { output } = await runWorkflow({
        workflow: compiled,
        agents: fakeAgentHost(vi.fn(async () => "sess_x")),
        input: { repoRoot: "/repo", probeReviewer: false, nowMs: NOW, openDraftPrs: true, ...input },
        runGateCommand: async spec => {
          if (spec.command === "sh" && spec.args[0] === "-c") gates.push(spec)
          return { exitCode: 0, stdout: '{"url":"https://github.com/o/r/pull/1"}', stderr: "" }
        },
      })
      const files = await readdir(join(home, "branch-gc", "ts")).catch(() => [] as string[])
      return { output: output as { report: string; approvalScript: { tips: number; written: boolean } }, gates, files }
    } finally {
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  }

  it("a failed branch plan: no decision queue, no script written, no draft PR, and the report still ends", async () => {
    const r = await run(() => mcpError("branch_gc failed: branch gc: no base"), { applyMerged: true, applyReviewed: true })
    expect(r.output.approvalScript).toMatchObject({ tips: 0, written: false })
    expect(r.files).toEqual([])
    expect(r.gates).toEqual([])
    expect(r.output.report).toContain("## Partial failures")
    expect(r.output.report).not.toContain("## Human decision queue")
    expect(r.output.report).not.toContain("## Salvage follow-up")
  })

  it("a failed apply with applyReviewed: no refusal is invented from the plan, so no script", async () => {
    const r = await run(k => (k === 3 ? mcpError("branch_gc failed: apply refused") : mcpResult(plan)), { applyMerged: true, applyReviewed: true })
    expect(r.output.approvalScript).toMatchObject({ tips: 0, written: false })
    expect(r.files).toEqual([])
    expect(r.output.report).not.toContain("## Human decision queue")
    // Salvage still runs off the verify plan: the pushed candidate is opened as a draft.
    expect(r.gates).toHaveLength(1)
  })

  it("a failed verify in a dry run: the queue falls back to the pre-review plan, the salvage pass has nothing to read", async () => {
    const r = await run(k => (k === 2 ? mcpError("branch_gc failed: verify timed out") : mcpResult(plan)), {})
    expect(r.output.approvalScript).toMatchObject({ tips: 1, written: true })
    expect(r.files).toEqual(["approve-2026-12-12.sh"])
    expect(r.output.report).toContain(`agentproto branch gc approve ${sha("1")} --by "$BY"`)
    expect(r.gates).toEqual([])
    expect(r.output.report.indexOf("## Partial failures")).toBeLessThan(r.output.report.indexOf("## Human decision queue"))
  })
})

describe("repo-maintenance maintain workflow: partial failures", () => {
  /** A failed MCP call, as the daemon returns it (the registry throws on `isError`). */
  const mcpError = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true })

  async function runWith(overrides: { branchGc?: (n: number) => unknown; checkpointGc?: (inputs: Record<string, unknown>) => unknown }) {
    const calls: Array<{ name: string; inputs: Record<string, unknown> }> = []
    let branchGcCallCount = 0
    const dispatchTool: DispatchTool = vi.fn(async (name, inputs) => {
      calls.push({ name, inputs })
      if (name === "worktree_gc") return fakeWorktreeGc(inputs, [{ path: "/repo/_wt/a", branch: "wt/a", result: "reclaimed" }])
      if (name === "branch_gc") {
        branchGcCallCount++
        return overrides.branchGc ? overrides.branchGc(branchGcCallCount) : mcpResult(branchGcPlanFixture(branchGcCallCount >= 2))
      }
      if (name === "sandbox_checkpoint_gc") return overrides.checkpointGc ? overrides.checkpointGc(inputs) : fakeCheckpointGc(inputs)
      if (name === "branch_gc_verdict_get") return mcpResult({ sha: inputs.sha, found: true, missing: false, record: { sha: inputs.sha } })
      if (name === "branch_gc_review_worktree") return reviewWorktreeResult(inputs)
      if (name === "model_roles") return modelRolesResult(inputs)
      if (name === "transmit_message") return mcpResult({ sent: true, bound: false, message_id: "msg-1" })
      throw new Error(`unexpected tool '${name}'`)
    })
    const { host, spawns } = recordingAgentHost()
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const { output } = await runWorkflow({
      workflow: compiled,
      agents: host,
      input: { repoRoot: "/repo", probeReviewer: false, applyMerged: true, notify: { provider: "telegram", address: "42" } },
    })
    return { calls, spawns, output: output as { report: string; failures: Array<Record<string, unknown>>; worktreeGcApply: unknown; branchGcApply: unknown } }
  }

  it("a failed checkpoint plan (ls-remote refused) skips only the checkpoint apply: worktrees, branches and the report still run", async () => {
    const { calls, output } = await runWith({
      checkpointGc: () => mcpError("sandbox_checkpoint_gc failed: ls-remote origin failed: fatal: could not read from remote repository"),
    })
    // Every other part ran, the apply ones included.
    expect(calls.filter(c => c.name === "worktree_gc")).toHaveLength(2)
    expect(calls.filter(c => c.name === "worktree_gc")[1]!.inputs).toMatchObject({ apply: true })
    expect(calls.filter(c => c.name === "branch_gc")).toHaveLength(3)
    expect(calls.filter(c => c.name === "branch_gc")[2]!.inputs).toMatchObject({ apply: true })
    // The checkpoint apply is skipped: one call (the failed plan), not two.
    expect(calls.filter(c => c.name === "sandbox_checkpoint_gc")).toHaveLength(1)
    expect(output.worktreeGcApply).toMatchObject({ mode: "apply" })
    // The report says what failed and why, and the run output lists it.
    expect(output.report).toContain("## Partial failures")
    expect(output.report).toContain("**sandbox checkpoint plan** (`sandbox_checkpoint_gc`) failed: sandbox_checkpoint_gc failed: ls-remote origin failed")
    expect(output.report).toContain("sandbox checkpoint apply skipped: the sandbox checkpoint plan failed")
    expect(output.failures.map(f => `${f.step}:${f.status}`)).toEqual(["checkpointGcPlan:failed", "checkpointGcApply:skipped"])
    // ...and the operator is told.
    expect(calls.some(c => c.name === "transmit_message")).toBe(true)
  })

  it("a failed branch plan (no resolvable base) skips review, verify and branch apply; worktree gc and checkpoints still run", async () => {
    const { calls, spawns, output } = await runWith({
      branchGc: () => mcpError("branch_gc failed: branch gc: no base: origin/HEAD is not set and neither origin/main nor origin/master exists"),
    })
    expect(calls.filter(c => c.name === "branch_gc")).toHaveLength(1)
    expect(spawns.filter(s => s.stepId === "reviewOne")).toHaveLength(0)
    expect(calls.filter(c => c.name === "worktree_gc")[1]!.inputs).toMatchObject({ apply: true })
    expect(calls.filter(c => c.name === "sandbox_checkpoint_gc").map(c => c.inputs.apply)).toEqual([false, true])
    // The review worktree sweeps still have a repo to work in.
    const sweeps = calls.filter(c => c.name === "branch_gc_review_worktree")
    expect(sweeps.length).toBeGreaterThan(0)
    for (const s of sweeps) expect(s.inputs).toMatchObject({ repoRoot: "/repo", action: "remove" })
    expect(output.report).toContain("- skipped: `branch_gc` failed (branch_gc failed: branch gc: no base: origin/HEAD is not set")
    expect(output.failures.map(f => `${f.step}:${f.status}`)).toEqual([
      "branchGcPlan:failed",
      "branchGcVerify:skipped",
      "branchGcApply:skipped",
    ])
  })

  it("reports the stale-remote-refs hold the branch plan carries", async () => {
    const { output } = await runWith({
      branchGc: n => {
        const p = branchGcPlanFixture(n >= 2) as { plan: Record<string, unknown> }
        p.plan.remoteFreshness = { fresh: false, fetched: false, fetchHeadAgeHours: 240, maxFetchAgeHours: 24, reason: "git fetch --prune origin failed: fatal: unable to access" }
        return mcpResult(p)
      },
    })
    expect(output.report).toContain("every remote ref held (`stale-remote-refs`): git fetch --prune origin failed")
    expect(output.failures).toEqual([])
  })

  it("opts into resumeOnRestart: an interrupted run is retried at boot", async () => {
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, vi.fn(async () => mcpResult({}))),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    expect(compiled.resumeOnRestart).toBe(true)
  })
})
