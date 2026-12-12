/**
 * `ForgeClient` — the only network-facing surface the reconciliation rule
 * (`status.ts`) depends on. Kept as an interface (not a concrete `gh` call)
 * so:
 *   1. `status.ts` stays testable with a fake — the fixture-repo tests never
 *      shell out to a real forge or touch the network.
 *   2. The shape is forge-portable by construction (PLAN.md §7.1): GitLab has
 *      the same two facts — "PRs/MRs whose head is this branch" and "PRs/MRs
 *      that contain this commit" — under different verbs
 *      (`refs/merge-requests/<n>/head`, `GET /merge_requests?…`). Only
 *      GitHub ships today; a `GitlabForgeClient` is a second implementation
 *      of this same interface, not a redesign.
 *
 * Two implementations ship: `GhCliForgeClient` (shells out to the `gh` CLI,
 * inheriting the caller's own `gh auth` session — zero config) and
 * `RestForgeClient` (plain `fetch` against the GitHub REST API using
 * `GITHUB_TOKEN` — no new npm dependency). `createForgeClient` picks
 * whichever is usable; when neither is, callers get a client that always
 * reports itself unreachable, which the reconciliation rule already knows
 * how to fall back from (PLAN.md §1.3 step 5: memo, else `unknown(offline)`,
 * never a guess).
 */

import { tmpdir } from "node:os"
import { z } from "zod"
import { execArgv } from "./exec.js"
import { execGh } from "./gh-exec.js"

/** A pull/merge request as the reconciliation rule needs to see it. */
export interface ForgePullRequestRef {
  number: number
  state: "open" | "closed"
  merged: boolean
  mergedAt: string | null
  headRefName: string
  headRefOid: string
}

/**
 * One PR/MR as the `verified-pr` guard pass of `branch-gc.ts` needs to see
 * it: is it merged, into which branch, and which paths did it touch (a
 * rename counts both its old and its new path).
 */
export interface ForgePullRequestFacts {
  number: number
  state: "open" | "closed"
  merged: boolean
  /** The branch the PR targets (`main`), without any remote prefix. */
  baseRefName: string
  /** The commit the merge produced on the base branch (the squash commit for a squash merge); `null` when unmerged. */
  mergeCommitOid: string | null
  /** Every path the PR touched. */
  files: string[]
}

/**
 * Thrown by a `ForgeClient` method when the forge could not be reached or
 * queried at all (network failure, missing/unauthenticated CLI, non-2xx HTTP
 * response). Never thrown for a legitimate empty result (a branch/commit
 * with no PRs is a valid, resolvable answer — `[]`, not an error). Callers
 * treat this as PLAN.md §1.3 step 5: "never guess."
 */
export class ForgeUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "ForgeUnavailableError"
  }
}

export interface ForgeClient {
  /** PRs/MRs (any state) whose head branch is exactly `branch`. */
  pullRequestsForBranch(branch: string): Promise<ForgePullRequestRef[]>
  /**
   * PRs/MRs associated with a specific commit SHA — the rename/retarget-proof
   * signal (PLAN.md §1.3 step 2b): finds the PR even if the branch was
   * renamed or deleted before merge.
   */
  pullRequestsForCommit(sha: string): Promise<ForgePullRequestRef[]>
  /**
   * Ensure `oid` (a PR's `headRefOid`) is present in the local object
   * database, fetching `refs/pull/<number>/head` if it isn't. Always
   * fetchable even after the head branch was deleted on the remote
   * (PLAN.md §1.3 step 2, verified for #273/#312/#325/#271).
   */
  ensurePullHeadFetched(prNumber: number, oid: string): Promise<void>
  /**
   * Every OPEN PR/MR in the repo, in one round-trip — the bulk twin of
   * `pullRequestsForBranch` for callers that must protect hundreds of refs at
   * once (`branch-gc.ts`: one call per ref would be a forge request per
   * branch). Optional so existing test doubles keep compiling; a client that
   * doesn't implement it is treated as "open-PR detection unavailable" by
   * those callers, never as "no open PRs".
   */
  listOpenPullRequests?(): Promise<ForgePullRequestRef[]>
  /**
   * Every MERGED PR/MR in the repo, in one round-trip — the bulk twin of
   * `listOpenPullRequests` for the merged-head shortcut (`branch-gc.ts`): a
   * branch whose tip is EXACTLY a merged PR's head commit lost nothing (that
   * commit was reviewed and merged), so it is reclaimable without an LLM
   * review. Optional so existing test doubles keep compiling; a client that
   * doesn't implement it is treated as "merged-PR detection unavailable" by
   * those callers, never as "no merged PRs".
   */
  listMergedPullRequests?(): Promise<ForgePullRequestRef[]>
  /**
   * Every PR/MR closed WITHOUT merging, in one round-trip: with the open and
   * merged lists it answers "what PR did this head branch have" for every
   * branch at once (`branch-gc.ts`'s `headPr`). Optional like the other bulk
   * lists; a client without it leaves that answer unknown, never `none`.
   */
  listClosedUnmergedPullRequests?(): Promise<ForgePullRequestRef[]>
  /**
   * One PR/MR by number with the paths it touched, or `null` when the forge
   * has no PR with that number. Optional so existing test doubles keep
   * compiling; a client without it is treated by `branch-gc.ts` as "forge
   * unavailable" for the `verified-pr` pass, which then refuses.
   */
  pullRequestFacts?(prNumber: number): Promise<ForgePullRequestFacts | null>
}

