import { execFile } from "node:child_process"
import type { GhCheck, GhComment, GhCommit, GhPull, GhReview } from "./types.js"

/** Transport over GitHub data; the collector only sees this interface. */
export interface GhFetcher {
  listMergedPulls(repo: string): Promise<GhPull[]>
  listReviews(repo: string, number: number): Promise<GhReview[]>
  /** Conversation comments plus inline review comments. */
  listComments(repo: string, number: number): Promise<GhComment[]>
  listCommits(repo: string, number: number): Promise<GhCommit[]>
  /** Check-runs of the PR head commit. */
  listChecks(repo: string, pull: GhPull): Promise<GhCheck[]>
}

type Row = Record<string, any>
type Run = (args: string[]) => Promise<string>

/**
 * `gh api --paginate --slurp` wraps each page in an outer array, so every
 * endpoint returns pages; `flatPages` merges them. Arguments are always argv
 * arrays, never shell strings.
 */
const api = (path: string): string[] => ["api", "--paginate", "--slurp", path]

export const buildListArgs = (repo: string): string[] =>
  api(`repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`)

export const buildNumberArgs = (repo: string, n: number, part: string): string[] =>
  api(`repos/${repo}/${part === "issue-comments" ? `issues/${n}/comments` : `pulls/${n}/${part}`}?per_page=100`)

export const buildCheckArgs = (repo: string, sha: string): string[] =>
  api(`repos/${repo}/commits/${sha}/check-runs?per_page=100`)

const parsePages = (out: string): unknown[] => {
  const pages = JSON.parse(out) as unknown[]
  return Array.isArray(pages) ? pages : []
}

const flatPages = (out: string): Row[] => parsePages(out).flat() as Row[]

const flatCheckRuns = (out: string): Row[] =>
  (parsePages(out) as Array<{ check_runs?: Row[] }>).flatMap((p) => p.check_runs ?? [])

const author = (r: Row): { authorLogin: string; authorType: "User" | "Bot" } => ({
  authorLogin: (r.user?.login as string | undefined) ?? "ghost",
  authorType: r.user?.type === "Bot" ? "Bot" : "User",
})

export class GhCliFetcher implements GhFetcher {
  constructor(private readonly run: Run = createEtagRun()) {}

  async listMergedPulls(repo: string): Promise<GhPull[]> {
    return flatPages(await this.run(buildListArgs(repo)))
      .filter((r) => r.merged_at != null)
      .map((r) => ({
        number: r.number as number,
        state: r.state as string,
        merged: true,
        mergedAt: r.merged_at as string,
        createdAt: r.created_at as string,
        body: (r.body as string | null) ?? "",
        title: r.title as string,
        headRefName: r.head?.ref as string,
        headSha: r.head?.sha as string | undefined,
        mergeCommitSha: (r.merge_commit_sha as string | null) ?? undefined,
      }))
  }

  async listReviews(repo: string, n: number): Promise<GhReview[]> {
    return flatPages(await this.run(buildNumberArgs(repo, n, "reviews"))).map((r) => ({
      ...author(r),
      state: r.state as string,
      submittedAt: (r.submitted_at as string | null) ?? undefined,
    }))
  }

  async listComments(repo: string, n: number): Promise<GhComment[]> {
    const [conversation, inline] = await Promise.all([
      this.run(buildNumberArgs(repo, n, "issue-comments")),
      this.run(buildNumberArgs(repo, n, "comments")),
    ])
    return [...flatPages(conversation), ...flatPages(inline)].map((r) => ({
      ...author(r),
      createdAt: r.created_at as string,
    }))
  }

  async listCommits(repo: string, n: number): Promise<GhCommit[]> {
    return flatPages(await this.run(buildNumberArgs(repo, n, "commits"))).map((r) => ({
      committedDate: r.commit?.committer?.date as string,
      message: r.commit?.message as string,
    }))
  }

  async listChecks(repo: string, pull: GhPull): Promise<GhCheck[]> {
    if (!pull.headSha) return []
    return flatCheckRuns(await this.run(buildCheckArgs(repo, pull.headSha))).map((c) => ({
      name: c.name as string,
      conclusion: (c.conclusion as string | null) ?? "none",
    }))
  }
}

function defaultRun(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout)
    })
  })
}

/** Raw `gh` call that returns stdout even when `gh` exits non-zero (a 304 does). */
export type RawRun = (args: string[]) => Promise<{ stdout: string; exitCode: number }>

const defaultRawRun: RawRun = (args) =>
  new Promise((resolve) => {
    execFile("gh", args, { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      const code = (err as { code?: unknown } | null)?.code
      resolve({ stdout: stdout ?? "", exitCode: err ? (typeof code === "number" ? code : 1) : 0 })
    })
  })

/** ETag cache entry: the validator and the single page it validates. */
export interface EtagEntry {
  etag: string
  page: unknown
}

const MAX_ETAG_ENTRIES = 500

/** Split `gh api -i` output into status, headers (lower-cased) and body. */
function parseInclude(out: string): { status: number; headers: Map<string, string>; body: string } | undefined {
  const split = out.search(/\r?\n\r?\n/)
  const head = split === -1 ? out : out.slice(0, split)
  const body = split === -1 ? "" : out.slice(split).replace(/^\r?\n\r?\n/, "")
  const [statusLine, ...lines] = head.split(/\r?\n/)
  const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(statusLine ?? "")?.[1])
  if (!Number.isFinite(status)) return undefined
  const headers = new Map<string, string>()
  for (const line of lines) {
    const i = line.indexOf(":")
    if (i > 0) headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim())
  }
  return { status, headers, body }
}

/**
 * A runner for the `api --paginate --slurp <path>` requests this module builds
 * that revalidates with `If-None-Match`. A 304 answers from the cache and does
 * not count against the REST rate limit.
 *
 * Only a single-page answer is cached: with several pages, an unchanged first
 * page says nothing about the later ones (a new comment lands on the last page),
 * so those requests always go through the plain paginated call. Any other
 * request shape, or any surprise in the response, falls back to the plain call.
 *
 * The cache lives as long as the `Map` passed in (a fresh one per call by
 * default), so a 304 only happens when the same runner, or the same `Map`, is
 * reused across collections. A path seen to be multi-page is remembered and
 * skips the probe afterwards.
 */
export function createEtagRun(
  raw: RawRun = defaultRawRun,
  cache: Map<string, EtagEntry> = new Map(),
  fallback: Run = defaultRun,
): Run {
  const multiPage = new Set<string>()
  return async (args) => {
    const path = args.length === 4 && args[0] === "api" && args[1] === "--paginate" && args[2] === "--slurp" ? args[3]! : undefined
    if (!path || multiPage.has(path)) return fallback(args)
    const known = cache.get(path)
    const res = await raw(["api", "-i", ...(known ? ["-H", `If-None-Match: ${known.etag}`] : []), path])
    const parsed = parseInclude(res.stdout)
    if (parsed?.status === 304 && known) return JSON.stringify([known.page])
    if (parsed?.status === 200 && /rel="next"/.test(parsed.headers.get("link") ?? "")) multiPage.add(path)
    const etag = parsed?.headers.get("etag")
    if (parsed?.status === 200 && etag && !/rel="next"/.test(parsed.headers.get("link") ?? "")) {
      try {
        const page = JSON.parse(parsed.body) as unknown
        if (cache.size >= MAX_ETAG_ENTRIES) cache.delete(cache.keys().next().value as string)
        cache.set(path, { etag, page })
        return JSON.stringify([page])
      } catch {
        // fall through to the plain call
      }
    }
    cache.delete(path)
    return fallback(args)
  }
}
