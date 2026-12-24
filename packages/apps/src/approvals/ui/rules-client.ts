/**
 * How the Rules tab reads the daemon with its grant. No DOM: the fetch is handed in, so every rule here has a test.
 *
 *   - The code (taken from the address, once) rides on the FIRST read of the rules and is dropped at once; the token the answer brings is kept
 *     in this closure and nowhere else. No storage, no cookie, nothing in an address: a reload loses it, and the page says so.
 *   - Reads are made one after the other. The preview waits for the rules read that may carry the code, so it always finds the token.
 *   - A refusal ends the grant: the token is dropped, and every later read says why without asking the daemon again.
 */
import { readDraftAnswer, readRequestAnswer, readState, type DraftPage, type PanelState, type RequestPage } from "./draft-read.js"
import { readPreview, readRules, type PreviewPage, type RulesPage } from "./rules-read.js"

export const GRANT_CODE_HEADER = "x-approvals-code"
export const GRANT_HEADER = "x-approvals-grant"
export const GRANT_TTL_HEADER = "x-approvals-grant-ttl"

export type Problem =
  /** No code and no token: the tab was not opened with the command. */
  | "required"
  | "code-used" | "code-expired" | "code-invalid"
  | "ended" | "invalid"
  /** The daemon does not know these reads. */
  | "old"
  /** A read made with the token failed (network, server): the token is still held, a new read may work. */
  | "error"
  /** The read that carried the code failed: the code is spent and no token came back. */
  | "code-lost"
  /** The daemon answered something this page could not read. */
  | "unreadable"
  /** The preview was refused for what was typed; `message` says what. */
  | "bad-input"
  /** The daemon refused a draft call and said why (`code`, `message`): nothing changed. Never a reason to end the grant. */
  | "refused"

export type Result<T> = { ok: true; page: T } | { ok: false; problem: Problem; message?: string; code?: string }

/** The most a draft answer may weigh before it is read at all (the block of a draft is at most 256 KiB, and shown pretty-printed). */
export const DRAFT_ANSWER_MAX = 600 * 1024
const DRAFT_PATH = "/approvals/rules/draft"

const BY_ERROR: Record<string, Problem> = {
  grant_required: "required", grant_code_used: "code-used", grant_code_expired: "code-expired", grant_code_invalid: "code-invalid", grant_expired: "ended", grant_invalid: "invalid",
}