/** A client that always reports itself unreachable — the "no gh, no token" case. */
export class UnreachableForgeClient implements ForgeClient {
  constructor(readonly reason: string) {}
  async pullRequestsForBranch(): Promise<ForgePullRequestRef[]> {
    throw new ForgeUnavailableError(this.reason)
  }
  async pullRequestsForCommit(): Promise<ForgePullRequestRef[]> {
    throw new ForgeUnavailableError(this.reason)
  }
  async ensurePullHeadFetched(): Promise<void> {
    throw new ForgeUnavailableError(this.reason)
  }
  async listOpenPullRequests(): Promise<ForgePullRequestRef[]> {
    throw new ForgeUnavailableError(this.reason)
  }
  async listMergedPullRequests(): Promise<ForgePullRequestRef[]> {
    throw new ForgeUnavailableError(this.reason)
  }
  async listClosedUnmergedPullRequests(): Promise<ForgePullRequestRef[]> {
    throw new ForgeUnavailableError(this.reason)
  }
  async pullRequestFacts(): Promise<ForgePullRequestFacts | null> {
    throw new ForgeUnavailableError(this.reason)
  }
}

/**
 * Wrap `client` so the first `ForgeUnavailableError` it throws also calls
 * `notify` once with a loud, human-readable line, then rethrows unchanged.
 * Status code keeps degrading to `unknown(offline)` exactly as before; this
 * only guarantees the operator is told why, instead of seeing a silently
 * empty status. Legitimate empty answers never notify.
 */
export function withUnavailableNotice(client: ForgeClient, notify: (message: string) => void): ForgeClient {
  let told = false
  const guard = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call()
    } catch (err) {
      if (err instanceof ForgeUnavailableError && !told) {
        told = true
        notify(`forge unavailable: ${err.message}; PR/merge status shown as unknown(offline)`)
      }
      throw err
    }
  }
  const wrapped: ForgeClient = {
    pullRequestsForBranch: (branch) => guard(() => client.pullRequestsForBranch(branch)),
    pullRequestsForCommit: (sha) => guard(() => client.pullRequestsForCommit(sha)),
    ensurePullHeadFetched: (n, oid) => guard(() => client.ensurePullHeadFetched(n, oid)),
  }
  if (client.listOpenPullRequests) {
    const list = client.listOpenPullRequests.bind(client)
    wrapped.listOpenPullRequests = () => guard(list)
  }
  if (client.listMergedPullRequests) {
    const list = client.listMergedPullRequests.bind(client)
    wrapped.listMergedPullRequests = () => guard(list)
  }
  if (client.listClosedUnmergedPullRequests) {
    const list = client.listClosedUnmergedPullRequests.bind(client)
    wrapped.listClosedUnmergedPullRequests = () => guard(list)
  }
  if (client.pullRequestFacts) {
    const facts = client.pullRequestFacts.bind(client)
    wrapped.pullRequestFacts = (n) => guard(() => facts(n))
  }
  return wrapped
}

// ── PR facts (REST shape, read by both clients) ─────────────────────────

