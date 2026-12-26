/**
 * Counts which apps' pages call which app, to prepare `ui.crossApp`. It only notes; nothing is refused or changed.
 *
 * A browser sends the page's address in `Referer` on a same-origin request, so the app a page belongs to is read from its path. Four cases:
 * `same` (the page calls its own app), `other` (it calls another app), `unknown` (no `Referer`, an unreadable one, or one that names no known app),
 * `non-browser` (neither `Referer` nor `Origin`). What is kept: two ids of installed or built-in apps, a number, the first and the last date. An id
 * read from a `Referer` that is not a known app is `unknown` and is never written. No tool, argument, address or session is read or kept.
 *
 * The counts live in memory and are written to one file, in batches and rarely, never on the path of a response; a write or read that fails changes
 * nothing for the call (the counts wait for the next write). A request is noted once it is answered. Only the refusal between apps (`cross_app_refused`) is counted among the refusals: a 401, or a 403 for want of an operator's or a device's proof, is not, on purpose. With no file (a gateway that does not persist), the counts stay in memory and nothing is written. The `Referer` can be hidden by a page, so this finds what would break; it does not defend.
 */

import type { IncomingMessage } from "node:http"
import type { ServerResponse } from "node:http"
import { existsSync } from "node:fs"
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

import { resolveInstalledAppId } from "@agentproto/apps"

import { resolvePublicBase } from "../public-origins.js"
import { resolveBuiltinPanelUi } from "./builtin-apps.js"

export type PageCallKind = "same" | "other" | "unknown" | "non-browser"

export interface PageCallRow {
  kind: PageCallKind
  /** The calling app: absent for `unknown` and `non-browser`. */
  from?: string
  to: string
  count: number
  first: string
  last: string
}

export interface PageCallReport {
  version: 1
  /** When counting began (the first note ever written). */
  since: string
  rows: PageCallRow[]
  /** Calls that fit no row: too many pairs, or a target that is not a known app. */
  dropped: number
  /** Set when the file found was unreadable as a counts file: it was put aside at this path and counting began again. */
  setAside?: string
  /** Set by a read that found the file unreadable as a counts file, before any write put it aside: the numbers are only those not yet written. */
  corruptFile?: true
  /** Totals by case, so an empty list can be told from a counter that never ran. */
  totals: Record<PageCallKind, number>
}

export interface PageCallCounterDeps {
  /** Where the counts are kept. Absent: memory only, nothing is written. */
  file?: string
  /** An installed or built-in app (after the renamed-app mapping). */
  isKnownApp: (appId: string) => boolean
  /** The app as served: maps an old id to the installed one. */
  canonical?: (appId: string) => string
  now?: () => number
  /** Wait before a batch is written. Default 60 s. */
  flushMs?: number
  /** Most distinct rows kept. Default 256. */
  maxRows?: number
  /** Test seam: no timer is armed. */
  manual?: boolean
}

export interface PageCallCounter {
  /** Notes a request when it is one of the doors a page calls an app through; returns nothing and never throws. */
  note(req: IncomingMessage, path: string): void
  /** The counts written so far plus those waiting to be written. */
  read(): Promise<PageCallReport>
  /** Writes what is waiting now (a test seam and the shutdown path). Never throws. */
  flush(): Promise<void>
}

const DOORS: ReadonlyArray<{ re: RegExp; method: string }> = [
  { re: /^\/apps\/(.+)\/tool-call$/, method: "POST" },
  { re: /^\/apps\/(.+)\/link-auth$/, method: "POST" },
  { re: /^\/apps\/(.+?)\/open\/telegram\/(?:exchange|key)$/, method: "POST" },
  { re: /^\/apps\/(.+)\/external-blob$/, method: "GET" },
]
const emptyTotals = (): Record<PageCallKind, number> => ({ same: 0, other: 0, unknown: 0, "non-browser": 0 })
const keyOf = (r: { kind: PageCallKind; from?: string; to: string }): string => `${r.kind}|${r.from ?? ""}|${r.to}`

