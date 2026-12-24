/**
 * `agentproto branch <subcommand>`
 *
 * Subcommands:
 *   gc            [--repo <dir>] [--base <ref>] [--scopes local,remote,orphan]
 *                 [--min-age-days N] [--include-reviewed] [--min-line-coverage PCT]
 *                 [--require-operator-below-guard] [--anchor <sha>] [--apply] [--json]
 *   gc approve    <sha|branch>... --by <name> [--note <text>] [--repo <dir>] [--dry-run] [--json]
 *   gc restore    <restore-log> [--repo <dir>] [--sha <sha>...] [--local-only] [--keep-approval] [--dry-run] [--json]
 *   review-queue  [--repo <dir>] [--base <ref>] [--min-age-days N] [--all]
 *
 * Thin shell over `@agentproto/worktree`'s `planBranchGc` / `applyBranchGc` —
 * the sibling of `agentproto worktree gc`. All classification and safety
 * logic lives in the engine; this resolves the repo, wires the same forge
 * `worktree gc` uses (for open-PR protection) plus the verdict store, and
 * renders the result. Also home of the daemon's injected ports behind
 * `branch_gc` / `branch_gc_verdict` / `POST /branches/gc/approve`.
 *
 * `gc approve` is the one subcommand that goes through the daemon: an
 * operator approval overrides the line-coverage guard, so it is recorded over
 * the operator boundary (`POST /branches/gc/approve`, per-boot bearer, no
 * session identity), never by writing the verdict store directly.
 */
import { parseArgs } from "node:util"
import { resolve } from "node:path"
import {
  BRANCH_GC_SCOPES,
  createForgeClient,
  repoLabel,
  planBranchGc,
  applyBranchGc,
  summarizeBranchGcPlan,
  branchReviewQueue,
  recordBranchVerdict,
  approveBranchVerdict,
  restoreBranchGc,
  readBranchGcRestoreLog,
  FileBranchVerdictStore,
  type BranchRefKind,
  type BranchGcPlan,
  type BranchGcPlanEntry,
  type BranchGcApplyOutcome,
  type BranchGcSummary,
  type BranchVerdictStore,
  type BranchGcRestoreResult,
} from "@agentproto/worktree"
import type {
  BranchGcOperatorApprovalResult,
  BranchGcOperatorApprover,
  BranchGcRestorer,
  BranchGcRunner,
  BranchGcVerdictReader,
  BranchGcVerdictRecorder,
} from "@agentproto/runtime"
import { repoRootOf } from "./worktree.js"
import { daemonFetch, discoverDaemon, printNoDaemonError, type DaemonDiscoveryReport, DAEMON_ENTRY_PATH } from "./_daemon-helpers.js"

