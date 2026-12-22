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
 *     total and a `truncated` flag (the query reads at most
 *     {@link SESSION_PRS_CHECKS_CAP} checks);
 *   - changed files: path, additions and deletions, capped at
 *     {@link SESSION_PRS_FILES_CAP} with the full count and a `truncated`
 *     flag.
 *
 * GitHub is read through the daemon's labelled `gh` runner (the same egress
 * meter every other daemon GitHub call goes through) with one GraphQL call
 * per PR, at most {@link SESSION_PRS_CONCURRENCY} calls in parallel and at
 * most {@link SESSION_PRS_CAP} PRs enriched per page (`truncated` /
 * `totalOpened` on the page when the session opened more). The merged page
 * is cached per session for 30 s, with one in-flight fetch shared by
 * concurrent callers, so polling clients do not hammer GitHub; the cache
 * entry is keyed by the session's current PR list, so a newly opened PR is
 * picked up immediately. If a PR cannot be fetched (gh missing, auth/network
 * error, PR not found) the page still carries the PR's known number and url
 * from `openedPrs` with its GitHub fields null and `state: "unknown"`, and
 * the page is `partial: true` with a `reason`.
 *
 * Who may ask is the HTTP gate's call (bearer, or a link token whose
 * `sessionId` claim equals `:id`), mirroring `GET /sessions/:id/browsers`.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { createGhRunner, type RunGhResult } from "../git/runner.js"
import { parsePrUrl } from "./pr.js"
import { canonicalPrUrl } from "./pr-url.js"

export const SESSION_PRS_CACHE_TTL_MS = 30_000
export const SESSION_PRS_CAP = 20
export const SESSION_PRS_CONCURRENCY = 4
export const SESSION_PRS_FILES_CAP = 100
export const SESSION_PRS_CHECKS_CAP = 100

const CACHE_CAP = 200
const MAX_REASON = 300
const GH_NAME_RE = /^[A-Za-z0-9_.-]+$/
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
  truncated: boolean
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
  /** True when the session opened more PRs than {@link SESSION_PRS_CAP}. */
  truncated: boolean
  /** Distinct PRs the session recorded before the per-page cap. */
  totalOpened: number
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
          contexts?: {
            totalCount?: number
            nodes?: Array<GqlContext | null> | null
          } | null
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

const PR_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){number url title isDraft state merged baseRefName headRefName mergeStateStatus reviewDecision commits(last:1){nodes{commit{statusCheckRollup{contexts(first:${SESSION_PRS_CHECKS_CAP}){totalCount nodes{__typename ... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}} files(first:${SESSION_PRS_FILES_CAP}){totalCount nodes{path additions deletions}}}}}`

/** Map a failed `gh` call to an Error whose message keeps the failure detail
 *  visible under {@link MAX_REASON}: the long GraphQL `query=` argument is
 *  replaced by a short target label (and any other oversized argument is
 *  clipped) so `reasonOf` never truncates away the actual stderr. */
export function formatGhFailure(r: RunGhResult, args: readonly string[]): Error {
  if (r.errorCode === "ENOENT") {
    return new Error("the GitHub CLI (`gh`) is not installed or not on the daemon's PATH")
  }
  const detail = String(r.stderr || r.errorMessage).trim() || `exited with code ${r.exitCode}`
  const valueOf = (key: string): string | undefined => {
    const hit = args.find(a => a.startsWith(`${key}=`))
    return hit ? hit.slice(key.length + 1) : undefined
  }
  const owner = valueOf("owner")
  const name = valueOf("name")
  const number = valueOf("number")
  const label =
    owner && name && number
      ? `gh api graphql (${owner}/${name}#${number})`
      : `gh ${args
          .map(a => (a.startsWith("query=") ? "query=<GraphQL>" : a.length > 80 ? `${a.slice(0, 79)}…` : a))
          .join(" ")}`
  return new Error(`${label} failed: ${detail}`)
}

const defaultGh = createGhRunner("session-prs", formatGhFailure)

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
    const [owner, name, extra] = parsed.repo.split("/")
    // Only GitHub-legal owner/repo names may reach `gh -F key=value`; a value
    // starting with `@` would be read by gh as a local file reference.
    if (!owner || !name || extra !== undefined) continue
    if (!GH_NAME_RE.test(owner) || !GH_NAME_RE.test(name)) continue
    if (owner === "." || owner === ".." || name === "." || name === "..") continue
    if (!Number.isSafeInteger(parsed.number) || parsed.number <= 0 || parsed.number > 2_147_483_647) continue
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

  const contexts = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts
  const rawChecks = (contexts?.nodes ?? []).filter((c): c is GqlContext => !!c)
  const checks = rawChecks.slice(0, SESSION_PRS_CHECKS_CAP).map(mapContext)
  const totalChecks = typeof contexts?.totalCount === "number" ? contexts.totalCount : rawChecks.length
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
    checks: {
      total: totalChecks,
      truncated: totalChecks > checks.length || rawChecks.length > checks.length,
      items: checks,
    },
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
    checks: { total: 0, truncated: false, items: [] },
    files: { total: 0, truncated: false, items: [] },
    error: reasonOf(err),
  }
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      out[index] = await fn(items[index] as T)
    }
  }
  const workers = Math.min(limit, items.length)
  await Promise.all(Array.from({ length: workers }, worker))
  return out
}