/** The code in an address fragment (`#code=…`), or undefined. */
export function codeOf(hash: string): string | undefined {
  const code = new URLSearchParams(hash.replace(/^#/, "")).get("code")
  return code !== null && code !== "" && code.length <= 200 ? code : undefined
}

/** Takes the code out of the address and erases the fragment, before anything else is done with it. */
export function takeCode(loc: { hash: string; pathname: string; search: string }, history: { replaceState(data: unknown, unused: string, url: string): void }): string | undefined {
  const code = codeOf(loc.hash)
  if (loc.hash !== "") history.replaceState(null, "", `${loc.pathname}${loc.search}`)
  return code
}

export interface RulesClient {
  /** True once a token is held and has not ended. */
  granted(): boolean
  /** The code was taken from the address and has not been presented yet. */
  hasCode(): boolean
  rules(): Promise<Result<RulesPage>>
  preview(q: { agent: string; target: string; category?: string }): Promise<Result<PreviewPage>>
  /** Where the draft and its request stand for this grant. */
  draftState(): Promise<Result<PanelState>>
  /** Prepares a draft from a gesture. Writes nothing, anywhere. */
  prepare(gesture: unknown): Promise<Result<DraftPage>>
  /** Sends the draft to be confirmed on the phone or at the terminal. Writes no rule. */
  send(): Promise<Result<RequestPage>>
  /** Cancels the request this grant sent. */
  cancel(): Promise<Result<RequestPage>>
}

export type FetchLike = (path: string, init: { headers: Record<string, string>; cache: "no-store"; method?: "POST"; body?: string }) => Promise<{ status: number; headers: { get(name: string): string | null }; json(): Promise<unknown> }>

export function createRulesClient(fetchImpl: FetchLike, code: string | undefined, now: () => number = Date.now): RulesClient {
  let pendingCode = code
  let token: string | undefined
  let expiresAt = 0
  /** Why the grant ended, said again on every later read. */
  let ended: Problem | undefined
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = chain.then(run, run)
    chain = next.catch(() => undefined)
    return next
  }
  const end = (problem: Problem): void => { token = undefined; pendingCode = undefined; ended = problem }

  async function call<T>(path: string, read: (body: unknown) => T | undefined, post?: { body?: string }): Promise<Result<T>> {
    const draftCall = path.startsWith(DRAFT_PATH)
    if (token !== undefined && now() >= expiresAt) end("ended")
    const headers: Record<string, string> = { accept: "application/json" }
    if (post?.body !== undefined) headers["content-type"] = "application/json"
    let presentedCode = false
    if (token !== undefined) headers[GRANT_HEADER] = token
    else if (pendingCode !== undefined && path === "/approvals/rules") {
      headers[GRANT_CODE_HEADER] = pendingCode
      // Spent by this presentation, whatever comes of it: it is never presented twice.
      pendingCode = undefined
      presentedCode = true
    } else return { ok: false, problem: ended ?? "required" }
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await fetchImpl(path, { headers, cache: "no-store", ...(post !== undefined ? { method: "POST" as const, ...(post.body !== undefined ? { body: post.body } : {}) } : {}) })
    } catch {
      if (presentedCode) { end("code-lost"); return { ok: false, problem: "code-lost" } }
      return { ok: false, problem: "error" }
    }
    let body: unknown
    const length = Number(res.headers.get("content-length"))
    if (draftCall && Number.isFinite(length) && length > DRAFT_ANSWER_MAX) return { ok: false, problem: "unreadable" }
    try { body = await res.json() } catch { body = undefined }
    // A draft call that the daemon refused for a reason of its own says which: the grant is untouched, and nothing was changed.
    const code = typeof (body as { error?: unknown } | undefined)?.error === "string" ? (body as { error: string }).error : ""
    if (draftCall && [400, 404, 409, 413, 429].includes(res.status) && /^[a-z_]{1,40}$/.test(code)) {
      const m = (body as { message?: unknown }).message
      return { ok: false, problem: "refused", code, ...(typeof m === "string" ? { message: m.slice(0, 400) } : {}) }
    }
    if (res.status === 403 || res.status === 401) {
      const err = typeof (body as { error?: unknown } | undefined)?.error === "string" ? (body as { error: string }).error : ""
      const problem = BY_ERROR[err] ?? "invalid"
      end(problem)
      return { ok: false, problem }
    }
    if (res.status === 404) {
      end("old")
      return { ok: false, problem: "old" }
    }
    if (res.status === 400) {
      // What carried the code is spent: the next read says the read failed, never that no code was given.
      if (presentedCode) end("code-lost")
      const m = (body as { message?: unknown } | undefined)?.message
      return { ok: false, problem: "bad-input", ...(typeof m === "string" ? { message: m.slice(0, 300) } : {}) }
    }
    if (res.status !== 200) {
      if (presentedCode) { end("code-lost"); return { ok: false, problem: "code-lost" } }
      return { ok: false, problem: "error" }
    }
    if (presentedCode) {
      const given = res.headers.get(GRANT_HEADER)
      const ttl = Number(res.headers.get(GRANT_TTL_HEADER))
      if (given === null || given === "") { end("code-lost"); return { ok: false, problem: "code-lost" } }
      token = given
      expiresAt = now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : 900) * 1000
    }
    const page = read(body)
    return page === undefined ? { ok: false, problem: "unreadable" } : { ok: true, page }
  }

  return {
    granted: () => token !== undefined && now() < expiresAt,
    hasCode: () => pendingCode !== undefined,
    rules: () => serial(() => call("/approvals/rules", readRules)),
    preview: q => serial(() => {
      const params = new URLSearchParams({ agent: q.agent, target: q.target })
      if (q.category !== undefined && q.category !== "") params.set("category", q.category)
      return call(`/approvals/rules/preview?${params.toString()}`, readPreview)
    }),
    draftState: () => serial(() => call(DRAFT_PATH, readState)),
    prepare: gesture => serial(() => call(DRAFT_PATH, readDraftAnswer, { body: JSON.stringify(gesture) })),
    send: () => serial(() => call(`${DRAFT_PATH}/send`, readRequestAnswer, { body: "{}" })),
    cancel: () => serial(() => call(`${DRAFT_PATH}/cancel`, readRequestAnswer, { body: "{}" })),
  }
}