const USAGE = `agentproto branch — classify and clean up a repo's branches

Usage:
  agentproto branch gc           [--repo <dir>] [--base <ref>] [--scopes local,remote,orphan]
                                 [--min-age-days N] [--include-reviewed] [--min-line-coverage PCT]
                                 [--require-operator-below-guard] [--anchor <sha>]
                                 [--no-fetch] [--max-fetch-age-hours N] [--apply] [--json]
  agentproto branch gc approve   <sha|branch>... --by <name> [--note <text>] [--repo <dir>]
                                 [--dry-run] [--json]
  agentproto branch gc restore   <restore-log> [--repo <dir>] [--sha <sha>...] [--local-only]
                                 [--keep-approval] [--dry-run] [--json]
  agentproto branch review-queue [--repo <dir>] [--base <ref>] [--min-age-days N] [--all]
  agentproto branch --help

  gc            Classify every local branch, base-remote branch (refs/remotes/<remote>)
                and orphan tracking ref (refs/remotes/<ns>/* of a removed remote) against
                --base (default: the remote's default branch, origin/HEAD, else
                origin/main or origin/master when they exist; none ⇒ refused with the reason):
                  reclaim  work provably in base: pr-merged (tip == the head commit
                           of a merged PR, an ancestor of it, or every tip commit
                           patch-equivalent to a merged PR commit), merged (ancestor), squash-merged
                           (merge-tree == base tree), patch-merged (git cherry, only on
                           conflicts), content-merged (every changed file's blob is in
                           base at some path, or gitignored), forge-mirror (an
                           orphan ref whose tip is a refs/pull/<N>/head of the base
                           remote: the forge keeps it, restore re-fetches it)
                  review   unmerged, older than --min-age-days (default 3), unprotected
                  hold     base/protected names, branches checked out in a worktree and
                           their remote twin, open PR heads, everything local/remote when
                           the open-PR check is unavailable, young unmerged refs,
                           every remote ref when the base remote's fetch failed, or was
                           skipped (--no-fetch) and FETCH_HEAD shows no fetch of that
                           remote within --max-fetch-age-hours (default 24):
                           stale-remote-refs
                DRY RUN by default. --apply deletes reclaim entries of the kinds named by
                --scopes (required with --apply), re-classifying each one right before it
                is deleted, and writes a restore log (sha + re-create command per ref)
                under ~/.agentproto/branch-gc/. review and hold are never touched.
                --include-reviewed also reclaims review refs whose stored verdict
                (branch_gc_verdict) agreed for the same tip sha — refused when less
                than --min-line-coverage (default 95) percent of the tip's added lines
                are already in base. Below that guard the verified-pr pass still
                reclaims a superseded verdict when the forge confirms a PR it cites
                (landedIn, else #N in the gate's reason/evidence) merged into base,
                and every file with uncovered added lines was touched by that PR, is
                a .changeset/*.md, or is a path base deleted or moved after that PR
                merged. No forge,
                or any unexplained file, keeps the refusal (with the reason).
                Then the dep-bump pass reclaims an obsolete or superseded verdict
                when every added line is pnpm-lock.yaml, a .changeset/*.md, or a
                package.json dependency spec (or version) base already declares
                at an equal or higher lower bound; any other line keeps the
                refusal, naming it.
                Then the history-covered pass reclaims an obsolete or superseded
                verdict when every changed file is proven by the dep-bump rules,
                or every added line not on base's tip was added to that same path
                (or the path base moved it to) by a commit in base's history and
                no line base still has is deleted; otherwise it names the line.
                --require-operator-below-guard turns all three passes off.
  gc approve    Record a human operator approval that lets --include-reviewed reclaim a
                tip the line-coverage guard refused. Copies the stored verdict for each
                <sha> (or the current tip of <branch>) and adds { by, note }. Refused when
                no verdict is stored, its gate did not agree, no ref named in it still
                points at that sha, or --by is the reviewer. Goes through the running
                daemon with the bearer from runtime.json; refused from an agent session.
                --dry-run prints the verdict that would be recorded. Deletes nothing:
                the next gc --include-reviewed --apply does.
  gc restore    Re-create the refs an apply deleted, from its restore log
                (~/.agentproto/branch-gc/<repo>/restore-*.json), into --repo (default: the
                repo of cwd), which must be the log's own repo. Commands are rebuilt from the
                log's validated fields, never run from it: local refs with git branch,
                remote refs pushed back to their remote (--local-only: re-created as a
                local branch instead), orphan refs with update-ref. --sha (repeatable, full
                or 7+ char prefix) restores only those tips. A ref that exists at another
                sha is refused, never overwritten. Drops the operator approval of every
                restored tip's stored verdict so the next gc --include-reviewed re-judges
                it (--keep-approval keeps it). --dry-run prints what it would do.
  review-queue  Print the review candidates as JSON — one per unique tip, with base sha,
                compare base, merge base, merged tree (or null), coverage and the files not
                provably in base. Tips that already have a verdict are skipped unless --all.
`

export async function runBranch(args: readonly string[]): Promise<number> {
  const sub = args[0]
  if (!sub || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }
  if (sub === "gc" && args[1] === "approve") return runBranchGcApprove(args.slice(2))
  if (sub === "gc" && args[1] === "restore") return runBranchGcRestore(args.slice(2))
  if (sub === "gc") return runBranchGcCommand(args.slice(1))
  if (sub === "review-queue") return runReviewQueue(args.slice(1))
  process.stderr.write(`agentproto branch: unknown subcommand "${sub}"\n  Known: gc | review-queue\n`)
  return 2
}