export function createSessionPrsReader(opts: SessionPrsReaderOptions = {}): SessionPrsReader {
  const gh = opts.gh ?? defaultGh
  const now = opts.now ?? (() => Date.now())
  const ttl = opts.cacheTtlMs ?? SESSION_PRS_CACHE_TTL_MS
  const log = opts.log
  const cache = new Map<string, { signature: string; expiresAt: number; page: SessionPrsPage }>()
  const inFlight = new Map<string, { signature: string; promise: Promise<SessionPrsPage> }>()

  async function load(
    sessionId: string,
    refs: Array<{ repo: string; number: number; url: string }>,
  ): Promise<SessionPrsPage> {
    if (refs.length === 0) {
      return {
        sessionId,
        generatedAt: new Date(now()).toISOString(),
        prs: [],
        truncated: false,
        totalOpened: 0,
        partial: false,
      }
    }
    const enriched = refs.slice(0, SESSION_PRS_CAP)
    const truncated = refs.length > enriched.length
    const results = await mapLimit(enriched, SESSION_PRS_CONCURRENCY, async ref => {
      try {
        return await fetchPr(gh, ref)
      } catch (err) {
        const reason = reasonOf(err)
        log?.(`[session-prs] ${sessionId} ${ref.url}: ${reason}`)
        return fallbackEntry(ref, err)
      }
    })
    const failures = results.filter(r => r.error)
    const partial = failures.length > 0
    return {
      sessionId,
      generatedAt: new Date(now()).toISOString(),
      prs: results,
      truncated,
      totalOpened: refs.length,
      partial,
      ...(partial ? { reason: failures[0]!.error! } : {}),
    }
  }

  async function list(sessionId: string): Promise<SessionPrsPage> {
    const refs = parsePrNodes(opts.getOpenedPrs?.(sessionId))
    const signature = refs.map(r => r.url).join("\n")
    const at = now()
    const cached = cache.get(sessionId)
    if (cached && cached.signature === signature && at < cached.expiresAt) return cached.page
    const pending = inFlight.get(sessionId)
    if (pending) {
      if (pending.signature === signature) return pending.promise
      await pending.promise.catch(() => undefined)
      return list(sessionId)
    }
    const entry = { signature } as { signature: string; promise: Promise<SessionPrsPage> }
    const promise = load(sessionId, refs)
      .then(page => {
        if (refs.length > 0) {
          cache.delete(sessionId)
          if (cache.size >= CACHE_CAP) {
            const oldest = cache.keys().next().value
            if (oldest !== undefined) cache.delete(oldest)
          }
          cache.set(sessionId, { signature, expiresAt: now() + ttl, page })
        }
        return page
      })
      .finally(() => {
        if (inFlight.get(sessionId) === entry) inFlight.delete(sessionId)
      })
    entry.promise = promise
    inFlight.set(sessionId, entry)
    return promise
  }

  return { list }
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
      truncated: false,
      totalOpened: 0,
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
