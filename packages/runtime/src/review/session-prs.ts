/**
 * `GET /sessions/:id/prs` returns the live GitHub state of every pull request
 * a session opened (`SessionDescriptor.openedPrs`):
 *
 *   - number, url, title, draft flag, state (`open` / `merged` / `closed`);
 *   - base and head branch names, mergeable state (`clean` / `blocked` /
 *     `dirty` / `unstable`, plus GitHub's `behind` / `draft` / `has_hooks` /
 *     `unknown`), review decision (`approved` / `changes_requested` /
 *     `review_required`, or null);
 *   - CI checks summary: every check's name, status and conclusion, plus a
 *     total;
 *   - changed files: path, additions and deletions, capped at
 *     {@link SESSION_PRS_FILES_CAP} with the full count and a `truncated`
 *     flag.
 *
 * GitHub is read through the daemon's labelled `gh` runner (the same egress
 * meter every other daemon GitHub call goes through) with one GraphQL call
 * per PR. The merged page is cached per session for 30 s, with one in-flight
 * fetch shared by concurrent callers, so polling clients do not hammer
 * GitHub. If a PR cannot be fetched (gh missing, auth/network error, PR not
 * found) the page still carries the PR's known number and url from
 * `openedPrs` with its GitHub fields null and `state: "unknown"`, and the
 * page is `partial: true` with a `reason`.
 *
 * Who may ask is the HTTP gate's call (bearer, or a link token whose
 * `sessionId` claim equals `:id`), mirroring `GET /sessions/:id/browsers`.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { createGhRunner, type RunGhResult } from "../git/runner.js"
import { parsePrUrl } from "./pr.js"
import { canonicalPrUrl } from "./pr-url.js"

export const SESSION_PRS_CACHE_TTL_MS = 30_000
export const SESSION_PRS_FILES_CAP = 100

const CACHE_CAP = 200
const MAX_CHECKS = 100
const MAX_REASON = 300
const MERGEABLE_STATES = new Set([
  "clean",
  "blocked",
  "dirty",
  "unstable",
  "behind",
  "draft",
  "has_hooks",
  "unknown",
])

export type SessionPrsGhRunner = (args: readonly string[]) => Promise<string>

export type SessionPrState = "open" | "merged" | "closed" | "unknown"

export type SessionPrMergeableState =
  | "clean"
  | "blocked"
  | "dirty"
  | "unstable"
  | "behind"
  | "draft"
  | "has_hooks"
  | "unknown"

export interface SessionPrCheck {
  name: string
  status: string
  conclusion: string | null
}

export interface SessionPrChecksSummary {
  total: number
  items: SessionPrCheck[]
}

export interface SessionPrFile {
  path: string
  additions: number
  deletions: number
}

export interface SessionPrFilesSummary {
  total: number
  truncated: boolean
  items: SessionPrFile[]
}

export interface SessionPrEntry {
  number: number
  url: string
  title: string | null
  draft: boolean | null
  state: SessionPrState
  baseRef: string | null
  headRef: string | null
  mergeableState: SessionPrMergeableState | null
  reviewDecision: string | null
  checks: SessionPrChecksSummary
  files: SessionPrFilesSummary
  /** Set when this PR's live state could not be read from GitHub. */
  error?: string
}

export interface SessionPrsPage {
  sessionId: string
  generatedAt: string
  prs: SessionPrEntry[]
  partial: boolean
  reason?: string
}

export interface OpenedPrLike {
  url: string
  number?: number
}

export interface SessionPrsReaderOptions {
  /** The session's recorded opened PRs. */
  getOpenedPrs?: (sessionId: string) => readonly OpenedPrLike[] | undefined
  /** The GitHub CLI runner. Default: the daemon's labelled `gh` runner. */
  gh?: SessionPrsGhRunner
  now?: () => number
  cacheTtlMs?: number
  log?: (line: string) => void
}

export interface SessionPrsReader {
  list(sessionId: string): Promise<SessionPrsPage>
}

interface GqlContext {
  __typename?: string
  name?: string
  status?: string
  conclusion?: string | null
  context?: string
  state?: string
}

interface GqlFile {
  path?: string
  additions?: number
  deletions?: number
}

interface GqlPr {
  number?: number
  url?: string
  title?: string
  isDraft?: boolean
  state?: string
  merged?: boolean
  baseRefName?: string
  headRefName?: string
  mergeStateStatus?: string | null
  reviewDecision?: string | null
  commits?: {
    nodes?: Array<{
      commit?: {
        statusCheckRollup?: {
          contexts?: { nodes?: Array<GqlContext | null> } | null
        } | null
      } | null
    } | null> | null
  } | null
  files?: {
    totalCount?: number
    nodes?: Array<GqlFile | null> | null
  } | null
}