const restPullFactsSchema = z.object({
  number: z.number(),
  state: z.string(),
  merged_at: z.string().nullable(),
  merge_commit_sha: z.string().nullable().optional(),
  base: z.object({ ref: z.string() }),
})
const restPullFilesSchema = z.array(z.object({ filename: z.string(), previous_filename: z.string().optional() }))
/** GitHub lists at most 3000 files per PR, 100 per page. */
const PR_FILES_MAX_PAGES = 30

function pullFactsOf(pr: z.infer<typeof restPullFactsSchema>, files: string[]): ForgePullRequestFacts {
  return {
    number: pr.number,
    state: pr.state === "open" ? "open" : "closed",
    merged: pr.merged_at !== null,
    baseRefName: pr.base.ref,
    mergeCommitOid: pr.merged_at !== null ? (pr.merge_commit_sha ?? null) : null,
    files,
  }
}

/** Page through `pulls/:n/files` with `page(p)` returning one page's raw JSON body. */
async function collectPullFiles(page: (p: number) => Promise<unknown>, where: string): Promise<string[]> {
  const files = new Set<string>()
  for (let p = 1; p <= PR_FILES_MAX_PAGES; p++) {
    const parsed = restPullFilesSchema.safeParse(await page(p))
    if (!parsed.success) throw new ForgeUnavailableError(`${where} did not match the expected PR files shape`)
    for (const f of parsed.data) {
      files.add(f.filename)
      if (f.previous_filename) files.add(f.previous_filename)
    }
    if (parsed.data.length < 100) break
  }
  return [...files]
}

// ── gh CLI implementation ───────────────────────────────────────────────

const ghPrListItemSchema = z.object({
  number: z.number(),
  state: z.string(),
  headRefName: z.string(),
  headRefOid: z.string(),
  mergedAt: z.string().nullable(),
})
type GhPrListItem = z.infer<typeof ghPrListItemSchema>
const ghPrListSchema = z.array(ghPrListItemSchema)

function normalizeGhPrListItem(item: GhPrListItem): ForgePullRequestRef {
  const state = item.state.toUpperCase()
  return {
    number: item.number,
    state: state === "OPEN" ? "open" : "closed",
    merged: state === "MERGED" || item.mergedAt !== null,
    mergedAt: item.mergedAt,
    headRefName: item.headRefName,
    headRefOid: item.headRefOid,
  }
}

const ghApiCommitPullSchema = z.object({
  number: z.number(),
  state: z.string(),
  merged_at: z.string().nullable(),
  head: z.object({ ref: z.string(), sha: z.string() }),
})
type GhApiCommitPull = z.infer<typeof ghApiCommitPullSchema>
const ghApiCommitPullListSchema = z.array(ghApiCommitPullSchema)

function normalizeGhApiCommitPull(item: GhApiCommitPull): ForgePullRequestRef {
  return {
    number: item.number,
    state: item.state === "open" ? "open" : "closed",
    merged: item.merged_at !== null,
    mergedAt: item.merged_at,
    headRefName: item.head.ref,
    headRefOid: item.head.sha,
  }
}

/**
 * GitHub's REST API answers "commit unknown to this repo" (e.g. a local
 * commit that was never pushed) with HTTP 422 on `commits/:sha/pulls` —
 * empirically verified against a real unpushed worktree commit, not the 404
 * the endpoint's own docs imply. `gh api` surfaces the status in its stderr
 * as `(HTTP nnn)`. Both 404 and 422 here mean the same legitimate thing:
 * zero associated PRs, not "the forge is unreachable" — never guess step 5
 * on a genuinely empty, well-formed answer.
 */
function isCommitNotFoundError(output: string): boolean {
  return /\(HTTP (404|422)\)/.test(output)
}

/** Ceiling on one forge call (`gh` run or REST request): a hung network read must not stall a sweep. */
export const FORGE_CALL_TIMEOUT_MS = 60_000

/** Ceiling on one `git fetch` of a PR head. */
export const FORGE_FETCH_TIMEOUT_MS = 120_000

/**
 * Runs `gh` against an explicit `owner/repo` slug resolved once from `origin`
 * (never from `gh`'s own cwd-based host detection, which does not recognise an
 * ssh-config alias host such as `github.com-work`). When origin is not a
 * github.com remote the slug is unknown and `gh` falls back to its own
 * detection in `repoRoot` (GitHub Enterprise and the like).
 */