/** Parse `--scopes local,remote` into validated kinds; throws on an unknown kind. */
export function parseScopes(raw: string | undefined): BranchRefKind[] | undefined {
  if (!raw) return undefined
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean)
  for (const p of parts) {
    if (!(BRANCH_GC_SCOPES as readonly string[]).includes(p)) {
      throw new Error(`unknown scope "${p}" (expected ${BRANCH_GC_SCOPES.join(", ")})`)
    }
  }
  return parts as BranchRefKind[]
}

function parseMinLineCoverage(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`--min-line-coverage must be a percent in [0, 100], got "${raw}"`)
  return n
}

function parseMinAge(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) throw new Error(`--min-age-days must be a non-negative number, got "${raw}"`)
  return n
}

async function planFor(repoRoot: string, opts: {
  base?: string
  scopes?: BranchRefKind[]
  minAgeDays?: number
  includeReviewed?: boolean
  minLineCoverage?: number
  requireOperatorBelowGuard?: boolean
  anchor?: string
  maxFetchAgeHours?: number
  fetch?: boolean
}): Promise<BranchGcPlan> {
  const forge = await createForgeClient(repoRoot)
  return planBranchGc({
    repoRoot,
    repoName: repoLabel(repoRoot),
    forge,
    verdicts: new FileBranchVerdictStore(),
    ...(opts.base ? { base: opts.base } : {}),
    ...(opts.scopes ? { scopes: opts.scopes } : {}),
    ...(opts.minAgeDays !== undefined ? { minAgeDays: opts.minAgeDays } : {}),
    ...(opts.includeReviewed ? { includeReviewed: true } : {}),
    ...(opts.minLineCoverage !== undefined ? { minLineCoverage: opts.minLineCoverage } : {}),
    ...(opts.requireOperatorBelowGuard ? { requireOperatorBelowGuard: true } : {}),
    ...(opts.anchor ? { anchor: opts.anchor } : {}),
    ...(opts.maxFetchAgeHours !== undefined ? { maxFetchAgeHours: opts.maxFetchAgeHours } : {}),
    ...(opts.fetch === false ? { fetch: false } : {}),
  })
}