/**
 * The path prefixes a page of this daemon may have, by host: none on the host the request was addressed to, and the public base's own prefix
 * (`resolvePublicBase(...).pathPrefix`) on the public host (a tunnel or proxy changes `Host` and may mount the daemon under a path).
 */
function prefixesOf(req: IncomingMessage, refererHost: string): string[] {
  const out: string[] = []
  if ((req.headers.host ?? "").toLowerCase() === refererHost) out.push("")
  try {
    const base = resolvePublicBase(req.headers)
    if (new URL(base.origin).host.toLowerCase() === refererHost && !out.includes(base.pathPrefix)) out.push(base.pathPrefix)
  } catch { /* `Host` alone */ }
  return out
}

/** Whether a request is refused the counts: an app (it carries the app call token) that is not a proved session. Without the token it is the operator's. */
export function pageCallsRefused(who: { appCallToken?: string | undefined; credentialSessionId?: string | undefined }): boolean {
  return who.appCallToken !== undefined && who.credentialSessionId === undefined
}

const PAGE_SEGMENTS = new Set(["ui", "icons", "manifest.webmanifest"])

/** The ids a page path may name, longest first: `/apps/@acme/ui/ui` is the app `@acme/ui` or the app `@acme`, and the longest known one wins. */
function pageAppCandidates(pathname: string): string[] {
  if (!pathname.startsWith("/apps/")) return []
  const segments = pathname.slice("/apps/".length).split("/")
  const out: string[] = []
  for (let i = segments.length - 1; i >= 1; i--) if (PAGE_SEGMENTS.has(segments[i]!)) out.push(segments.slice(0, i).join("/"))
  return out
}

const KINDS = new Set<string>(["same", "other", "unknown", "non-browser"])
const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0
const isRow = (r: unknown): r is PageCallRow => {
  const o = r as Record<string, unknown> | null
  return typeof o === "object" && o !== null && typeof o.kind === "string" && KINDS.has(o.kind) && typeof o.to === "string"
    && (o.from === undefined || typeof o.from === "string") && isCount(o.count) && typeof o.first === "string" && typeof o.last === "string"
}

type DiskState = { state: "absent" } | { state: "ok"; report: PageCallReport } | { state: "corrupt" } | { state: "error" }

function decode(id: string): string | undefined {
  try { return decodeURIComponent(id) } catch { return undefined }
}