export class GhCliForgeClient implements ForgeClient {
  private slug: Promise<{ owner: string; repo: string } | null> | undefined

  constructor(private readonly repoRoot: string) {}

  private resolveSlug(): Promise<{ owner: string; repo: string } | null> {
    this.slug ??= readOriginSlug(this.repoRoot)
    return this.slug
  }

  private async runRaw(args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const slug = await this.resolveSlug()
    const full = slug ? this.qualify(args, slug) : args
    let res
    try {
      res = await execGh(full, this.repoRoot, {
        timeoutMs: FORGE_CALL_TIMEOUT_MS,
        ...(slug ? { env: { GH_HOST: "github.com" } } : {}),
      })
    } catch (err) {
      throw new ForgeUnavailableError(
        `gh ${full.join(" ")} could not be run: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      )
    }
    if (res.timedOut) throw new ForgeUnavailableError(`gh ${full.join(" ")} timed out after ${FORGE_CALL_TIMEOUT_MS}ms`)
    return res
  }

  private qualify(args: readonly string[], slug: { owner: string; repo: string }): readonly string[] {
    const full = `${slug.owner}/${slug.repo}`
    if (args[0] === "pr") return [...args, "-R", full]
    return args.map((a) => a.replace("{owner}/{repo}", full))
  }

  private async run(args: readonly string[]): Promise<string> {
    const result = await this.runRaw(args)
    if (result.exitCode !== 0) {
      throw new ForgeUnavailableError(
        `gh ${args.join(" ")} failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
      )
    }
    return result.stdout
  }

  private parseOutput<T>(stdout: string, schema: z.ZodType<T[]>, args: readonly string[]): T[] {
    let parsed: unknown
    try {
      parsed = JSON.parse(stdout)
    } catch (err) {
      throw new ForgeUnavailableError(
        `gh ${args.join(" ")} produced non-JSON output: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    const result = schema.safeParse(parsed)
    if (!result.success) {
      throw new ForgeUnavailableError(`gh ${args.join(" ")} output did not match the expected shape`)
    }
    return result.data
  }

  async pullRequestsForBranch(branch: string): Promise<ForgePullRequestRef[]> {
    const args = [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "all",
      "--json",
      "number,state,headRefName,headRefOid,mergedAt",
    ]
    const stdout = await this.run(args)
    return this.parseOutput(stdout, ghPrListSchema, args).map(normalizeGhPrListItem)
  }

  async pullRequestsForCommit(sha: string): Promise<ForgePullRequestRef[]> {
    const args = ["api", `repos/{owner}/{repo}/commits/${sha}/pulls`]
    const result = await this.runRaw(args)
    if (result.exitCode !== 0) {
      if (isCommitNotFoundError(result.stderr) || isCommitNotFoundError(result.stdout)) return []
      throw new ForgeUnavailableError(
        `gh ${args.join(" ")} failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
      )
    }
    return this.parseOutput(result.stdout, ghApiCommitPullListSchema, args).map(normalizeGhApiCommitPull)
  }

  async listOpenPullRequests(): Promise<ForgePullRequestRef[]> {
    const args = ["pr", "list", "--state", "open", "--limit", "1000", "--json", "number,state,headRefName,headRefOid,mergedAt"]
    const stdout = await this.run(args)
    return this.parseOutput(stdout, ghPrListSchema, args).map(normalizeGhPrListItem)
  }

  async listMergedPullRequests(): Promise<ForgePullRequestRef[]> {
    const args = ["pr", "list", "--state", "merged", "--limit", "1000", "--json", "number,state,headRefName,headRefOid,mergedAt"]
    const stdout = await this.run(args)
    return this.parseOutput(stdout, ghPrListSchema, args).map(normalizeGhPrListItem)
  }

  async listClosedUnmergedPullRequests(): Promise<ForgePullRequestRef[]> {
    // `--state closed` also lists merged PRs: keep the ones that never merged.
    const args = ["pr", "list", "--state", "closed", "--limit", "1000", "--json", "number,state,headRefName,headRefOid,mergedAt"]
    const stdout = await this.run(args)
    return this.parseOutput(stdout, ghPrListSchema, args)
      .map(normalizeGhPrListItem)
      .filter((pr) => !pr.merged)
  }

