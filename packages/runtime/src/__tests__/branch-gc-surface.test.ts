/**
 * Surface wiring for the branch-`gc` transport surface — `POST /branches/gc`,
 * `POST /branches/gc/verdict`, and the `branch_gc` / `branch_gc_verdict` MCP
 * tools. All are thin shells over injected ports (the sibling of
 * `worktree-gc-surface.test.ts`): this file checks that params reach the
 * runner, that a bare call is a DRY RUN, that apply demands explicit scopes,
 * that string scalars coerce, and that the "not enabled" fallbacks fire —
 * never the engine itself, which lives in `@agentproto/worktree`.
 */

import { describe, it, expect } from "vitest"
import { createServer } from "node:http"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { AddressInfo } from "node:net"
import { createMcpServer } from "@agentproto/mcp-server"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { startHttpServer, type RuntimeHttpServerHandle } from "../http/http-server.js"
import { registerSessionTools } from "../session-tools.js"
import { branchGcJobs } from "../session-tools/helpers.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type {
  BranchGcResult,
  BranchGcRunInput,
  BranchGcRunner,
  BranchGcVerdictInput,
  BranchGcVerdictRecorder,
  BranchGcVerdictReader,
  BranchGcPlanView,
  BranchGcOperatorApprovalInput,
  BranchGcOperatorApprover,
  BranchGcRestorer,
  BranchGcRestoreInput,
} from "../git/branch-gc.js"
import { mintSessionToken, revokeSessionTokens, SESSION_TOKEN_HEADER } from "../sessions/credentials.js"
import { compactBranchGcEntry, summarizeBranchGcApply, withBranchGcApplySummary, type BranchGcPlanEntryView } from "../git/branch-gc.js"
import type { OrchestratorScope } from "../orchestration/orchestrator-gateway.js"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

function noopConversations(): ConversationStore {
  return {
    async open() {},
    async appendTurn() {},
    async read() {
      return { meta: {} as never, turns: [] }
    },
    async list() {
      return []
    },
    pathFor: (id: string) => id,
  }
}

function noopHeartbeat(): HeartbeatRunner {
  return { start() {}, stop() {}, async fireNow() {} }
}

async function mcpServerFactory() {
  return (await createMcpServer({ specs: [], name: "main", version: "0" })).server
}

const PLAN: BranchGcPlanView = {
  repoRoot: "/repo",
  repoName: "repo",
  base: "origin/main",
  baseSha: "a".repeat(40),
  baseTree: "b".repeat(40),
  remote: "origin",
  anchor: null,
  prCheck: { available: true },
  scopes: ["local", "remote", "orphan"],
  minAgeDays: 3,
  includeReviewed: false,
  generatedAt: "2026-09-26T00:00:00.000Z",
  otherRemoteRefs: 0,
  fetched: null,
  entries: [
    {
      kind: "local",
      name: "feat/done",
      ref: "refs/heads/feat/done",
      sha: "c".repeat(40),
      date: "2026-09-01T00:00:00Z",
      author: "T",
      subject: "done",
      status: "squash-merged",
      history: "current",
      ahead: 1,
      behind: 4,
      ageDays: 25,
      class: "reclaim",
      reclaimReason: "squash-merged",
    },
  ],
}
const SUMMARY = {
  byClass: { local: { reclaim: 1, review: 0, hold: 0 }, remote: { reclaim: 0, review: 0, hold: 0 }, orphan: { reclaim: 0, review: 0, hold: 0 } },
  byStatus: { local: { "squash-merged": 1 }, remote: {}, orphan: {} },
}
const PLAN_RESULT: BranchGcResult = { mode: "plan", plan: PLAN, summary: SUMMARY }
const APPLY_RESULT: BranchGcResult = {
  mode: "apply",
  plan: PLAN,
  summary: SUMMARY,
  outcomes: [{ kind: "local", name: "feat/done", sha: "c".repeat(40), result: "deleted", reclaimReason: "squash-merged" }],
  restoreLog: "/state/branch-gc/repo/restore-x.json",
}

function recordingRunner(): { runner: BranchGcRunner; seen: () => BranchGcRunInput | undefined } {
  let last: BranchGcRunInput | undefined
  return {
    runner: async input => {
      last = input
      return input.apply ? APPLY_RESULT : PLAN_RESULT
    },
    seen: () => last,
  }
}

function recordingRecorder(): { recorder: BranchGcVerdictRecorder; seen: () => BranchGcVerdictInput | undefined } {
  let last: BranchGcVerdictInput | undefined
  return {
    recorder: async input => {
      last = input
      const v = input.verdict as { name: string; sha: string; reviewer: string; triage: never }
      return { repo: "repo", recordedAt: "t", name: v.name, sha: v.sha, reviewer: v.reviewer, triage: v.triage }
    },
    seen: () => last,
  }
}

const VERDICT = {
  name: "feat/x",
  sha: "d".repeat(40),
  reviewer: "test",
  triage: { verdict: "obsolete", confidence: 0.9, reason: "dead" },
  gate: { agree: true, verdict: "obsolete", reason: "nothing unique", evidence: ["abc: in base"] },
}