export function createPageCallCounter(deps: PageCallCounterDeps): PageCallCounter {
  const now = deps.now ?? Date.now
  const maxRows = deps.maxRows ?? 256
  const canonical = deps.canonical ?? (id => id)
  const pending = new Map<string, PageCallRow>()
  let pendingDropped = 0
  let setAside: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let chain: Promise<void> = Promise.resolve()

  const callerOf = (req: IncomingMessage): { kind: "app"; app: string } | { kind: "unknown" } | { kind: "non-browser" } => {
    const referer = req.headers.referer
    const origin = req.headers.origin
    if (typeof referer !== "string" || referer === "") {
      return typeof origin === "string" && origin !== "" ? { kind: "unknown" } : { kind: "non-browser" }
    }
    try {
      const url = new URL(referer)
      // A page of another site, or of another host, is not a page of this daemon.
      for (const prefix of prefixesOf(req, url.host.toLowerCase())) {
        if (prefix !== "" && !url.pathname.startsWith(`${prefix}/`)) continue
        for (const raw of pageAppCandidates(prefix === "" ? url.pathname : url.pathname.slice(prefix.length))) {
          const id = decode(raw)
          const app = id === undefined ? undefined : canonical(id)
          if (app !== undefined && deps.isKnownApp(app)) return { kind: "app", app }
        }
      }
      return { kind: "unknown" }
    } catch {
      return { kind: "unknown" }
    }
  }

  function targetOf(req: IncomingMessage, path: string): string | undefined {
    for (const door of DOORS) {
      if (req.method !== door.method) continue
      const m = door.re.exec(path)
      if (!m) continue
      let id = decode(m[1]!)
      if (id === undefined) return undefined
      // A page's call to another app names it in the query of its own route: the app called is the one named.
      if (door.re === DOORS[0]!.re) {
        try {
          const named = new URL(req.url ?? "", "http://daemon.invalid").searchParams.get("crossApp")
          if (named !== null && named !== "") id = named
        } catch { /* the route's own app stays the target */ }
      }
      return canonical(id)
    }
    return undefined
  }

  const arm = (): void => {
    if (deps.manual === true || timer !== undefined) return
    timer = setTimeout(() => { timer = undefined; void flush() }, deps.flushMs ?? 60_000)
    timer.unref?.()
  }

  function note(req: IncomingMessage, path: string): void {
    try {
      const to = targetOf(req, path)
      if (to === undefined) return
      if (!deps.isKnownApp(to)) { pendingDropped += 1; arm(); return }
      const who = callerOf(req)
      const kind: PageCallKind = who.kind === "app" ? (who.app === to ? "same" : "other") : who.kind
      const row = { kind, ...(who.kind === "app" ? { from: who.app } : {}), to }
      const key = keyOf(row)
      const at = new Date(now()).toISOString()
      const have = pending.get(key)
      if (have) { have.count += 1; have.last = at }
      else if (pending.size >= maxRows) pendingDropped += 1
      else pending.set(key, { ...row, count: 1, first: at, last: at })
      arm()
    } catch { /* counting never changes a call */ }
  }

  async function readDisk(): Promise<DiskState> {
    if (deps.file === undefined) return { state: "absent" }
    let text: string
    try {
      text = await readFile(deps.file, "utf8")
    } catch (err) {
      // No file: counting begins. Any other failure (rights, a read that failed this time) says nothing about the history: it is not replaced.
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent" } : { state: "error" }
    }
    try {
      const raw = JSON.parse(text) as Partial<PageCallReport>
      if (raw.version !== 1 || typeof raw.since !== "string" || !isCount(raw.dropped) || !Array.isArray(raw.rows) || !raw.rows.every(isRow) || (raw.setAside !== undefined && typeof raw.setAside !== "string")) return { state: "corrupt" }
      return { state: "ok", report: raw as PageCallReport }
    } catch {
      return { state: "corrupt" }
    }
  }

  /** A file that is not a counts file is kept aside (never overwritten) and counting begins again. */
  async function setAsideFile(): Promise<void> {
    // Never over a file already put aside: a dated name, and the five latest kept.
    const file = deps.file!
    let at = now()
    let to = `${file}.corrupt.${at}`
    while (existsSync(to)) to = `${file}.corrupt.${++at}`
    await rename(file, to)
    setAside = to
    const base = `${basename(file)}.corrupt.`
    const old = (await readdir(dirname(file))).filter(n => n.startsWith(base)).sort((a, b) => Number(a.slice(base.length)) - Number(b.slice(base.length)))
    for (const n of old.slice(0, Math.max(0, old.length - 5))) await rm(join(dirname(file), n), { force: true }).catch(() => undefined)
  }

  function merged(disk: PageCallReport | undefined, waiting: ReadonlyMap<string, PageCallRow> = pending, waitingDropped: number = pendingDropped): PageCallReport {
    const rows = new Map<string, PageCallRow>((disk?.rows ?? []).map(r => [keyOf(r), { ...r }]))
    let dropped = disk?.dropped ?? 0
    for (const [key, p] of waiting) {
      const have = rows.get(key)
      if (have) { have.count += p.count; have.last = p.last; if (p.first < have.first) have.first = p.first }
      else if (rows.size >= maxRows) dropped += p.count
      else rows.set(key, { ...p })
    }
    dropped += waitingDropped
    const list = [...rows.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)))
    const totals = emptyTotals()
    for (const r of list) totals[r.kind] += r.count
    const since = disk?.since ?? [...waiting.values()].map(r => r.first).sort()[0] ?? new Date(now()).toISOString()
    const aside = setAside ?? disk?.setAside
    return { version: 1, since, rows: list, dropped, totals, ...(aside !== undefined ? { setAside: aside } : {}) }
  }

  function flush(): Promise<void> {
    chain = chain.then(async () => {
      if (deps.file === undefined || (pending.size === 0 && pendingDropped === 0)) return
      // What is waiting is taken out before anything is awaited: a call noted during the write waits for the next one, and is not lost or counted twice.
      const taken = new Map(pending); const takenDropped = pendingDropped
      pending.clear(); pendingDropped = 0
      const tmp = `${deps.file}.tmp.${process.pid}`
      try {
        let disk = await readDisk()
        if (disk.state === "error") throw new Error("the counts file cannot be read now")
        if (disk.state === "corrupt") { await setAsideFile(); disk = { state: "absent" } }
        const report = merged(disk.state === "ok" ? disk.report : undefined, taken, takenDropped)
        await mkdir(dirname(deps.file), { recursive: true })
        await writeFile(tmp, JSON.stringify(report, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
        await chmod(tmp, 0o600)
        await rename(tmp, deps.file)
      } catch {
        // Nothing was written: what was taken goes back with what came in meanwhile, for the next write.
        for (const [key, t] of taken) {
          const have = pending.get(key)
          if (have) { have.count += t.count; if (t.first < have.first) have.first = t.first; if (t.last > have.last) have.last = t.last }
          else pending.set(key, t)
        }
        pendingDropped += takenDropped
        await rm(tmp, { force: true }).catch(() => undefined)
        arm()
      }
    })
    return chain
  }

  return {
    note,
    flush,
    read: async () => {
      await chain.catch(() => undefined)
      const disk = await readDisk()
      // A file that cannot be read now is not read as no history: the reader is told so.
      if (disk.state === "error") throw new Error("the counts file cannot be read")
      return { ...merged(disk.state === "ok" ? disk.report : undefined), ...(disk.state === "corrupt" ? { corruptFile: true as const } : {}) }
    },
  }
}

/** The apps the daemon knows: those the registry holds and the built-in panels. */
export interface PageCallRegistry { getApp(appId: string): unknown }

/** One gateway's counter: it knows the apps of that gateway's registry and keeps its counts in that gateway's file (none: memory only). */
export function pageCallCounterFor(registry: PageCallRegistry, file: string | undefined): PageCallCounter {
  return createPageCallCounter({
    ...(file !== undefined ? { file } : {}),
    isKnownApp: id => registry.getApp(id) !== undefined || resolveBuiltinPanelUi(id, "http://daemon.invalid") !== undefined,
    canonical: id => resolveInstalledAppId(registry as never, id) ?? id,
  })
}

/** Responses refused between apps (`cross_app_refused`): the only refusals that are counted, since they are what `ui.crossApp` is about. A refusal for want of an operator's or a device's proof is not, on purpose. */
const refusedByRule = new WeakSet<ServerResponse>()
export const markRefusedByRule = (res: ServerResponse): void => { refusedByRule.add(res) }

/**
 * The single call the server makes on `/apps/...` requests: it notes the request once it is answered, unless it was refused for want of proof
 * (a 401, or a 403 that is not a refusal between apps), and always answers `true`.
 */
export function countPageCall(req: IncomingMessage, res: ServerResponse, path: string, counter: PageCallCounter | undefined): true {
  try {
    if (counter !== undefined) {
      res.once("finish", () => {
        if (res.statusCode === 401 || (res.statusCode === 403 && !refusedByRule.has(res))) return
        counter.note(req, path)
      })
    }
  } catch { /* counting never changes a call */ }
  return true
}