async function runBranchGcCommand(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      repo: { type: "string" },
      base: { type: "string" },
      scopes: { type: "string" },
      "min-age-days": { type: "string" },
      "include-reviewed": { type: "boolean" },
      "min-line-coverage": { type: "string" },
      "require-operator-below-guard": { type: "boolean" },
      anchor: { type: "string" },
      "max-fetch-age-hours": { type: "string" },
      "no-fetch": { type: "boolean" },
      apply: { type: "boolean" },
      json: { type: "boolean" },
    },
  })
  const repoRoot = repoRootOf(resolve(values.repo ?? process.cwd()))
  if (!repoRoot) {
    process.stderr.write("agentproto branch gc: not inside a git repository.\n")
    return 2
  }
  let scopes: BranchRefKind[] | undefined
  let minAgeDays: number | undefined
  let minLineCoverage: number | undefined
  let maxFetchAgeHours: number | undefined
  try {
    scopes = parseScopes(values.scopes)
    minAgeDays = parseMinAge(values["min-age-days"])
    minLineCoverage = parseMinLineCoverage(values["min-line-coverage"])
    const rawFetchAge = values["max-fetch-age-hours"]
    if (rawFetchAge !== undefined) {
      maxFetchAgeHours = Number(rawFetchAge)
      if (!Number.isFinite(maxFetchAgeHours) || maxFetchAgeHours < 0) {
        throw new Error(`--max-fetch-age-hours must be a non-negative number, got "${rawFetchAge}"`)
      }
    }
  } catch (err) {
    process.stderr.write(`agentproto branch gc: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  if (values.apply && !scopes?.length) {
    process.stderr.write("agentproto branch gc: --apply requires --scopes (any of local,remote,orphan).\n")
    return 2
  }
  const plan = await planFor(repoRoot, {
    ...(values.base ? { base: values.base } : {}),
    ...(scopes ? { scopes } : {}),
    ...(minAgeDays !== undefined ? { minAgeDays } : {}),
    includeReviewed: Boolean(values["include-reviewed"]),
    ...(minLineCoverage !== undefined ? { minLineCoverage } : {}),
    ...(values["require-operator-below-guard"] ? { requireOperatorBelowGuard: true } : {}),
    ...(values.anchor ? { anchor: values.anchor } : {}),
    ...(maxFetchAgeHours !== undefined ? { maxFetchAgeHours } : {}),
    ...(values["no-fetch"] ? { fetch: false } : {}),
  })
  const summary = summarizeBranchGcPlan(plan)
  if (!values.apply) {
    if (values.json) process.stdout.write(JSON.stringify({ plan, summary }, null, 2) + "\n")
    else printPlan(plan, summary)
    return 0
  }
  const { outcomes, restoreLog, bundle } = await applyBranchGc(plan, {
    scopes: scopes as BranchRefKind[],
    forge: await createForgeClient(repoRoot),
    verdicts: new FileBranchVerdictStore(),
    ...(values["no-fetch"] ? { fetch: false } : {}),
  })
  if (values.json) process.stdout.write(JSON.stringify({ outcomes, restoreLog, bundle }, null, 2) + "\n")
  else printOutcomes(outcomes, restoreLog, bundle ?? null)
  return outcomes.some((o) => o.result === "failed") ? 1 : 0
}

async function runReviewQueue(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      repo: { type: "string" },
      base: { type: "string" },
      "min-age-days": { type: "string" },
      all: { type: "boolean" },
    },
  })
  const repoRoot = repoRootOf(resolve(values.repo ?? process.cwd()))
  if (!repoRoot) {
    process.stderr.write("agentproto branch review-queue: not inside a git repository.\n")
    return 2
  }
  let minAgeDays: number | undefined
  try {
    minAgeDays = parseMinAge(values["min-age-days"])
  } catch (err) {
    process.stderr.write(`agentproto branch review-queue: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  const plan = await planFor(repoRoot, {
    ...(values.base ? { base: values.base } : {}),
    ...(minAgeDays !== undefined ? { minAgeDays } : {}),
  })
  process.stdout.write(JSON.stringify(branchReviewQueue(plan, { all: Boolean(values.all) }), null, 2) + "\n")
  return 0
}

/** The daemon call behind `gc approve`, injectable for tests. */
export interface BranchGcApproveDeps {
  discover?: () => Promise<DaemonDiscoveryReport>
  post?: (url: string, body: unknown, headers: Record<string, string>) => Promise<{ status: number; body: unknown }>
  env?: NodeJS.ProcessEnv
}

async function postJson(url: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; body: unknown }> {
  const res = await daemonFetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
  const raw = await res.text()
  let parsed: unknown = raw
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Not JSON: keep the raw text for the error line.
  }
  return { status: res.status, body: parsed }
}