interface GqlResponse {
  data?: {
    repository?: {
      pullRequest?: GqlPr | null
    } | null
  } | null
  errors?: Array<{ message?: string }>
}

const PR_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){number url title isDraft state merged baseRefName headRefName mergeStateStatus reviewDecision commits(last:1){nodes{commit{statusCheckRollup{contexts(first:${MAX_CHECKS}){nodes{__typename ... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}} files(first:${SESSION_PRS_FILES_CAP}){totalCount nodes{path additions deletions}}}}}`

const defaultGhErrorMapper = (r: RunGhResult, args: readonly string[]): Error => {
  if (r.errorCode === "ENOENT") {
    return new Error("the GitHub CLI (`gh`) is not installed or not on the daemon's PATH")
  }
  return new Error(`gh ${args.join(" ")} failed: ${String(r.stderr || r.errorMessage).trim()}`)
}

const defaultGh = createGhRunner("session-prs", defaultGhErrorMapper)

function reasonOf(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const trimmed = raw.trim() || "GitHub is unavailable"
  return trimmed.length > MAX_REASON ? `${trimmed.slice(0, MAX_REASON - 1)}…` : trimmed
}

function parsePrNodes(prs: readonly OpenedPrLike[] | undefined): Array<{ repo: string; number: number; url: string }> {
  const seen = new Set<string>()
  const out: Array<{ repo: string; number: number; url: string }> = []
  for (const pr of prs ?? []) {
    const url = canonicalPrUrl(pr.url)
    if (seen.has(url)) continue
    seen.add(url)
    const parsed = parsePrUrl(url)
    if (!parsed) continue
    out.push({ repo: parsed.repo, number: parsed.number, url })
  }
  return out
}

function mapContext(c: GqlContext): SessionPrCheck {
  if (c.__typename === "StatusContext") {
    const raw = (c.state ?? "").toUpperCase()
    if (raw === "SUCCESS") return { name: c.context ?? "", status: "completed", conclusion: "success" }
    if (raw === "FAILURE" || raw === "ERROR") {
      return { name: c.context ?? "", status: "completed", conclusion: raw.toLowerCase() }
    }
    return { name: c.context ?? "", status: "pending", conclusion: null }
  }
  return {
    name: c.name ?? "",
    status: (c.status ?? "").toLowerCase() || "unknown",
    conclusion: c.conclusion ? c.conclusion.toLowerCase() : null,
  }
}

function mapPr(node: GqlPr, fallback: { number: number; url: string }): SessionPrEntry {
  const rawState = (node.state ?? "").toUpperCase()
  const state: SessionPrState =
    node.merged === true || rawState === "MERGED"
      ? "merged"
      : rawState === "CLOSED"
        ? "closed"
        : "open"
  const rawMergeable = (node.mergeStateStatus ?? "").toLowerCase()
  const mergeableState: SessionPrMergeableState | null = rawMergeable
    ? MERGEABLE_STATES.has(rawMergeable)
      ? (rawMergeable as SessionPrMergeableState)
      : "unknown"
    : null
  const rawReview = typeof node.reviewDecision === "string" ? node.reviewDecision.trim() : ""
  const reviewDecision = rawReview ? rawReview.toLowerCase() : null

  const checks = (node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [])
    .filter((c): c is GqlContext => !!c)
    .map(mapContext)
  const rawFiles = (node.files?.nodes ?? []).filter((f): f is GqlFile => !!f)
  const totalFiles =
    typeof node.files?.totalCount === "number" ? node.files.totalCount : rawFiles.length
  const files = rawFiles.slice(0, SESSION_PRS_FILES_CAP).map(f => ({
    path: f.path ?? "",
    additions: typeof f.additions === "number" ? f.additions : 0,
    deletions: typeof f.deletions === "number" ? f.deletions : 0,
  }))

  return {
    number: typeof node.number === "number" ? node.number : fallback.number,
    url: typeof node.url === "string" && node.url ? node.url : fallback.url,
    title: typeof node.title === "string" ? node.title : null,
    draft: typeof node.isDraft === "boolean" ? node.isDraft : null,
    state,
    baseRef: typeof node.baseRefName === "string" ? node.baseRefName : null,
    headRef: typeof node.headRefName === "string" ? node.headRefName : null,
    mergeableState,
    reviewDecision,
    checks: { total: checks.length, items: checks },
    files: {
      total: totalFiles,
      truncated: totalFiles > files.length || rawFiles.length > files.length,
      items: files,
    },
  }
}

async function fetchPr(
  gh: SessionPrsGhRunner,
  ref: { repo: string; number: number; url: string },
): Promise<SessionPrEntry> {
  const [owner, name] = ref.repo.split("/") as [string, string]
  const out = await gh([
    "api",
    "graphql",
    "-F",
    `owner=${owner}`,
    "-F",
    `name=${name}`,
    "-F",
    `number=${ref.number}`,
    "-f",
    `query=${PR_QUERY}`,
  ])
  let parsed: GqlResponse
  try {
    parsed = JSON.parse(out) as GqlResponse
  } catch {
    throw new Error(`gh api graphql for ${ref.repo}#${ref.number} returned non-JSON output`)
  }
  const node = parsed.data?.repository?.pullRequest
  if (!node) {
    const detail = parsed.errors?.map(e => e.message).filter(Boolean).join("; ")
    throw new Error(detail || `pull request ${ref.repo}#${ref.number} was not found`)
  }
  return mapPr(node, ref)
}

