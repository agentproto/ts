/**
 * Remove a finished pull request's local worktree (`worktrees.gcOnPrEnd`).
 *
 * The daemon's sentinels already report `github.pull_request.closed`. This
 * subscriber turns that event into the ordinary `gc` run, restricted to the
 * worktrees checked out on the PR's head branch (`onlyBranches`). Every gc
 * guard applies unchanged (merged or provably in base, clean, no session,
 * never `salvageDirty`, never a forced removal); on top of them:
 *
 *   - a 2 h idle floor, whatever the gc rules say;
 *   - no open file under the worktree (`lsof`), asked last, right before the
 *     removal, after a second read of the live sessions.
 *
 * A copy still there after the first attempt gets one retry, once the idle
 * window has passed. Any error (gh, git, network, lsof) keeps the worktree;
 * the scheduled sweep stays the catch-all, including for a retry lost to a
 * daemon restart and for a PR no sentinel watched.
 */

import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import type { SentinelEvent } from "@agentproto/sentinel"
import { loadConfig, type AgentprotoConfig } from "../config/config.js"
import { livingSessionCwds, type WorktreeGcRunner } from "./gc.js"
import { normalizeOriginUrl, originUrlOf, resolveMaintainRepos, sshHostNameOf } from "./maintain-repos.js"
import { runGh } from "./runner.js"

export const PR_END_GC_IDLE_HOURS = 2
const RETRY_DELAY_MS = PR_END_GC_IDLE_HOURS * 3_600_000 + 5 * 60_000
const SEEN_CAP = 500
/** Branches a PR can be opened FROM that are never a disposable copy. */
const LONG_LIVED_BRANCHES = new Set(["main", "master"])

export interface PrEndView {
  state: string
  headRefName: string
  baseRefName: string
  isCrossRepository: boolean
}

export interface PrEndGcDeps {
  /** The `worktrees.gcOnPrEnd` setting, read per event. */
  enabled: () => Promise<boolean>
  /** Throws when the forge cannot answer. */
  viewPr: (repo: string, number: number) => Promise<PrEndView>
  /** Local clones whose `origin` is this `owner/name`. */
  reposFor: (repo: string) => Promise<string[]>
  /** Linked worktrees of `repoRoot` checked out on `branch`. */
  worktreesOnBranch: (repoRoot: string, branch: string) => Promise<string[]>
  runGc: WorktreeGcRunner
  liveSessionCwds: () => string[]
  /** Throws when it cannot tell. */
  hasOpenFiles: (path: string) => Promise<boolean>
  log?: (line: string) => void
  retryDelayMs?: number
}

export interface PrEndGc {
  /** Returns at once; the work runs in the background, one PR at a time. */
  onEvent: (event: Pick<SentinelEvent, "type" | "data">) => void
  /** Resolves once the queued work is done (pending retries excluded). */
  idle: () => Promise<void>
  stop: () => void
}

interface Copy {
  repoRoot: string
  branch: string
  path: string
}

export function createPrEndGc(deps: PrEndGcDeps): PrEndGc {
  const log = deps.log ?? ((line: string): void => console.warn(line))
  // When each PR was last taken up: several sentinels report one close, while a
  // PR reopened and closed again after the retry window is news.
  const seen = new Map<string, number>()
  const timers = new Set<NodeJS.Timeout>()
  let queue: Promise<void> = Promise.resolve()
  let stopped = false
  const retryDelayMs = deps.retryDelayMs ?? RETRY_DELAY_MS

  const stillThere = async (copies: readonly Copy[]): Promise<Copy[]> => {
    const out: Copy[] = []
    for (const copy of copies) {
      if ((await deps.worktreesOnBranch(copy.repoRoot, copy.branch)).includes(copy.path)) out.push(copy)
    }
    return out
  }

  const refuseRemoval = async (path: string): Promise<string | null> => {
    const real = realOrSame(path)
    const inside = (cwd: string): boolean => cwd === real || cwd.startsWith(`${real}/`)
    if (deps.liveSessionCwds().some(cwd => inside(realOrSame(cwd)))) return "a live session is running in it"
    return (await deps.hasOpenFiles(path)) ? "a process holds a file open in it" : null
  }

  /** The copies this PR leaves behind after one gc run. */
  const attempt = async (repo: string, number: number): Promise<Copy[]> => {
    const pr = await deps.viewPr(repo, number)
    // Reopened since, or a fork's branch whose name means nothing here.
    if ((pr.state !== "MERGED" && pr.state !== "CLOSED") || pr.isCrossRepository) return []
    const branch = pr.headRefName
    if (!branch || branch === pr.baseRefName || LONG_LIVED_BRANCHES.has(branch)) return []
    const copies: Copy[] = []
    for (const repoRoot of await deps.reposFor(repo)) {
      const paths = await deps.worktreesOnBranch(repoRoot, branch)
      if (paths.length === 0) continue
      copies.push(...paths.map(path => ({ repoRoot, branch, path })))
      try {
        const cwds = deps.liveSessionCwds()
        const result = await deps.runGc({
          repoRoot,
          apply: true,
          salvageDirty: false,
          includeDetached: false,
          onlyBranches: [branch],
          minIdleHoursFloor: PR_END_GC_IDLE_HOURS,
          protectedPaths: [...new Set(cwds.flatMap(cwd => [cwd, realOrSame(cwd)]))],
          refuseRemoval,
        })
        for (const o of result.mode === "apply" ? result.outcomes : []) {
          const why = "reason" in o ? o.reason : "heldBecause" in o ? o.heldBecause : "message" in o ? o.message : undefined
          log(`[pr-end-gc] ${repo}#${number}: ${o.result} ${o.path}${why ? ` (${why})` : ""}`)
        }
      } catch (err) {
        log(`[pr-end-gc] ${repo}#${number}: kept, gc failed in ${repoRoot}: ${message(err)}`)
      }
    }
    return stillThere(copies)
  }

  const enqueue = (job: () => Promise<void>): void => {
    queue = queue.then(async () => {
      if (stopped) return
      try {
        await job()
      } catch (err) {
        log(`[pr-end-gc] worktree kept: ${message(err)}`)
      }
    })
  }

  const retryLater = (repo: string, number: number, copies: Copy[] | null): void => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      enqueue(async () => {
        if (!(await deps.enabled())) return
        // `null`: the first attempt failed before it knew which copies exist.
        if (copies && (await stillThere(copies)).length === 0) return
        await attempt(repo, number)
      })
    }, retryDelayMs)
    timer.unref()
    timers.add(timer)
  }

  return {
    onEvent(event) {
      if (event.type !== "github.pull_request.closed") return
      const data = event.data as { repo?: unknown; number?: unknown } | undefined
      const repo = data?.repo
      const number = data?.number
      if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return
      if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) return
      const key = `${repo.toLowerCase()}#${number}`
      enqueue(async () => {
        const takenAt = seen.get(key)
        if (takenAt !== undefined && Date.now() - takenAt <= retryDelayMs) return
        if (!(await deps.enabled())) return
        seen.delete(key)
        seen.set(key, Date.now())
        if (seen.size > SEEN_CAP) seen.delete(seen.keys().next().value!)
        let left: Copy[] | null = null
        try {
          left = await attempt(repo, number)
        } catch (err) {
          log(`[pr-end-gc] ${repo}#${number}: worktree kept: ${message(err)}`)
        }
        if (left === null || left.length > 0) retryLater(repo, number, left)
      })
    },
    idle: () => queue,
    stop() {
      stopped = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    },
  }
}