/** `agentproto branch gc approve <sha|branch>... --by <name>`. */
export async function runBranchGcApprove(args: readonly string[], deps: BranchGcApproveDeps = {}): Promise<number> {
  const verb = "agentproto branch gc approve"
  let parsed: ReturnType<typeof parseApproveArgs>
  try {
    parsed = parseApproveArgs(args)
  } catch (err) {
    process.stderr.write(`${verb}: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  const { values, positionals } = parsed
  const by = values.by?.trim()
  if (positionals.length === 0 || !by) {
    process.stderr.write(`${verb}: give at least one <sha|branch> and --by <name>.\n`)
    return 2
  }
  const repoRoot = repoRootOf(resolve(values.repo ?? process.cwd()))
  if (!repoRoot) {
    process.stderr.write(`${verb}: not inside a git repository.\n`)
    return 2
  }
  const report = await (deps.discover ?? discoverDaemon)()
  if (!report.found) {
    printNoDaemonError(report, verb)
    return 1
  }
  if (!report.found.token) {
    process.stderr.write(`${verb}: the daemon at ${report.found.url} has no bearer token on record (its entry: ${DAEMON_ENTRY_PATH}); cannot prove operator.\n`)
    return 1
  }
  const headers: Record<string, string> = { authorization: `Bearer ${report.found.token}` }
  // Inside a daemon-spawned session this names the session, and the daemon
  // refuses the approval: an agent cannot approve the guard it is held to.
  const self = (deps.env ?? process.env).AGENTPROTO_SESSION_ID?.trim()
  if (self) headers["x-agentproto-caller-session-id"] = self
  const post = deps.post ?? postJson
  const note = values.note?.trim()
  const results: BranchGcOperatorApprovalResult[] = []
  let failed = false
  for (const target of positionals) {
    let res: { status: number; body: unknown }
    try {
      res = await post(
        `${report.found.url}/branches/gc/approve`,
        { repoRoot, target, by, ...(note ? { note } : {}), ...(values["dry-run"] ? { dryRun: true } : {}) },
        headers,
      )
    } catch (err) {
      process.stderr.write(`${verb}: ${target}: ${err instanceof Error ? err.message : String(err)}\n`)
      failed = true
      continue
    }
    const body = res.body as Partial<BranchGcOperatorApprovalResult> & { error?: string; message?: string }
    if (typeof body?.ok !== "boolean") {
      // Not an approval result: an auth/identity/transport refusal, which applies to every target.
      const why = typeof body === "object" && body !== null ? (body.message ?? body.error ?? JSON.stringify(body)) : String(res.body)
      process.stderr.write(`${verb}: HTTP ${res.status}: ${why}\n`)
      return 1
    }
    const result = body as BranchGcOperatorApprovalResult
    results.push(result)
    if (!result.ok) failed = true
    if (values.json) continue
    if (!result.ok) {
      process.stderr.write(`refused   ${target}: ${result.message}\n`)
      continue
    }
    const where = `${result.name} (${result.sha.slice(0, 10)})  refs: ${result.refs.map(refKindLabel).join(", ")}`
    if (result.status === "already-approved") {
      process.stdout.write(`already   ${where}  approved by ${result.verdict.operator?.by ?? "?"}\n`)
    } else if (result.status === "would-record") {
      process.stdout.write(`would approve  ${where}\n${JSON.stringify(result.verdict, null, 2)}\n`)
    } else {
      process.stdout.write(`approved  ${where}  by ${by}\n`)
    }
  }
  if (values.json) process.stdout.write(JSON.stringify(results, null, 2) + "\n")
  else if (!values["dry-run"] && results.some((r) => r.ok && r.status === "recorded")) {
    process.stdout.write("\nThe next `agentproto branch gc --include-reviewed --apply --scopes ...` deletes the approved refs.\n")
  }
  return failed ? 1 : 0
}

function parseApproveArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      by: { type: "string" },
      note: { type: "string" },
      repo: { type: "string" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
  })
}

/** `refs/heads/x` → `local`, `refs/remotes/origin/x` → `origin`. */
function refKindLabel(ref: string): string {
  if (ref.startsWith("refs/heads/")) return "local"
  if (ref.startsWith("refs/remotes/")) return ref.slice("refs/remotes/".length).split("/")[0] ?? ref
  return ref
}

function entryAction(e: BranchGcPlanEntry): string {
  if (e.class === "reclaim") return `reclaim (${e.reclaimReason})`
  if (e.class === "hold") return `hold (${e.holdReason}${e.holdDetail ? `: ${e.holdDetail}` : ""})`
  const c = e.coverage
  const lc = e.lineCoverage
  return (
    `review${c ? ` (${c.unique}u ${c.evolved}e ${c.deletes}d)` : ""}${lc ? ` ${lc.pct}% of ${lc.added} lines in base` : ""}` +
    `${e.pushed ? ` ${e.pushed}` : ""}${e.verdictGuard ? ` — verdict refused: ${e.verdictGuard}` : ""}` +
    `${e.verifiedPrRefusal ? ` (verified-pr: ${e.verifiedPrRefusal})` : ""}` +
    `${e.depBumpRefusal ? ` (dep-bump: ${e.depBumpRefusal})` : ""}` +
    `${e.historyRefusal ? ` (history: ${e.historyRefusal})` : ""}`
  )
}

function printPlan(plan: BranchGcPlan, summary: BranchGcSummary): void {
  process.stdout.write(
    `base ${plan.base} @ ${plan.baseSha.slice(0, 10)}` +
      (plan.anchor ? `  anchor ${plan.anchor.slice(0, 10)}` : "") +
      `  PR check: ${plan.prCheck.available ? "ok" : `unavailable (${plan.prCheck.reason ?? "unknown"})`}\n` +
      (plan.remoteFreshness && !plan.remoteFreshness.fresh
        ? `remote refs held (stale-remote-refs): ${plan.remoteFreshness.reason ?? "stale"}\n`
        : "") +
      "\n",
  )
  for (const e of plan.entries.filter((x) => x.class !== "reclaim").sort((a, b) => a.ageDays - b.ageDays)) {
    process.stdout.write(`${e.kind.padEnd(6)}  ${e.name.padEnd(48)}  ${String(e.ageDays).padStart(4)}d  ${entryAction(e)}\n`)
  }
  process.stdout.write("\n")
  for (const kind of plan.scopes) {
    const c = summary.byClass[kind]
    const statuses = Object.entries(summary.byStatus[kind]).map(([k, v]) => `${k}=${v}`).join("  ")
    process.stdout.write(`  ${kind.padEnd(6)}  reclaim=${c.reclaim}  review=${c.review}  hold=${c.hold}    [${statuses}]\n`)
  }
  // A local branch and its remote twin are one branch with two refs.
  const d = summary.distinct
  if (d) {
    const distinctStatuses = Object.entries(d.byStatus).map(([k, v]) => `${k}=${v}`).join("  ")
    process.stdout.write(
      `  ${d.branches} branches (${d.refs} refs): reclaim=${d.byClass.reclaim}  review=${d.byClass.review}  hold=${d.byClass.hold}    [${distinctStatuses}]\n`,
    )
  }
  if (plan.otherRemoteRefs) process.stdout.write(`  (${plan.otherRemoteRefs} ref(s) of other configured remotes left alone)\n`)
  process.stdout.write("\nDry run — pass --apply --scopes <kinds> to delete reclaim entries.\n")
}

function printOutcomes(outcomes: readonly BranchGcApplyOutcome[], restoreLog: string | null, bundle: string | null = null): void {
  for (const o of outcomes) {
    if (o.result === "held" || o.result === "skipped-review") continue
    let detail: string = o.result
    if (o.result === "deleted") {
      detail =
        `deleted (${o.reclaimReason}${o.verifiedPr ? `, verified-pr ${o.verifiedPr.prs.map((n) => `#${n}`).join(", ")}` : ""}` +
        `${o.depBump ? `, dep-bump ${o.depBump.dependencies} dependency line(s)` : ""}` +
        `${o.historyCovered ? `, history-covered ${o.historyCovered.linesMatched} line(s)` : ""})`
    }
    else if (o.result === "aborted-moved") detail = `aborted: tip moved to ${o.currentSha.slice(0, 10)} since the plan`
    else if (o.result === "aborted-reclassified") detail = `aborted: reclassified ${o.from} → ${o.to}${o.holdReason ? ` (${o.holdReason})` : ""}`
    else if (o.result === "failed") detail = `failed: ${o.message}`
    else if (o.result === "refused-guard") {
      detail =
        `verdict refused: ${o.guard}${o.verifiedPrRefusal ? ` (verified-pr: ${o.verifiedPrRefusal})` : ""}` +
        `${o.depBumpRefusal ? ` (dep-bump: ${o.depBumpRefusal})` : ""}` +
        `${o.historyRefusal ? ` (history: ${o.historyRefusal})` : ""}`
    }
    process.stdout.write(`${o.kind.padEnd(6)}  ${o.name.padEnd(48)}  ${detail}\n`)
  }
  const deleted = outcomes.filter((o) => o.result === "deleted").length
  const failed = outcomes.filter((o) => o.result === "failed").length
  process.stdout.write(`\n${deleted} deleted, ${failed} failed.${restoreLog ? ` Restore log: ${restoreLog}` : ""}${bundle ? ` Bundle: ${bundle}` : ""}\n`)
}

/**
 * Concrete `BranchGcRunner` for the daemon — the injected port behind
 * `branch_gc` and `POST /branches/gc`. Same construction as `agentproto
 * branch gc`: always plans; applies only when `apply` is set (the tool/route
 * boundary already enforces dry-run-by-default and scopes-on-apply).
 */
export function makeBranchGcRunner(): BranchGcRunner {
  return async ({ repoRoot: candidate, apply, base, scopes, minAgeDays, includeReviewed, minLineCoverage, requireOperatorBelowGuard, anchor, maxFetchAgeHours, fetch }) => {
    const repoRoot = repoRootOf(resolve(candidate))
    if (!repoRoot) throw new Error(`branch_gc: "${candidate}" is not inside a git repository.`)
    const plan = await planFor(repoRoot, {
      ...(base ? { base } : {}),
      ...(scopes ? { scopes } : {}),
      ...(minAgeDays !== undefined ? { minAgeDays } : {}),
      includeReviewed,
      ...(minLineCoverage !== undefined ? { minLineCoverage } : {}),
      ...(requireOperatorBelowGuard ? { requireOperatorBelowGuard: true } : {}),
      ...(anchor ? { anchor } : {}),
      ...(maxFetchAgeHours !== undefined ? { maxFetchAgeHours } : {}),
      ...(fetch === false ? { fetch: false } : {}),
    })
    const summary = summarizeBranchGcPlan(plan)
    if (!apply) return { mode: "plan", plan, summary }
    if (!scopes?.length) throw new Error("branch_gc: apply requires explicit scopes")
    const { outcomes, restoreLog, bundle } = await applyBranchGc(plan, {
      scopes,
      forge: await createForgeClient(repoRoot),
      verdicts: new FileBranchVerdictStore(),
      ...(fetch === false ? { fetch: false } : {}),
    })
    return { mode: "apply", plan, summary, outcomes, restoreLog, bundle }
  }
}

/** Concrete `BranchGcVerdictRecorder` — the injected port behind `branch_gc_verdict`. */
export function makeBranchGcVerdictRecorder(): BranchGcVerdictRecorder {
  return async ({ repoRoot: candidate, verdict }) => {
    const repoRoot = repoRootOf(resolve(candidate))
    if (!repoRoot) throw new Error(`branch_gc_verdict: "${candidate}" is not inside a git repository.`)
    return recordBranchVerdict({ repoRoot, repoName: repoLabel(repoRoot), verdict, store: new FileBranchVerdictStore() })
  }
}

/** Concrete `BranchGcVerdictReader` — the injected port behind `branch_gc_verdict_get`.
 *  A fresh store per call: `FileBranchVerdictStore` caches its first load, and
 *  the recorder writes through a different instance. */
export function makeBranchGcVerdictReader(): BranchGcVerdictReader {
  return async ({ repoRoot: candidate, sha }) => {
    const repoRoot = repoRootOf(resolve(candidate))
    if (!repoRoot) throw new Error(`branch_gc_verdict_get: "${candidate}" is not inside a git repository.`)
    return new FileBranchVerdictStore().get(repoLabel(repoRoot), sha)
  }
}

/** Concrete `BranchGcOperatorApprover` — the injected port behind `POST
 *  /branches/gc/approve`. The route is the operator boundary; this copies
 *  the stored verdict and adds the operator block (`approveBranchVerdict`). */
export function makeBranchGcOperatorApprover(
  storeFor: () => BranchVerdictStore = () => new FileBranchVerdictStore(),
): BranchGcOperatorApprover {
  return async ({ repoRoot: candidate, target, by, note, dryRun }) => {
    const repoRoot = repoRootOf(resolve(candidate))
    if (!repoRoot) throw new Error(`branch gc approve: "${candidate}" is not inside a git repository.`)
    return approveBranchVerdict({
      repoRoot,
      repoName: repoLabel(repoRoot),
      target,
      by,
      ...(note ? { note } : {}),
      ...(dryRun ? { dryRun: true } : {}),
      store: storeFor(),
    })
  }
}

/** The restore as the CLI and the daemon port run it: the real verdict store, keyed like `branch gc`. */
async function restoreFromLog(opts: {
  logPath: string
  repoRoot: string
  shas?: string[]
  localOnly?: boolean
  dryRun?: boolean
  keepApproval?: boolean
  storeFor?: () => BranchVerdictStore
}): Promise<BranchGcRestoreResult> {
  const log = await readBranchGcRestoreLog(resolve(opts.logPath))
  return restoreBranchGc({
    logPath: opts.logPath,
    repoRoot: opts.repoRoot,
    ...(opts.shas?.length ? { shas: opts.shas } : {}),
    ...(opts.localOnly ? { localOnly: true } : {}),
    ...(opts.dryRun ? { dryRun: true } : {}),
    revokeApproval: !opts.keepApproval,
    verdicts: (opts.storeFor ?? (() => new FileBranchVerdictStore()))(),
    ...(typeof log?.repoRoot === "string" ? { repoName: repoLabel(log.repoRoot) } : {}),
  })
}

/** `agentproto branch gc restore <restore-log>`. */
export async function runBranchGcRestore(
  args: readonly string[],
  deps: { storeFor?: () => BranchVerdictStore } = {},
): Promise<number> {
  const verb = "agentproto branch gc restore"
  let parsed
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        sha: { type: "string", multiple: true },
        repo: { type: "string" },
        "local-only": { type: "boolean" },
        "keep-approval": { type: "boolean" },
        "dry-run": { type: "boolean" },
        json: { type: "boolean" },
      },
    })
  } catch (err) {
    process.stderr.write(`${verb}: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (positionals.length !== 1) {
    process.stderr.write(`${verb}: give exactly one <restore-log> path.\n`)
    return 2
  }
  const repoRoot = repoRootOf(resolve(values.repo ?? process.cwd()))
  if (!repoRoot) {
    process.stderr.write(`${verb}: not inside a git repository (pass --repo <dir>, the repo the log belongs to).\n`)
    return 2
  }
  let result: BranchGcRestoreResult
  try {
    result = await restoreFromLog({
      logPath: positionals[0] as string,
      repoRoot,
      ...(values.sha?.length ? { shas: values.sha } : {}),
      ...(values["local-only"] ? { localOnly: true } : {}),
      ...(values["dry-run"] ? { dryRun: true } : {}),
      ...(values["keep-approval"] ? { keepApproval: true } : {}),
      ...(deps.storeFor ? { storeFor: deps.storeFor } : {}),
    })
  } catch (err) {
    process.stderr.write(`${verb}: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
  if (values.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
  } else {
    for (const o of result.outcomes) {
      const detail =
        o.result === "restored" || o.result === "would-restore"
          ? `${o.result}  ${o.command ?? ""}`
          : `${o.result}${o.message ? `: ${o.message}` : ""}`
      process.stdout.write(
        `${o.kind.padEnd(6)}  ${o.name.padEnd(48)}  ${o.sha.slice(0, 10)}  -> ${o.target}  ${detail}` +
          `${o.approvalRevoked ? "  (operator approval dropped)" : ""}\n`,
      )
    }
    for (const sel of result.unmatched) process.stderr.write(`no entry of the log matches --sha ${sel}\n`)
    const count = (r: string): number => result.outcomes.filter((o) => o.result === r).length
    process.stdout.write(
      `\n${count(values["dry-run"] ? "would-restore" : "restored")} ${values["dry-run"] ? "would be restored" : "restored"}, ` +
        `${count("already-present")} already present, ${count("contained")} contained in another restored tip, ` +
        `${count("refused-conflict")} refused (conflict), ` +
        `${count("missing-commit") + count("invalid-entry") + count("failed")} failed.\n`,
    )
  }
  const bad = result.outcomes.some((o) => ["refused-conflict", "missing-commit", "invalid-entry", "failed"].includes(o.result))
  return bad || result.unmatched.length > 0 ? 1 : 0
}

/** Concrete `BranchGcRestorer`: the injected port behind `branch_gc_restore`. */
export function makeBranchGcRestorer(storeFor?: () => BranchVerdictStore): BranchGcRestorer {
  return ({ logPath, repoRoot, shas, localOnly, dryRun, keepApproval }) =>
    restoreFromLog({
      logPath,
      repoRoot,
      ...(shas?.length ? { shas } : {}),
      ...(localOnly ? { localOnly: true } : {}),
      ...(dryRun ? { dryRun: true } : {}),
      ...(keepApproval ? { keepApproval: true } : {}),
      ...(storeFor ? { storeFor } : {}),
    })
}