describe("POST /branches/gc + /branches/gc/verdict — HTTP routes", () => {
  async function start(opts: { runBranchGc?: BranchGcRunner; recordBranchGcVerdict?: BranchGcVerdictRecorder } = {}) {
    return startHttpServer({
      port: await freePort(),
      auth: { mode: "none" },
      mcpServerFactory,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      ...opts,
    })
  }
  function post(http: RuntimeHttpServerHandle, path: string, body: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${http.url.split(":").pop()}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  }

  it("501 when nothing is wired", async () => {
    const http = await start()
    try {
      expect((await post(http, "/branches/gc", { repoRoot: "/repo" })).status).toBe(501)
      expect((await post(http, "/branches/gc/verdict", { repoRoot: "/repo", ...VERDICT })).status).toBe(501)
    } finally {
      await http.stop()
    }
  })

  it("dry-run by default, forwarding every option", async () => {
    const { runner, seen } = recordingRunner()
    const http = await start({ runBranchGc: runner })
    try {
      const res = await post(http, "/branches/gc", {
        repoRoot: "/repo",
        base: "origin/dev",
        scopes: ["local", "bogus", "orphan"],
        minAgeDays: "5",
        includeReviewed: "true",
        anchor: "abc",
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual(PLAN_RESULT)
      expect(seen()).toEqual({
        repoRoot: "/repo",
        apply: false,
        includeReviewed: true,
        base: "origin/dev",
        scopes: ["local", "orphan"],
        minAgeDays: 5,
        anchor: "abc",
      })
    } finally {
      await http.stop()
    }
  })

  it("apply without scopes is a 400 and never reaches the runner; with scopes it applies", async () => {
    const { runner, seen } = recordingRunner()
    const http = await start({ runBranchGc: runner })
    try {
      const bad = await post(http, "/branches/gc", { repoRoot: "/repo", apply: true })
      expect(bad.status).toBe(400)
      expect(seen()).toBeUndefined()
      const ok = await post(http, "/branches/gc", { repoRoot: "/repo", apply: "true", scopes: ["local"] })
      expect(ok.status).toBe(200)
      expect(await ok.json()).toEqual(withBranchGcApplySummary(APPLY_RESULT))
      expect(seen()).toMatchObject({ apply: true, scopes: ["local"] })
    } finally {
      await http.stop()
    }
  })

  it("verdict: forwards the body minus repo selectors; a recorder error is a 400", async () => {
    const { recorder, seen } = recordingRecorder()
    const http = await start({ recordBranchGcVerdict: recorder })
    try {
      const res = await post(http, "/branches/gc/verdict", { repoRoot: "/repo", ...VERDICT })
      expect(res.status).toBe(200)
      expect(seen()).toEqual({ repoRoot: "/repo", verdict: VERDICT })
    } finally {
      await http.stop()
    }
    const failing = await start({
      recordBranchGcVerdict: async () => {
        throw new Error("gate.agree=true requires evidence")
      },
    })
    try {
      const res = await post(failing, "/branches/gc/verdict", { repoRoot: "/repo", ...VERDICT })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { message: string }).message).toContain("evidence")
    } finally {
      await failing.stop()
    }
  })

  it("verdict: refuses an operator block on the identity-less REST route", async () => {
    const { recorder, seen } = recordingRecorder()
    const http = await start({ recordBranchGcVerdict: recorder })
    try {
      const res = await post(http, "/branches/gc/verdict", {
        repoRoot: "/repo",
        ...VERDICT,
        operator: { by: "Jeremy" },
      })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { message: string }).message).toContain("operator MCP surface")
      expect(seen()).toBeUndefined()
    } finally {
      await http.stop()
    }
  })
})