// ── host wiring ──────────────────────────────────────────────────────

/** The daemon's subscriber. Without a gc runner it never does anything. */
export function createDaemonPrEndGc(
  runGc: WorktreeGcRunner | undefined,
  sessions: () => Parameters<typeof livingSessionCwds>[0],
): PrEndGc {
  return createPrEndGc({
    enabled: async () => runGc !== undefined && (await loadConfig()).worktrees?.gcOnPrEnd === true,
    viewPr: viewPrWithGh,
    reposFor: async repo => localClonesOf(await loadConfig(), repo),
    worktreesOnBranch: linkedWorktreesOnBranch,
    runGc: async input => runGc!(input),
    liveSessionCwds: () => livingSessionCwds(sessions()),
    hasOpenFiles: hasOpenFilesUnder,
  })
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function realOrSame(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function run(command: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { cwd: "/", timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(new Error(`${command} failed: ${err.message}`))
      else resolve(stdout)
    })
  })
}

/**
 * `true` when any process holds a file, or its cwd, at or under `dir`. Reads
 * the whole open-file table once (about a second) rather than `lsof +D`, which
 * walks every file of the tree and exits 1 both for "nothing open" and for an
 * error. Throws whenever the answer cannot be trusted.
 */
export async function hasOpenFilesUnder(dir: string): Promise<boolean> {
  const real = realpathSync(dir)
  // lsof escapes other characters in names, which would silently never match.
  if (!/^[\x20-\x5b\x5d-\x7e]+$/.test(real)) throw new Error(`cannot match open files against ${real}`)
  const out = await run("lsof", ["-w", "-n", "-P", "-F", "n"], 60_000)
  const names = out.split("\n").filter(line => line.startsWith("n"))
  if (names.length === 0) throw new Error("lsof listed no open file at all")
  return names.some(line => line === `n${real}` || line.startsWith(`n${real}/`))
}

/** Linked worktrees (never the main checkout) of `repoRoot` on `branch`. */
export async function linkedWorktreesOnBranch(repoRoot: string, branch: string): Promise<string[]> {
  const out = await run("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], 30_000)
  return out
    .split(/\n\s*\n/)
    .slice(1)
    .map(block => block.split("\n"))
    .filter(lines => lines.includes(`branch refs/heads/${branch}`))
    .flatMap(lines => lines.filter(l => l.startsWith("worktree ")).map(l => l.slice("worktree ".length)))
}

export async function viewPrWithGh(repo: string, number: number): Promise<PrEndView> {
  const res = await runGh(
    ["pr", "view", String(number), "-R", repo, "--json", "state,headRefName,baseRefName,isCrossRepository"],
    { caller: "worktree:pr-end-gc", timeoutMs: 30_000 },
  )
  if (res.exitCode !== 0) throw new Error(`gh pr view failed: ${res.stderr.trim() || res.errorMessage}`)
  const view = JSON.parse(res.stdout) as Partial<PrEndView>
  const { state, headRefName, baseRefName, isCrossRepository } = view
  if (
    typeof state !== "string" ||
    typeof headRefName !== "string" ||
    typeof baseRefName !== "string" ||
    typeof isCrossRepository !== "boolean"
  ) {
    throw new Error("gh pr view returned an unexpected shape")
  }
  return { state, headRefName, baseRefName, isCrossRepository }
}

/**
 * Every local clone of `repo` among the repos `maintain --all` covers, so
 * `maintain.exclude` keeps a repo out of this path too.
 */
export async function localClonesOf(config: AgentprotoConfig | undefined, repo: string): Promise<string[]> {
  const resolved = await resolveMaintainRepos(config)
  const wanted = `github.com/${repo.toLowerCase()}`
  const clones = resolved.skipped.filter(s => s.source === "clone").map(s => s.path)
  return [...resolved.repos, ...clones].filter(path => {
    const url = originUrlOf(path)
    return url !== null && normalizeOriginUrl(url, sshHostNameOf) === wanted
  })
}