  async pullRequestFacts(prNumber: number): Promise<ForgePullRequestFacts | null> {
    const args = ["api", `repos/{owner}/{repo}/pulls/${prNumber}`]
    const result = await this.runRaw(args)
    if (result.exitCode !== 0) {
      if (/\(HTTP 404\)/.test(result.stderr) || /\(HTTP 404\)/.test(result.stdout)) return null
      throw new ForgeUnavailableError(`gh ${args.join(" ")} failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`)
    }
    const pr = restPullFactsSchema.safeParse(this.parseJson(result.stdout, args))
    if (!pr.success) throw new ForgeUnavailableError(`gh ${args.join(" ")} output did not match the expected shape`)
    const files = await collectPullFiles(async (p) => {
      const pageArgs = ["api", `repos/{owner}/{repo}/pulls/${prNumber}/files?per_page=100&page=${p}`]
      return this.parseJson(await this.run(pageArgs), pageArgs)
    }, `gh api pulls/${prNumber}/files`)
    return pullFactsOf(pr.data, files)
  }

  private parseJson(stdout: string, args: readonly string[]): unknown {
    try {
      return JSON.parse(stdout)
    } catch (err) {
      throw new ForgeUnavailableError(
        `gh ${args.join(" ")} produced non-JSON output: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  async ensurePullHeadFetched(prNumber: number, oid: string): Promise<void> {
    const check = await execArgv("git", ["-C", this.repoRoot, "cat-file", "-e", `${oid}^{commit}`], this.repoRoot)
    if (check.exitCode === 0) return
    const fetch = await execArgv(
      "git",
      ["-C", this.repoRoot, "fetch", "origin", `refs/pull/${prNumber}/head`],
      this.repoRoot,
      { timeoutMs: FORGE_FETCH_TIMEOUT_MS },
    )
    if (fetch.exitCode !== 0) {
      throw new ForgeUnavailableError(
        `git fetch origin refs/pull/${prNumber}/head failed: ${fetch.stderr.trim() || fetch.stdout.trim()}`,
      )
    }
  }
}

// ── GITHUB_TOKEN REST fallback (no new npm dependency — global fetch) ───

const restPullRequestSchema = z.object({
  number: z.number(),
  state: z.string(),
  merged_at: z.string().nullable(),
  head: z.object({ ref: z.string(), sha: z.string() }),
})
type RestPullRequest = z.infer<typeof restPullRequestSchema>
const restPullRequestListSchema = z.array(restPullRequestSchema)

function normalizeRestPr(item: RestPullRequest): ForgePullRequestRef {
  return {
    number: item.number,
    state: item.state === "open" ? "open" : "closed",
    merged: item.merged_at !== null,
    mergedAt: item.merged_at,
    headRefName: item.head.ref,
    headRefOid: item.head.sha,
  }
}

/**
 * Parse `owner/repo` out of a `git remote get-url origin` value: scp form
 * (`git@host:o/r`), `ssh://`, `git://` and `https://`, with or without a
 * `.git` suffix, trailing slash, user info or port. `host` is `github.com` or
 * the multi-account `~/.ssh/config` alias convention `github.com-<alias>`
 * (a `Host github.com-work` entry that picks a key but still points at
 * github.com), which is normalized to github.com by returning only the slug.
 */
export function parseGithubOwnerRepo(remoteUrl: string): { owner: string; repo: string } | null {
  const host = String.raw`github\.com(?:-[\w.-]+)?`
  const path = String.raw`([^/:]+)\/([^/]+?)(?:\.git)?\/*$`
  const url = remoteUrl.trim()
  const scp = url.match(new RegExp(String.raw`^(?:[^@/\s]+@)?${host}:${path}`))
  const proto = url.match(new RegExp(String.raw`^(?:ssh|git|https):\/\/(?:[^@/]+@)?${host}(?::\d+)?\/${path}`))
  const m = scp ?? proto
  return m?.[1] && m[2] ? { owner: m[1], repo: m[2] } : null
}

async function readOriginSlug(repoRoot: string): Promise<{ owner: string; repo: string } | null> {
  try {
    const remote = await execArgv("git", ["-C", repoRoot, "remote", "get-url", "origin"], repoRoot)
    return remote.exitCode === 0 ? parseGithubOwnerRepo(remote.stdout) : null
  } catch {
    return null
  }
}

export class RestForgeClient implements ForgeClient {
  constructor(
    private readonly owner: string,
    private readonly repo: string,
    private readonly repoRoot: string,
    private readonly token: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agentproto-worktree-status",
    }
  }

  private async get(path: string): Promise<Response> {
    try {
      return await this.fetchFn(`https://api.github.com${path}`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(FORGE_CALL_TIMEOUT_MS),
      })
    } catch (err) {
      throw new ForgeUnavailableError(
        `GitHub REST request to ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      )
    }
  }

  private async pullRequestList(res: Response): Promise<ForgePullRequestRef[]> {
    const body: unknown = await res.json()
    const result = restPullRequestListSchema.safeParse(body)
    if (!result.success) {
      throw new ForgeUnavailableError(`GitHub REST response did not match the expected PR list shape`)
    }
    return result.data.map(normalizeRestPr)
  }

  async pullRequestsForBranch(branch: string): Promise<ForgePullRequestRef[]> {
    const res = await this.get(
      `/repos/${this.owner}/${this.repo}/pulls?head=${this.owner}:${encodeURIComponent(branch)}&state=all&per_page=100`,
    )
    if (!res.ok) {
      throw new ForgeUnavailableError(`GitHub REST pulls?head= failed: ${res.status} ${res.statusText}`)
    }
    return this.pullRequestList(res)
  }

  async pullRequestsForCommit(sha: string): Promise<ForgePullRequestRef[]> {
    const res = await this.get(`/repos/${this.owner}/${this.repo}/commits/${sha}/pulls?per_page=100`)
    // 404 is what the endpoint's docs imply for an unknown commit; 422 is what
    // it empirically returns for one that was never pushed (verified live).
    // Both mean the same legitimate thing: zero associated PRs.
    if (res.status === 404 || res.status === 422) return []
    if (!res.ok) {
      throw new ForgeUnavailableError(`GitHub REST commits/:sha/pulls failed: ${res.status} ${res.statusText}`)
    }
    return this.pullRequestList(res)
  }

  async listOpenPullRequests(): Promise<ForgePullRequestRef[]> {
    const all: ForgePullRequestRef[] = []
    for (let page = 1; page <= 10; page++) {
      const res = await this.get(`/repos/${this.owner}/${this.repo}/pulls?state=open&per_page=100&page=${page}`)
      if (!res.ok) {
        throw new ForgeUnavailableError(`GitHub REST pulls?state=open failed: ${res.status} ${res.statusText}`)
      }
      const batch = await this.pullRequestList(res)
      all.push(...batch)
      if (batch.length < 100) break
    }
    return all
  }

  private closedInFlight: Promise<ForgePullRequestRef[]> | undefined

  /** Every closed PR (merged or not), up to 10 pages of 100. The merged and
   *  closed-unmerged lists are both cut from it and branch_gc asks for them
   *  together, so concurrent callers share ONE in-flight read (dropped once it
   *  settles: a later plan sees fresh data). */
  private listClosedPullRequests(): Promise<ForgePullRequestRef[]> {
    this.closedInFlight ??= this.fetchClosedPullRequests().finally(() => {
      this.closedInFlight = undefined
    })
    return this.closedInFlight
  }

  private async fetchClosedPullRequests(): Promise<ForgePullRequestRef[]> {
    const all: ForgePullRequestRef[] = []
    for (let page = 1; page <= 10; page++) {
      const res = await this.get(`/repos/${this.owner}/${this.repo}/pulls?state=closed&per_page=100&page=${page}`)
      if (!res.ok) {
        throw new ForgeUnavailableError(`GitHub REST pulls?state=closed failed: ${res.status} ${res.statusText}`)
      }
      const batch = await this.pullRequestList(res)
      all.push(...batch)
      if (batch.length < 100) break
    }
    return all
  }

  async listMergedPullRequests(): Promise<ForgePullRequestRef[]> {
    return (await this.listClosedPullRequests()).filter((pr) => pr.merged)
  }

  async listClosedUnmergedPullRequests(): Promise<ForgePullRequestRef[]> {
    return (await this.listClosedPullRequests()).filter((pr) => !pr.merged)
  }

  async pullRequestFacts(prNumber: number): Promise<ForgePullRequestFacts | null> {
    const res = await this.get(`/repos/${this.owner}/${this.repo}/pulls/${prNumber}`)
    if (res.status === 404) return null
    if (!res.ok) throw new ForgeUnavailableError(`GitHub REST pulls/${prNumber} failed: ${res.status} ${res.statusText}`)
    const pr = restPullFactsSchema.safeParse(await res.json())
    if (!pr.success) throw new ForgeUnavailableError(`GitHub REST pulls/${prNumber} did not match the expected PR shape`)
    const files = await collectPullFiles(async (p) => {
      const page = await this.get(`/repos/${this.owner}/${this.repo}/pulls/${prNumber}/files?per_page=100&page=${p}`)
      if (!page.ok) throw new ForgeUnavailableError(`GitHub REST pulls/${prNumber}/files failed: ${page.status} ${page.statusText}`)
      return page.json()
    }, `GitHub REST pulls/${prNumber}/files`)
    return pullFactsOf(pr.data, files)
  }

  async ensurePullHeadFetched(prNumber: number, oid: string): Promise<void> {
    const check = await execArgv("git", ["-C", this.repoRoot, "cat-file", "-e", `${oid}^{commit}`], this.repoRoot)
    if (check.exitCode === 0) return
    const fetch2 = await execArgv(
      "git",
      ["-C", this.repoRoot, "fetch", "origin", `refs/pull/${prNumber}/head`],
      this.repoRoot,
      { timeoutMs: FORGE_FETCH_TIMEOUT_MS },
    )
    if (fetch2.exitCode !== 0) {
      throw new ForgeUnavailableError(
        `git fetch origin refs/pull/${prNumber}/head failed: ${fetch2.stderr.trim() || fetch2.stdout.trim()}`,
      )
    }
  }
}

/**
 * Cheap "is `gh` on PATH and authenticated" probe — avoids a slow failure per
 * branch.
 *
 * Deliberately `gh auth token`, not `gh auth status`: `status` audits **every**
 * configured account and exits non-zero when *any* of them is broken, even
 * while the active credential works fine for real calls. A single stale keyring
 * entry for a second account is enough to make it exit 1 — and because a false
 * negative here lands on `UnreachableForgeClient`, every worktree's integration
 * silently degrades to `unknown(offline)` and `worktree gc` holds everything it
 * would otherwise reclaim. Observed exactly that: `gh auth status` exiting 1 on
 * a stale account while `gh pr list` and `gh api rate_limit` both answered
 * normally.
 *
 * `gh auth token` answers the question this probe actually asks — "is gh on
 * PATH with a usable credential" — and does it locally, with no network call.
 * It cannot prove the token is still valid server-side, but neither could
 * `status`: a token revoked upstream fails at call time either way, which is
 * exactly what `ForgeUnavailableError` and the memo/`unknown(offline)` fallback
 * already handle.
 */
async function ghIsUsable(): Promise<boolean> {
  try {
    // Neutral cwd + explicit host: `gh` must not try to detect a host from the
    // repo's origin, which is an unrecognised ssh alias for multi-account setups.
    const res = await execGh(["auth", "token", "--hostname", "github.com"], tmpdir(), { timeoutMs: FORGE_CALL_TIMEOUT_MS })
    return res.exitCode === 0 && res.stdout.trim() !== ""
  } catch {
    return false
  }
}

/**
 * Pick the best available `ForgeClient` for `repoRoot`: `gh` CLI first (zero
 * config, inherits the caller's own auth), else `GITHUB_TOKEN` REST, else a
 * client that always reports unreachable — the reconciliation rule already
 * knows how to fall back from that (memo, else `unknown(offline)`).
 */
export async function createForgeClient(repoRoot: string): Promise<ForgeClient> {
  if (await ghIsUsable()) return new GhCliForgeClient(repoRoot)

  const token = process.env.GITHUB_TOKEN
  if (token) {
    const parsed = await readOriginSlug(repoRoot)
    if (parsed) return new RestForgeClient(parsed.owner, parsed.repo, repoRoot, token)
    return new UnreachableForgeClient(
      "no usable forge client: `gh auth token --hostname github.com` printed no token and origin is not a github.com remote (GITHUB_TOKEN REST needs one)",
    )
  }

  return new UnreachableForgeClient(
    "no usable forge client: `gh auth token --hostname github.com` printed no token (gh missing or not logged in to github.com) and GITHUB_TOKEN is not set",
  )
}