function fallbackEntry(ref: { number: number; url: string }, err: unknown): SessionPrEntry {
  return {
    number: ref.number,
    url: ref.url,
    title: null,
    draft: null,
    state: "unknown",
    baseRef: null,
    headRef: null,
    mergeableState: null,
    reviewDecision: null,
    checks: { total: 0, items: [] },
    files: { total: 0, truncated: false, items: [] },
    error: reasonOf(err),
  }
}

export function createSessionPrsReader(opts: SessionPrsReaderOptions = {}): SessionPrsReader {
  const gh = opts.gh ?? defaultGh
  const now = opts.now ?? (() => Date.now())
  const ttl = opts.cacheTtlMs ?? SESSION_PRS_CACHE_TTL_MS
  const log = opts.log
  const cache = new Map<string, { expiresAt: number; page: SessionPrsPage }>()
  const inFlight = new Map<string, Promise<SessionPrsPage>>()

  async function load(sessionId: string): Promise<SessionPrsPage> {
    const refs = parsePrNodes(opts.getOpenedPrs?.(sessionId))
    if (refs.length === 0) {
      return { sessionId, generatedAt: new Date(now()).toISOString(), prs: [], partial: false }
    }
    const results = await Promise.all(
      refs.map(async ref => {
        try {
          return await fetchPr(gh, ref)
        } catch (err) {
          const reason = reasonOf(err)
          log?.(`[session-prs] ${sessionId} ${ref.url}: ${reason}`)
          return fallbackEntry(ref, err)
        }
      }),
    )
    const failures = results.filter(r => r.error)
    const partial = failures.length > 0
    const page: SessionPrsPage = {
      sessionId,
      generatedAt: new Date(now()).toISOString(),
      prs: results,
      partial,
      ...(partial ? { reason: failures[0]!.error! } : {}),
    }
    return page
  }

  return {
    async list(sessionId: string): Promise<SessionPrsPage> {
      const at = now()
      const cached = cache.get(sessionId)
      if (cached && at < cached.expiresAt) return cached.page
      const pending = inFlight.get(sessionId)
      if (pending) return pending
      const promise = load(sessionId)
        .then(page => {
          cache.delete(sessionId)
          if (cache.size >= CACHE_CAP) {
            const oldest = cache.keys().next().value
            if (oldest !== undefined) cache.delete(oldest)
          }
          cache.set(sessionId, { expiresAt: now() + ttl, page })
          return page
        })
        .finally(() => {
          inFlight.delete(sessionId)
        })
      inFlight.set(sessionId, promise)
      return promise
    },
  }
}

/** Answer `GET /sessions/:id/prs`. Always ends `res`. */
export async function serveSessionPrs(
  res: ServerResponse,
  reader: SessionPrsReader,
  sessionId: string,
): Promise<void> {
  let page: SessionPrsPage
  try {
    page = await reader.list(sessionId)
  } catch (err) {
    page = {
      sessionId,
      generatedAt: new Date().toISOString(),
      prs: [],
      partial: true,
      reason: reasonOf(err),
    }
  }
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(page))
}

/** Dispatch `GET /sessions/:id/prs`. Returns true when it answered (including
 *  404). The caller has already run the route's session gate. */
export async function handleSessionPrsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  reader: SessionPrsReader,
  sessionExists: (sessionId: string) => boolean,
): Promise<boolean> {
  if ((req.method ?? "GET") !== "GET") return false
  const match = /^\/sessions\/([^/]+)\/prs$/.exec(path)
  if (!match) return false
  const sessionId = match[1] as string
  if (!sessionExists(sessionId)) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "session_not_found", message: "No session with that id." }))
    return true
  }
  await serveSessionPrs(res, reader, sessionId)
  return true
}