describe("POST /branches/gc/approve — the operator approval route", () => {
  const TOKEN = "boot-token-123"
  const SHA = "d".repeat(40)

  function recordingApprover(): { approver: BranchGcOperatorApprover; seen: BranchGcOperatorApprovalInput[] } {
    const seen: BranchGcOperatorApprovalInput[] = []
    return {
      seen,
      approver: async input => {
        seen.push(input)
        if (input.target === "refuse-me") {
          return { ok: false, refusal: "not-agreed", target: input.target, message: "no agreeing gate" }
        }
        return {
          ok: true,
          status: input.dryRun ? "would-record" : "recorded",
          target: input.target,
          name: "feat/x",
          sha: SHA,
          refs: ["refs/heads/feat/x"],
          verdict: {
            name: "feat/x",
            sha: SHA,
            reviewer: "test",
            triage: { verdict: "obsolete", confidence: 0.9, reason: "dead" },
            operator: { by: input.by },
          },
        }
      },
    }
  }

  async function start(opts: { approveBranchGcVerdict?: BranchGcOperatorApprover; token?: string } = {}) {
    return startHttpServer({
      port: await freePort(),
      auth: { mode: "none" },
      token: TOKEN,
      mcpServerFactory,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      ...opts,
    })
  }
  function post(http: RuntimeHttpServerHandle, body: unknown, headers: Record<string, string> = {}, query = ""): Promise<Response> {
    return fetch(`http://127.0.0.1:${http.url.split(":").pop()}/branches/gc/approve${query}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    })
  }
  const BODY = { repoRoot: "/repo", target: SHA, by: "Jeremy", note: "superseded" }
  const AUTH = { authorization: `Bearer ${TOKEN}` }

  it("501 when no approver is wired", async () => {
    const http = await start()
    try {
      expect((await post(http, BODY, AUTH)).status).toBe(501)
    } finally {
      await http.stop()
    }
  })

  it("forwards target, by, note and dryRun with the per-boot bearer; a refusal is a 409 carrying its reason", async () => {
    const { approver, seen } = recordingApprover()
    const http = await start({ approveBranchGcVerdict: approver })
    try {
      const ok = await post(http, { ...BODY, dryRun: true }, AUTH)
      expect(ok.status).toBe(200)
      expect(await ok.json()).toMatchObject({ ok: true, status: "would-record", sha: SHA })
      expect(seen).toEqual([{ repoRoot: "/repo", target: SHA, by: "Jeremy", note: "superseded", dryRun: true }])
      const refused = await post(http, { ...BODY, target: "refuse-me" }, AUTH)
      expect(refused.status).toBe(409)
      expect(await refused.json()).toMatchObject({ ok: false, refusal: "not-agreed" })
      expect((await post(http, { repoRoot: "/repo", target: SHA }, AUTH)).status).toBe(400)
    } finally {
      await http.stop()
    }
  })

  it("demands the bearer in the header: no loopback bypass, no allowlisted Origin, no ?token=", async () => {
    const { approver, seen } = recordingApprover()
    const http = await start({ approveBranchGcVerdict: approver })
    try {
      // This request IS loopback, which every other loopback-trusting route waves through.
      expect((await post(http, BODY)).status).toBe(401)
      expect((await post(http, BODY, { authorization: "Bearer wrong" })).status).toBe(401)
      expect((await post(http, BODY, { origin: "http://localhost:3000" })).status).toBe(401)
      expect((await post(http, BODY, {}, `?token=${TOKEN}`)).status).toBe(401)
      expect(seen).toEqual([])
    } finally {
      await http.stop()
    }
  })

  it("refuses an approval that carries any session identity, even with the bearer", async () => {
    const { approver, seen } = recordingApprover()
    const http = await start({ approveBranchGcVerdict: approver })
    const sessionToken = mintSessionToken("sess_reviewer")
    try {
      for (const [headers, query] of [
        [{ ...AUTH, "x-agentproto-caller-session-id": "sess_reviewer" }, ""],
        [{ ...AUTH, [SESSION_TOKEN_HEADER]: sessionToken }, ""],
        [AUTH, "?callerSessionId=sess_reviewer"],
      ] as const) {
        const res = await post(http, BODY, headers, query)
        expect(res.status).toBe(403)
        expect(((await res.json()) as { error: string }).error).toBe("operator_requires_operator_surface")
      }
      expect(seen).toEqual([])
    } finally {
      revokeSessionTokens("sess_reviewer")
      await http.stop()
    }
  })
})

describe("branch_gc + branch_gc_verdict — MCP tools", () => {
  async function harness(
    opts: {
      runBranchGc?: BranchGcRunner
      recordBranchGcVerdict?: BranchGcVerdictRecorder
      readBranchGcVerdict?: BranchGcVerdictReader
      restoreBranchGc?: BranchGcRestorer
      branchGcJobsDir?: string
      callerSessionId?: string
      callerScope?: OrchestratorScope
    } = {},
  ) {
    const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
    const { callerSessionId, callerScope, ...deps } = opts
    registerSessionTools(server, {
      workspace: process.cwd(),
      registry: createSessionsRegistry({ persist: false }),
      ...deps,
      ...(callerSessionId ? { callerSessionId } : {}),
      ...(callerScope ? { callerScope } : {}),
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "test", version: "0.0.1" })
    await client.connect(clientTransport)
    return client
  }
  // A run saves its result file after the tool has replied: let those writes land before removing the directory.
  const removeJobsDir = async (dir: string): Promise<void> => {
    await branchGcJobs.idle()
    await rm(dir, { recursive: true, force: true })
  }
  const text = (r: unknown): string => (r as { content: Array<{ text: string }> }).content[0]!.text
  const isError = (r: unknown): boolean => (r as { isError?: boolean }).isError === true

  it("reports 'not enabled' when unwired", async () => {
    const client = await harness()
    try {
      const r1 = await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo" } })
      expect(isError(r1)).toBe(true)
      expect(text(r1)).toContain("branch_gc is not enabled")
      const r2 = await client.callTool({ name: "branch_gc_verdict", arguments: { repoRoot: "/repo", ...VERDICT } })
      expect(isError(r2)).toBe(true)
      expect(text(r2)).toContain("branch_gc_verdict is not enabled")
    } finally {
      await client.close()
    }
  })

  it("dry-run by default; string scalars coerce", async () => {
    const { runner, seen } = recordingRunner()
    const client = await harness({ runBranchGc: runner })
    try {
      const r = await client.callTool({
        name: "branch_gc",
        arguments: { repoRoot: "/repo", minAgeDays: "7", includeReviewed: "false", scopes: ["remote"], full: true },
      })
      expect(JSON.parse(text(r))).toEqual(PLAN_RESULT)
      expect(seen()).toEqual({ repoRoot: "/repo", apply: false, includeReviewed: false, scopes: ["remote"], minAgeDays: 7 })
    } finally {
      await client.close()
    }
  })

  it("replies compact by default (small, paged entries); full: true returns the whole result", async () => {
    // A dogfood-sized plan: every entry carries the heavy reviewer fields.
    const heavy = (i: number): BranchGcPlanView["entries"][number] => ({
      kind: i % 2 === 0 ? "local" : "remote",
      name: `feat/branch-${Math.floor(i / 2)}`,
      ref: i % 2 === 0 ? `refs/heads/feat/branch-${Math.floor(i / 2)}` : `refs/remotes/origin/feat/branch-${Math.floor(i / 2)}`,
      sha: i.toString(16).padStart(40, "0"),
      date: "2026-09-01T00:00:00Z",
      author: "T",
      subject: "work in progress ".repeat(4),
      status: "unmerged",
      history: "current",
      ahead: 3,
      behind: 40,
      compareBase: "a".repeat(40),
      mergeBase: "e".repeat(40),
      mergedTree: "f".repeat(40),
      coverage: { residual: 12, covered: 30, ignored: 1, evolved: 2, unique: 9, deletes: 0 },
      residualFiles: Array.from({ length: 12 }, (_, f) => `packages/some/deep/path/file-${f}.ts`),
      residualFileCount: 12,
      lineCoverage: {
        added: 400,
        inBase: 300,
        pct: 75,
        missing: Array.from({ length: 12 }, (_, l) => ({ file: `packages/some/deep/path/file-${l}.ts`, line: "const x = computeSomething(a, b, c)" })),
      },
      cherry: { total: 3, unmatched: 2 },
      ageDays: 60,
      class: "review",
      ...(i === 0 ? { verdictGuard: "line coverage 75% of 400 added lines (< 95%)" } : {}),
    })
    const entries = Array.from({ length: 600 }, (_, i) => heavy(i))
    const big: BranchGcResult = { mode: "plan", plan: { ...PLAN, entries }, summary: SUMMARY }
    const jobsDir = await mkdtemp(join(tmpdir(), "bgc-compact-"))
    const client = await harness({ runBranchGc: async () => big, branchGcJobsDir: jobsDir })
    try {
      const compact = text(await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo" } }))
      expect(compact.length).toBeLessThan(40_000)
      const parsed = JSON.parse(compact)
      expect(parsed.summary).toEqual(SUMMARY)
      expect(parsed.plan.repoRoot).toBe("/repo")
      expect(parsed.page).toMatchObject({ section: "entries", total: 600, returned: 100 })
      expect(typeof parsed.page.nextCursor).toBe("string")
      expect(parsed.plan.entries[0]).toEqual({
        name: "feat/branch-0",
        kind: "local",
        sha: "0".repeat(40),
        class: "review",
        status: "unmerged",
        lineCoverage: { pct: 75 },
        verdictGuard: "line coverage 75% of 400 added lines (< 95%)",
      })

      // The cursor pages the SAME run instead of re-running the gc.
      const page2 = JSON.parse(
        text(await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", cursor: parsed.page.nextCursor } })),
      )
      expect(page2.plan.entries[0].name).toBe("feat/branch-50")
      expect(page2.page).toMatchObject({ total: 600, returned: 100 })

      // `fields` keeps only the named keys, taken from the full entry.
      const picked = JSON.parse(
        text(await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", fields: ["name", "residualFileCount"], limit: 2 } })),
      )
      expect(picked.plan.entries).toEqual([
        { name: "feat/branch-0", residualFileCount: 12 },
        { name: "feat/branch-0", residualFileCount: 12 },
      ])

      const full = JSON.parse(text(await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", full: true } })))
      expect(full).toEqual(big)
    } finally {
      await client.close()
      await removeJobsDir(jobsDir)
    }
  })

  it("a cursor keeps the classes filter and limit it was created with", async () => {
    const entries: BranchGcPlanView["entries"] = Array.from({ length: 300 }, (_, i) => ({
      ...PLAN.entries[0]!,
      name: `feat/branch-${i}`,
      kind: i % 2 === 0 ? "local" : "remote",
      class: i % 3 === 0 ? "reclaim" : "review",
      status: i % 3 === 0 ? "merged" : "unmerged",
    }))
    const result: BranchGcResult = { mode: "plan", plan: { ...PLAN, entries }, summary: SUMMARY }
    const client = await harness({ runBranchGc: async () => result })
    try {
      const first = JSON.parse(
        text(await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", classes: ["review"], limit: 40 } })),
      )
      expect(first.page).toMatchObject({ section: "entries", total: 200, returned: 40 })
      expect(first.plan.entries.every((e: { class: string }) => e.class === "review")).toBe(true)

      // The cursor wins over the follow-up's classes/limit: page 2 is the next
      // 40 REVIEW rows, not the first 5 reclaim rows (and no rows are skipped
      // or repeated relative to the filtered view).
      const second = JSON.parse(
        text(
          await client.callTool({
            name: "branch_gc",
            arguments: { repoRoot: "/repo", classes: ["reclaim"], limit: 5, cursor: first.page.nextCursor },
          }),
        ),
      )
      expect(second.page).toMatchObject({ section: "entries", total: 200, returned: 40 })
      expect(second.plan.entries.every((e: { class: string }) => e.class === "review")).toBe(true)
      const names = [...first.plan.entries, ...second.plan.entries].map((e: { name: string }) => e.name)
      expect(names).toHaveLength(80)
      expect(new Set(names).size).toBe(80)

      // `fields` is a projection, not part of the page identity: still honored.
      const picked = JSON.parse(
        text(
          await client.callTool({
            name: "branch_gc",
            arguments: { repoRoot: "/repo", fields: ["name"], cursor: second.page.nextCursor },
          }),
        ),
      )
      expect(picked.page).toMatchObject({ total: 200, returned: 40 })
      expect(picked.plan.entries).toHaveLength(40)
      expect(picked.plan.entries.every((e: Record<string, unknown>) => Object.keys(e).join() === "name")).toBe(true)

      // A cursor made with `full: true` keeps whole rows on every page.
      const wholeFirst = JSON.parse(
        text(await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", full: true, limit: 50 } })),
      )
      expect(wholeFirst.plan.entries[0]).toHaveProperty("ref")
      const wholeNext = JSON.parse(
        text(await client.callTool({ name: "branch_gc", arguments: { cursor: wholeFirst.page.nextCursor } })),
      )
      expect(wholeNext.page).toMatchObject({ total: 300, returned: 50 })
      expect(wholeNext.plan.entries[0]).toEqual(entries[50])
    } finally {
      await client.close()
    }
  })

  it("an apply pages its outcomes by default; section: entries pages the plan instead", async () => {
    const outcomes = Array.from({ length: 250 }, (_, i) => ({
      kind: "local" as const,
      name: `feat/branch-${i}`,
      sha: i.toString(16).padStart(40, "0"),
      result: "deleted" as const,
    }))
    const apply: BranchGcResult = { mode: "apply", plan: PLAN, summary: SUMMARY, outcomes, restoreLog: "/state/restore.json" }
    const client = await harness({ runBranchGc: async () => apply })
    try {
      const first = JSON.parse(
        text(await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", apply: "true", scopes: ["local"] } })),
      )
      expect(first.page).toMatchObject({ section: "outcomes", total: 250, returned: 100 })
      expect(first.outcomes).toHaveLength(100)
      expect(first.restoreLog).toBe("/state/restore.json")
      expect(first.plan.entries).toBeUndefined()

      const second = JSON.parse(
        text(await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", cursor: first.page.nextCursor } })),
      )
      expect(second.page).toMatchObject({ section: "outcomes", total: 250, returned: 100 })
      expect(second.outcomes[0].name).toBe("feat/branch-100")

      const entries = JSON.parse(
        text(
          await client.callTool({
            name: "branch_gc",
            arguments: { repoRoot: "/repo", apply: "true", scopes: ["local"], section: "entries" },
          }),
        ),
      )
      expect(entries.page).toMatchObject({ section: "entries", total: 1, returned: 1 })
      expect(entries.outcomes).toBeUndefined()
      expect(entries.plan.entries).toEqual([
        { name: "feat/done", kind: "local", sha: "c".repeat(40), class: "reclaim", status: "squash-merged", reclaimReason: "squash-merged" },
      ])
    } finally {
      await client.close()
    }
  })

  it("apply demands explicit scopes", async () => {
    const { runner, seen } = recordingRunner()
    const client = await harness({ runBranchGc: runner })
    try {
      const bad = await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", apply: true } })
      expect(isError(bad)).toBe(true)
      expect(seen()).toBeUndefined()
      const ok = await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", apply: "true", scopes: ["local", "orphan"], full: true } })
      expect(JSON.parse(text(ok))).toEqual(withBranchGcApplySummary(APPLY_RESULT))
      // The compact default pages the outcomes (not the plan entries) and
      // still carries the restore log + applySummary.
      const compact = await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", apply: "true", scopes: ["local", "orphan"] } })
      const applied = withBranchGcApplySummary(APPLY_RESULT) as Extract<BranchGcResult, { mode: "apply" }>
      const compactView = JSON.parse(text(compact))
      expect(compactView).toMatchObject({
        outcomes: applied.outcomes,
        restoreLog: applied.restoreLog,
        applySummary: applied.applySummary,
        page: { section: "outcomes", total: 1, returned: 1 },
      })
      expect(compactView.plan.entries).toBeUndefined()
      expect(JSON.parse(text(ok))).toMatchObject({
        status: "ok",
        applySummary: { status: "ok", totals: { deleted: 1, skipped: 0, failed: 0 }, restoreLog: APPLY_RESULT.mode === "apply" ? APPLY_RESULT.restoreLog : null },
      })
      expect(seen()).toMatchObject({ apply: true, scopes: ["local", "orphan"] })
    } finally {
      await client.close()
    }
  })

  it("branch_gc_verdict forwards the verdict and surfaces recorder errors", async () => {
    const { recorder, seen } = recordingRecorder()
    const client = await harness({ recordBranchGcVerdict: recorder })
    try {
      const r = await client.callTool({ name: "branch_gc_verdict", arguments: { repoRoot: "/repo", ...VERDICT } })
      expect(isError(r)).toBe(false)
      expect(JSON.parse(text(r))).toMatchObject({ recorded: true, record: { sha: VERDICT.sha } })
      expect(seen()).toEqual({ repoRoot: "/repo", verdict: VERDICT })
    } finally {
      await client.close()
    }
    const failing = await harness({
      recordBranchGcVerdict: async () => {
        throw new Error("invalid branch verdict: gate.evidence")
      },
    })
    try {
      const r = await failing.callTool({ name: "branch_gc_verdict", arguments: { repoRoot: "/repo", ...VERDICT } })
      expect(isError(r)).toBe(true)
      expect(text(r)).toContain("gate.evidence")
    } finally {
      await failing.close()
    }
  })

  it("branch_gc_verdict refuses an operator approval from a session caller", async () => {
    const { recorder, seen } = recordingRecorder()
    const client = await harness({ recordBranchGcVerdict: recorder, callerSessionId: "sess_reviewer" })
    try {
      const refused = await client.callTool({
        name: "branch_gc_verdict",
        arguments: { repoRoot: "/repo", ...VERDICT, operator: { by: "Jeremy" } },
      })
      expect(isError(refused)).toBe(true)
      expect(text(refused)).toContain("operator surface")
      expect(seen()).toBeUndefined()
      const reviewerOnly = await client.callTool({ name: "branch_gc_verdict", arguments: { repoRoot: "/repo", ...VERDICT } })
      expect(isError(reviewerOnly)).toBe(false)
    } finally {
      await client.close()
    }

    const { recorder: operatorRecorder, seen: operatorSeen } = recordingRecorder()
    const operatorClient = await harness({ recordBranchGcVerdict: operatorRecorder })
    try {
      const accepted = await operatorClient.callTool({
        name: "branch_gc_verdict",
        arguments: { repoRoot: "/repo", ...VERDICT, operator: { by: "Jeremy" } },
      })
      expect(isError(accepted)).toBe(false)
      expect(operatorSeen()).toMatchObject({ verdict: { operator: { by: "Jeremy" } } })
    } finally {
      await operatorClient.close()
    }

    // A scoped mount has an owner session even when it passes no callerSessionId.
    const { recorder: scopedRecorder, seen: scopedSeen } = recordingRecorder()
    const scopedClient = await harness({
      recordBranchGcVerdict: scopedRecorder,
      callerScope: { token: "t", tools: new Set(), ownerSessionId: "sess_owner", depth: 0, maxDepth: 2, maxChildren: 4, role: "supervisor" },
    })
    try {
      const refused = await scopedClient.callTool({
        name: "branch_gc_verdict",
        arguments: { repoRoot: "/repo", ...VERDICT, operator: { by: "Jeremy" } },
      })
      expect(isError(refused)).toBe(true)
      expect(text(refused)).toContain("operator surface")
      expect(scopedSeen()).toBeUndefined()
    } finally {
      await scopedClient.close()
    }
  })

  it("branch_gc_restore forwards the selection to the restorer, and is 'not enabled' unwired", async () => {
    const seen: BranchGcRestoreInput[] = []
    const restorer: BranchGcRestorer = async input => {
      seen.push(input)
      return { logPath: input.logPath, repoRoot: "/repo", outcomes: [], unmatched: [] }
    }
    const client = await harness({ restoreBranchGc: restorer })
    try {
      const r = await client.callTool({
        name: "branch_gc_restore",
        arguments: { repoRoot: "/repo", logPath: "/s/restore.json", shas: ["abcdef12"], localOnly: true, dryRun: true },
      })
      expect(JSON.parse(text(r))).toEqual({ logPath: "/s/restore.json", repoRoot: "/repo", outcomes: [], unmatched: [] })
      expect(seen).toEqual([{ logPath: "/s/restore.json", repoRoot: "/repo", shas: ["abcdef12"], localOnly: true, dryRun: true }])
    } finally {
      await client.close()
    }
    const unwired = await harness()
    try {
      const r = await unwired.callTool({ name: "branch_gc_restore", arguments: { logPath: "/s/restore.json" } })
      expect(isError(r)).toBe(true)
      expect(text(r)).toContain("branch_gc_restore is not enabled")
    } finally {
      await unwired.close()
    }
  })

  it("branch_gc_restore hands no secret of the host to the restorer", async () => {
    let restored = false
    const client = await harness({
      restoreBranchGc: async input => {
        restored = true
        return { logPath: input.logPath, repoRoot: "/repo", outcomes: [], unmatched: [] }
      },
    })
    try {
      const logPath = join(homedir(), ".agentproto", "config.json")
      const r = await client.callTool({ name: "branch_gc_restore", arguments: { repoRoot: "/repo", logPath } })
      expect(isError(r)).toBe(true)
      expect(text(r)).toContain("no tool reads or copies it")
      expect(restored).toBe(false)
    } finally {
      await client.close()
    }
  })

  it("branch_gc_verdict_get reports found/missing for one tip sha", async () => {
    // VERDICT's literals widen to `string`; the reader returns the typed view.
    const stored = { ...VERDICT, repo: "repo", recordedAt: "2026-01-01T00:00:00Z" } as NonNullable<
      Awaited<ReturnType<BranchGcVerdictReader>>
    >
    const seen: Array<{ repoRoot: string; sha: string }> = []
    const reader: BranchGcVerdictReader = async input => {
      seen.push(input)
      return input.sha === VERDICT.sha ? stored : null
    }
    const client = await harness({ readBranchGcVerdict: reader })
    try {
      const hit = await client.callTool({ name: "branch_gc_verdict_get", arguments: { repoRoot: "/repo", sha: VERDICT.sha } })
      expect(JSON.parse(text(hit))).toEqual({ sha: VERDICT.sha, found: true, missing: false, record: stored })
      const miss = await client.callTool({ name: "branch_gc_verdict_get", arguments: { repoRoot: "/repo", sha: "f".repeat(40) } })
      expect(JSON.parse(text(miss))).toEqual({ sha: "f".repeat(40), found: false, missing: true, record: null })
      expect(seen).toEqual([
        { repoRoot: "/repo", sha: VERDICT.sha },
        { repoRoot: "/repo", sha: "f".repeat(40) },
      ])
    } finally {
      await client.close()
    }
    const unwired = await harness()
    try {
      const r = await unwired.callTool({ name: "branch_gc_verdict_get", arguments: { repoRoot: "/repo", sha: VERDICT.sha } })
      expect(isError(r)).toBe(true)
      expect(text(r)).toContain("branch_gc_verdict_get is not enabled")
    } finally {
      await unwired.close()
    }
  })

  it("wait: false returns a jobId; branch_gc_status goes running → done with a summary and a resultPath on disk", async () => {
    let release!: (r: BranchGcResult) => void
    const gate = new Promise<BranchGcResult>(res => {
      release = res
    })
    const runner: BranchGcRunner = () => gate
    const client = await harness({ runBranchGc: runner })
    try {
      const start = await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", wait: false } })
      expect(isError(start)).toBe(false)
      const started = JSON.parse(text(start)) as { jobId: string; status: string; startedAt: string }
      expect(started.status).toBe("running")
      expect(started.jobId).toMatch(/^bgc_[0-9a-f]{8}$/)
      expect(started.startedAt).toBeTruthy()

      const running = await client.callTool({ name: "branch_gc_status", arguments: { jobId: started.jobId } })
      const runView = JSON.parse(text(running)) as { status: string; elapsedMs: number }
      expect(runView.status).toBe("running")
      expect(runView.elapsedMs).toBeGreaterThanOrEqual(0)

      release(PLAN_RESULT)
      // The job flips to `done` only after its async settle handler runs.
      let done: { status: string; resultPath: string; summary: unknown } | undefined
      for (let i = 0; i < 100; i++) {
        const r = await client.callTool({ name: "branch_gc_status", arguments: { jobId: started.jobId } })
        done = JSON.parse(text(r))
        if (done!.status === "done") break
        await new Promise(res => setTimeout(res, 10))
      }
      expect(done!.status).toBe("done")
      expect(done!.summary).toEqual(SUMMARY)
      expect(existsSync(done!.resultPath)).toBe(true)
      expect(JSON.parse(await readFile(done!.resultPath, "utf8"))).toEqual(PLAN_RESULT)
    } finally {
      await client.close()
    }
  })

  it("jobs are shared across MCP server instances (start on one, poll on another)", async () => {
    // Mirrors the daemon's real wiring: `mcpServerFactory` builds a NEW
    // McpServer per MCP connection, each calling `registerSessionTools`.
    // The job registry must be per-PROCESS, not per-instance.
    let release!: (r: BranchGcResult) => void
    const gate = new Promise<BranchGcResult>(res => {
      release = res
    })
    const runner: BranchGcRunner = () => gate
    const starter = await harness({ runBranchGc: runner })
    const poller = await harness({ runBranchGc: runner })
    try {
      const start = await starter.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", wait: false } })
      const { jobId } = JSON.parse(text(start)) as { jobId: string }
      expect(jobId).toMatch(/^bgc_[0-9a-f]{8}$/)

      const running = JSON.parse(text(await poller.callTool({ name: "branch_gc_status", arguments: { jobId } }))) as { status: string }
      expect(running.status).toBe("running")

      release(PLAN_RESULT)
      let done: { status: string; summary: unknown; resultPath: string } | undefined
      for (let i = 0; i < 100; i++) {
        done = JSON.parse(text(await poller.callTool({ name: "branch_gc_status", arguments: { jobId } })))
        if (done!.status === "done") break
        await new Promise(res => setTimeout(res, 10))
      }
      expect(done!.status).toBe("done")
      expect(done!.summary).toEqual(SUMMARY)
      expect(existsSync(done!.resultPath)).toBe(true)
    } finally {
      await starter.close()
      await poller.close()
    }
  })

  it("branch_gc_status for an apply job surfaces restoreLog and outcomeCounts", async () => {
    let release!: (r: BranchGcResult) => void
    const gate = new Promise<BranchGcResult>(res => {
      release = res
    })
    const runner: BranchGcRunner = () => gate
    const client = await harness({ runBranchGc: runner })
    try {
      const started = await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", wait: false } })
      const { jobId } = JSON.parse(text(started)) as { jobId: string }
      const APPLY_JOB_RESULT: BranchGcResult = {
        mode: "apply",
        plan: PLAN,
        summary: SUMMARY,
        outcomes: [
          { kind: "local", name: "feat/done", sha: "c".repeat(40), result: "deleted" },
          { kind: "remote", name: "origin/feat/stale", sha: "e".repeat(40), result: "held", holdReason: "open-pr" },
          { kind: "orphan", name: "refs/remotes/gone/x", sha: "f".repeat(40), result: "deleted" },
        ],
        restoreLog: "/state/branch-gc/repo/restore-fake.json",
      }
      release(APPLY_JOB_RESULT)
      let done: { status: string; restoreLog?: string | null; outcomeCounts?: Record<string, number> } | undefined
      for (let i = 0; i < 100; i++) {
        const r = await client.callTool({ name: "branch_gc_status", arguments: { jobId } })
        done = JSON.parse(text(r))
        if (done!.status === "done") break
        await new Promise(res => setTimeout(res, 10))
      }
      expect(done!.status).toBe("done")
      expect(done!.restoreLog).toBe("/state/branch-gc/repo/restore-fake.json")
      expect(done!.outcomeCounts).toEqual({ deleted: 2, held: 1 })
      expect((done as { applySummary?: unknown }).applySummary).toEqual({
        status: "ok",
        totals: { deleted: 2, skipped: 1, failed: 0 },
        byScope: {
          local: { deleted: 1, skipped: 0, failed: 0 },
          remote: { deleted: 0, skipped: 1, failed: 0 },
          orphan: { deleted: 1, skipped: 0, failed: 0 },
        },
        byResult: { deleted: 2, held: 1 },
        restoreLog: "/state/branch-gc/repo/restore-fake.json",
        bundle: null,
      })
    } finally {
      await client.close()
    }
  })

  it("background responses carry followUp instructions", async () => {
    let release!: (r: BranchGcResult) => void
    const gate = new Promise<BranchGcResult>(res => {
      release = res
    })
    const runner: BranchGcRunner = () => gate
    const client = await harness({ runBranchGc: runner })
    try {
      const start = JSON.parse(
        text(await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", wait: false } })),
      ) as { jobId: string; resultPath?: string; followUp: { tool: string; args: { jobId: string }; pollAfterMs: number; hint: string } }
      expect(start.followUp.tool).toBe("branch_gc_status")
      expect(start.followUp.args.jobId).toBe(start.jobId)
      expect(start.followUp.pollAfterMs).toBe(30000)
      expect(start.followUp.hint).toContain("branch_gc_status")
      // The result file does not exist until the job finishes, so a running
      // job must not announce a path that would 404.
      expect(start).not.toHaveProperty("resultPath")

      const running = JSON.parse(
        text(await client.callTool({ name: "branch_gc_status", arguments: { jobId: start.jobId } })),
      ) as { status: string; resultPath?: string; followUp: { pollAfterMs: number } }
      expect(running.status).toBe("running")
      expect(running).not.toHaveProperty("resultPath")
      expect(running.followUp.pollAfterMs).toBe(30000)
    } finally {
      release(PLAN_RESULT)
      await client.close()
    }
  })

  it("branch_gc_status falls back to the on-disk result file for an unknown id", async () => {
    const jobsDir = await mkdtemp(join(tmpdir(), "bgc-jobs-"))
    const FAKE_ID = "bgc_deadbeef"
    await mkdir(jobsDir, { recursive: true })
    await writeFile(join(jobsDir, `${FAKE_ID}.json`), JSON.stringify(APPLY_RESULT))
    const client = await harness({ runBranchGc: recordingRunner().runner, branchGcJobsDir: jobsDir })
    try {
      const r = await client.callTool({ name: "branch_gc_status", arguments: { jobId: FAKE_ID } })
      expect(isError(r)).toBe(false)
      const view = JSON.parse(text(r)) as { status: string; resultPath: string; restoreLog?: string; outcomeCounts?: Record<string, number> }
      expect(view.status).toBe("done")
      expect(view.resultPath).toBe(join(jobsDir, `${FAKE_ID}.json`))
      expect(view.restoreLog).toBe("/state/branch-gc/repo/restore-x.json")
      expect(view.outcomeCounts).toEqual({ deleted: 1 })
      // A result file written before applySummary existed is summarised on read.
      expect((view as { applySummary?: { status: string; totals: unknown } }).applySummary).toMatchObject({
        status: "ok",
        totals: { deleted: 1, skipped: 0, failed: 0 },
      })
      // full: true includes the parsed result
      const full = JSON.parse(text(await client.callTool({ name: "branch_gc_status", arguments: { jobId: FAKE_ID, full: true } }))) as {
        status: string
        result: { outcomes: unknown[]; restoreLog: string; plan: { entries?: unknown } }
        page: unknown
      }
      // An apply result's default slice is its outcomes; the (large) plan entries stay on disk.
      expect(full.result.outcomes).toEqual(APPLY_RESULT.mode === "apply" ? APPLY_RESULT.outcomes : [])
      expect(full.result.restoreLog).toBe("/state/branch-gc/repo/restore-x.json")
      expect(full.result.plan.entries).toBeUndefined()
      expect(full.page).toEqual({ section: "outcomes", total: 1, returned: 1 })
    } finally {
      await client.close()
      await removeJobsDir(jobsDir)
    }
  })

  it("branch_gc_status rejects a malformed id without touching the filesystem", async () => {
    const jobsDir = await mkdtemp(join(tmpdir(), "bgc-jobs-"))
    const client = await harness({ runBranchGc: recordingRunner().runner, branchGcJobsDir: jobsDir })
    try {
      const r = await client.callTool({ name: "branch_gc_status", arguments: { jobId: "../x" } })
      expect(isError(r)).toBe(true)
      expect(text(r)).toContain("not found (no running job and no result file at")
    } finally {
      await client.close()
      await removeJobsDir(jobsDir)
    }
  })

  it("waitMs with a fast runner returns the result inline; a failed job reports its error; unknown ids are not found", async () => {
    const { runner } = recordingRunner()
    const client = await harness({ runBranchGc: runner })
    try {
      const r = await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", waitMs: 5000, full: true } })
      expect(JSON.parse(text(r))).toEqual(PLAN_RESULT)
    } finally {
      await client.close()
    }

    const failing: BranchGcRunner = async () => {
      throw new Error("git exploded")
    }
    const failClient = await harness({ runBranchGc: failing })
    try {
      const started = await failClient.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", wait: false } })
      const { jobId } = JSON.parse(text(started)) as { jobId: string }
      let view: { status: string; error?: string } | undefined
      for (let i = 0; i < 100; i++) {
        view = JSON.parse(text(await failClient.callTool({ name: "branch_gc_status", arguments: { jobId } })))
        if (view!.status === "failed") break
        await new Promise(res => setTimeout(res, 10))
      }
      expect(view).toMatchObject({ status: "failed", error: "git exploded" })
    } finally {
      await failClient.close()
    }

    const unknown = await harness({ runBranchGc: runner })
    try {
      const r = await unknown.callTool({ name: "branch_gc_status", arguments: { jobId: "bgc_00000000" } })
      expect(isError(r)).toBe(true)
      expect(text(r)).toContain("not found (no running job and no result file at")
    } finally {
      await unknown.close()
    }
  })

  describe("branch_gc_status filtering + pagination", () => {
    const BIG_KINDS = ["local", "remote", "orphan"] as const
    const CLASSES = ["reclaim", "review", "hold"] as const
    const bigPlan = (n: number): BranchGcPlanView => ({
      ...PLAN,
      entries: Array.from({ length: n }, (_, i) => ({
        ...PLAN.entries[0]!,
        name: `b/${i}`,
        kind: BIG_KINDS[i % 3]!,
        class: CLASSES[i % 3]!,
      })),
    })
    const bigResult = (n: number): BranchGcResult => ({ mode: "plan", plan: bigPlan(n), summary: SUMMARY })

    async function startDone(client: Client, result: BranchGcResult, runnerRelease: (r: BranchGcResult) => void): Promise<string> {
      const started = await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", wait: false } })
      const { jobId } = JSON.parse(text(started)) as { jobId: string }
      runnerRelease(result)
      // A deadline, not an iteration count: on a loaded runner each call
      // takes far longer than the sleep, so ~1s of polling was not enough.
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const r = JSON.parse(text(await client.callTool({ name: "branch_gc_status", arguments: { jobId } }))) as { status: string }
        if (r.status === "done") return jobId
        await new Promise(res => setTimeout(res, 10))
      }
      throw new Error("job never finished")
    }

    async function withJob<T>(result: BranchGcResult, fn: (client: Client, jobId: string) => Promise<T>): Promise<T> {
      let release!: (r: BranchGcResult) => void
      const gate = new Promise<BranchGcResult>(res => {
        release = res
      })
      const client = await harness({ runBranchGc: () => gate })
      try {
        return await fn(client, await startDone(client, result, release))
      } finally {
        await client.close()
      }
    }

    type Slice = {
      result: { plan: { entries?: Array<{ name: string; class: string; kind: string }> }; outcomes?: unknown[] }
      page: { section: string; total: number; returned: number; nextCursor?: string }
    }
    const status = async (client: Client, args: Record<string, unknown>) =>
      JSON.parse(text(await client.callTool({ name: "branch_gc_status", arguments: args }))) as Slice

    it("full: true returns one default page (100) of a big plan with a nextCursor, not the whole result", async () => {
      await withJob(bigResult(250), async (client, jobId) => {
        const first = await status(client, { jobId, full: true })
        expect(first.page).toMatchObject({ section: "entries", total: 250, returned: 100 })
        expect(first.result.plan.entries).toHaveLength(100)
        expect(first.page.nextCursor).toBeTruthy()
        expect(first.result).toHaveProperty("summary")
      })
    })

    it("pages through every entry exactly once via cursor", async () => {
      await withJob(bigResult(250), async (client, jobId) => {
        const names: string[] = []
        let cursor: string | undefined
        let pages = 0
        do {
          const p = await status(client, { jobId, limit: 80, ...(cursor ? { cursor } : {}) })
          names.push(...p.result.plan.entries!.map(e => e.name))
          cursor = p.page.nextCursor
          pages++
        } while (cursor)
        expect(pages).toBe(4)
        expect(names).toHaveLength(250)
        expect(new Set(names).size).toBe(250)
      })
    })

    it("classes + scopes filter before paging; any slice param implies full", async () => {
      await withJob(bigResult(250), async (client, jobId) => {
        const reclaim = await status(client, { jobId, classes: ["reclaim"] })
        // i % 3 === 0 -> class reclaim AND kind local
        expect(reclaim.page.total).toBe(84)
        expect(reclaim.result.plan.entries!.every(e => e.class === "reclaim")).toBe(true)
        const none = await status(client, { jobId, classes: ["reclaim"], scopes: ["remote"] })
        expect(none.page).toEqual({ section: "entries", total: 0, returned: 0 })
        const remote = await status(client, { jobId, scopes: ["remote"], limit: 5 })
        expect(remote.page).toMatchObject({ total: 83, returned: 5 })
        expect(remote.page.nextCursor).toBeTruthy()
      })
    })

    it("without full or slice params the view is still just the summary", async () => {
      await withJob(bigResult(250), async (client, jobId) => {
        const view = (await status(client, { jobId })) as unknown as Record<string, unknown>
        expect(view.result).toBeUndefined()
        expect(view.page).toBeUndefined()
      })
    })

    it("branch_gc and branch_gc_status cursors are not interchangeable", async () => {
      await withJob(bigResult(250), async (client, jobId) => {
        const statusPage = await status(client, { jobId, limit: 100 })
        const statusCursor = statusPage.page.nextCursor!
        const crossToGc = await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", cursor: statusCursor } })
        expect(isError(crossToGc)).toBe(true)
        expect(text(crossToGc)).toContain("invalid `cursor`")

        const gcPage = JSON.parse(
          text(await client.callTool({ name: "branch_gc", arguments: { repoRoot: "/repo", limit: 100 } })),
        ) as { page: { nextCursor?: string } }
        const crossToStatus = await client.callTool({
          name: "branch_gc_status",
          arguments: { jobId, cursor: gcPage.page.nextCursor },
        })
        expect(isError(crossToStatus)).toBe(true)
        expect(text(crossToStatus)).toContain("invalid `cursor`")
      })
    })

    it("apply results page their outcomes and filter by result/scope; section: outcomes on a plan is an error", async () => {
      const outcomes = Array.from({ length: 30 }, (_, i) => ({
        kind: BIG_KINDS[i % 3]!,
        name: `o/${i}`,
        sha: "c".repeat(40),
        result: i % 5 === 0 ? ("failed" as const) : ("deleted" as const),
      }))
      const apply: BranchGcResult = { mode: "apply", plan: bigPlan(40), summary: SUMMARY, outcomes, restoreLog: "/r.json" }
      await withJob(apply, async (client, jobId) => {
        const failed = await status(client, { jobId, results: ["failed"] })
        expect(failed.page).toMatchObject({ section: "outcomes", total: 6, returned: 6 })
        expect(failed.result.plan.entries).toBeUndefined()
        const localDeleted = await status(client, { jobId, results: ["deleted"], scopes: ["local"], limit: 3 })
        expect(localDeleted.page.returned).toBe(3)
        const entries = await status(client, { jobId, section: "entries", classes: ["hold"] })
        expect(entries.page.section).toBe("entries")
        expect(entries.result.outcomes).toBeUndefined()
      })
      await withJob(bigResult(3), async (client, jobId) => {
        const r = await client.callTool({ name: "branch_gc_status", arguments: { jobId, section: "outcomes" } })
        expect(isError(r)).toBe(true)
        expect(text(r)).toContain("only available on an apply result")
        const bad = await client.callTool({ name: "branch_gc_status", arguments: { jobId, cursor: "garbage" } })
        expect(isError(bad)).toBe(true)
        expect(text(bad)).toContain("invalid `cursor`")
      })
    })

    it("a default-page response for a realistic big plan stays well under the MCP output cap", async () => {
      await withJob(bigResult(650), async (client, jobId) => {
        const raw = text(await client.callTool({ name: "branch_gc_status", arguments: { jobId, full: true } }))
        expect(raw.length).toBeLessThan(65_000)
      })
    })
  })
})

describe("summarizeBranchGcApply", () => {
  const out = (kind: "local" | "remote" | "orphan", result: string): never =>
    ({ kind, name: `${kind}/${result}`, sha: "c".repeat(40), result }) as never
  const apply = (outcomes: unknown[], restoreLog: string | null = null): Extract<BranchGcResult, { mode: "apply" }> => ({
    mode: "apply",
    plan: PLAN,
    summary: SUMMARY,
    outcomes: outcomes as never,
    restoreLog,
  })

  it("counts deleted / skipped / failed per scope and in total, with the restore log path", () => {
    const s = summarizeBranchGcApply(
      apply(
        [out("local", "deleted"), out("local", "deleted"), out("local", "held"), out("remote", "failed"), out("remote", "deleted"), out("orphan", "skipped-review")],
        "/r/restore.json",
      ),
    )
    expect(s.totals).toEqual({ deleted: 3, skipped: 2, failed: 1 })
    expect(s.byScope).toEqual({
      local: { deleted: 2, skipped: 1, failed: 0 },
      remote: { deleted: 1, skipped: 0, failed: 1 },
      orphan: { deleted: 0, skipped: 1, failed: 0 },
    })
    expect(s.restoreLog).toBe("/r/restore.json")
    expect(s.status).toBe("partial")
  })

  it("status: ok when only deletes/holds, partial on an abort, failed when nothing was deleted but something failed, noop when nothing happened", () => {
    expect(summarizeBranchGcApply(apply([out("local", "deleted"), out("local", "held")])).status).toBe("ok")
    expect(summarizeBranchGcApply(apply([out("local", "deleted"), out("local", "aborted-moved")])).status).toBe("partial")
    expect(summarizeBranchGcApply(apply([out("local", "failed"), out("remote", "held")])).status).toBe("failed")
    expect(summarizeBranchGcApply(apply([])).status).toBe("noop")
    expect(summarizeBranchGcApply(apply([out("local", "aborted-vanished")])).status).toBe("noop")
  })

  it("withBranchGcApplySummary hoists status, leaves plans untouched, and doesn't mutate its input", () => {
    expect(withBranchGcApplySummary(PLAN_RESULT)).toBe(PLAN_RESULT)
    const input = apply([out("local", "deleted")], "/r.json")
    const withSummary = withBranchGcApplySummary(input) as Extract<BranchGcResult, { mode: "apply" }>
    expect(withSummary.status).toBe("ok")
    expect(withSummary.applySummary?.restoreLog).toBe("/r.json")
    expect(input).not.toHaveProperty("applySummary")
  })
})

describe("compactBranchGcEntry", () => {
  it("keeps headPr (the PR for the branch name) in the compact row, and leaves it out when unset", () => {
    const row = {
      kind: "local",
      name: "wt/x",
      ref: "refs/heads/wt/x",
      sha: "a".repeat(40),
      date: "2026-01-01T00:00:00Z",
      author: "a",
      subject: "s",
      status: "unmerged",
      history: "current",
      ahead: 1,
      behind: 0,
      ageDays: 10,
      class: "review",
    } as BranchGcPlanEntryView
    expect(compactBranchGcEntry({ ...row, headPr: { state: "closed-unmerged", number: 2189 } }).headPr).toEqual({
      state: "closed-unmerged",
      number: 2189,
    })
    expect("headPr" in compactBranchGcEntry(row)).toBe(false)
  })
})
