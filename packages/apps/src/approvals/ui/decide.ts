/**
 * Deciding one request from the page a card opened, and saying plainly when it cannot.
 *
 * The page opened inside Telegram holds one thing nobody else has: the signed proof of whoever is looking (`initData`, presented
 * in a request body, never in the address). Everything else it needs comes from the daemon: the act, its hash, and a session
 * bound to both. This keeps the three steps where they belong — the proof is presented once, the session stays in memory of the
 * closure (no storage, no address, no reload survival), and a decision always names the hash of the act it comes after.
 *
 * Somebody outside Telegram, or after the session is gone, is told they cannot decide here and where the request can be
 * answered — never shown a button that would fail.
 */

export type DecideOutcome =
  /** No signed proof: this is not a page opened from the card's chat. */
  | { kind: "no-proof" }
  /** The daemon accepted the proof: the act, its hash, the request itself, and a session to read and decide it. */
  | { kind: "ready"; viewedPayloadHash: string; record: unknown }
  /** The daemon refused, and said only that: the page repeats it and offers no button. */
  | { kind: "refused"; message: string }
  /** The decision went through; `text` says what was recorded. */
  | { kind: "decided"; text: string; record: unknown }

export interface DecideReply {
  status: number
  body: unknown
}

export interface DeciderDeps {
  approvalId: string
  /** The signed `initData` of the Mini App, when the page is opened inside Telegram. */
  initData: string | undefined
  /** The value the card's own button carried (`k` in this page's address): which request this is. */
  pageKey: string | undefined
  /** `POST /apps/:appId/link-auth` with the page form of the body. */
  exchange(body: { approvalId: string; initData: string; pageKey: string }): Promise<DecideReply>
  /** `POST /approvals/:id/decision/telegram`, with the session this page was given. */
  decide(body: { decision: "approve" | "deny"; viewedPayloadHash: string }, token: string): Promise<DecideReply>
}

export interface Decider {
  exchange(): Promise<DecideOutcome>
  decide(answer: "approve" | "deny"): Promise<DecideOutcome>
}

const messageOf = (body: unknown): string | undefined => {
  if (body === null || typeof body !== "object") return undefined
  const message = (body as Record<string, unknown>).message
  return typeof message === "string" && message.trim() !== "" ? message : undefined
}

const hashOf = (body: unknown): string | undefined => {
  if (body === null || typeof body !== "object") return undefined
  const act = (body as Record<string, unknown>).act
  if (act === null || typeof act !== "object") return undefined
  const hash = (act as Record<string, unknown>).payloadHash
  return typeof hash === "string" && hash !== "" ? hash : undefined
}

/** The request the daemon handed back with the act: what this page shows, instead of a second read the tunnel would refuse. */
const recordOf = (body: unknown): unknown => {
  if (body === null || typeof body !== "object") return undefined
  const act = (body as Record<string, unknown>).act
  return act === null || typeof act !== "object" ? undefined : (act as Record<string, unknown>).record
}

const tokenOf = (body: unknown): string | undefined => {
  if (body === null || typeof body !== "object") return undefined
  const token = (body as Record<string, unknown>).token
  return typeof token === "string" && token !== "" ? token : undefined
}

export function createDecider(deps: DeciderDeps): Decider {
  // The session lives here and nowhere else: not in the address, not in storage, gone on reload.
  let session: { token: string; viewedPayloadHash: string } | undefined

  return {
    async exchange() {
      if (deps.initData === undefined || deps.initData === "") return { kind: "no-proof" }
      // No value from the card, no exchange: the proof says who is looking, never which request.
      if (deps.pageKey === undefined || deps.pageKey === "") return { kind: "no-proof" }
      const reply = await deps.exchange({ approvalId: deps.approvalId, initData: deps.initData, pageKey: deps.pageKey }).catch(() => undefined)
      // 400: this daemon does not open the page's door at all (the setting is off). The page reads, exactly as before, and says
      // nothing about answering elsewhere: there is no elsewhere where this daemon accepts an answer.
      if (reply?.status === 400) return { kind: "no-proof" }
      const refused = { kind: "refused" as const, message: messageOf(reply?.body) ?? "This request cannot be opened here." }
      if (reply === undefined || reply.status !== 200) return refused
      const token = tokenOf(reply.body)
      const viewedPayloadHash = hashOf(reply.body)
      // Half an answer opens nothing: a session without the act it was bound to could not decide honestly.
      if (token === undefined || viewedPayloadHash === undefined) return refused
      session = { token, viewedPayloadHash }
      // The request handed back must be the one asked for, and hold the very act the session is bound to.
      const record = recordOf(reply.body) as { id?: unknown; payloadHash?: unknown } | null | undefined
      const whole = record?.id === deps.approvalId && record.payloadHash === viewedPayloadHash
      return { kind: "ready", viewedPayloadHash, record: whole ? record : undefined }
    },

    async decide(answer) {
      if (deps.initData === undefined || deps.initData === "") return { kind: "no-proof" }
      if (session === undefined) return { kind: "refused", message: "This page no longer holds its session: open it again from the card." }
      const reply = await deps
        .decide({ decision: answer, viewedPayloadHash: session.viewedPayloadHash }, session.token)
        .catch(() => undefined)
      if (reply === undefined) return { kind: "refused", message: "The daemon could not be reached: nothing was recorded." }
      if (reply.status === 200) {
        // One session, one decision: a second answer must come from a fresh exchange, never from a replay of this one.
        session = undefined
        return { kind: "decided", text: answer === "approve" ? "Approved." : "Refused.", record: reply.body }
      }
      // A session is spent by its use and by the act moving: either way, the page says so and goes back to the card.
      session = undefined
      if (reply.status === 403) {
        return {
          kind: "refused",
          message: messageOf(reply.body) ?? "This request could not be decided: open it again from the card.",
        }
      }
      return { kind: "refused", message: "The decision was not recorded. Try again from the card." }
    },
  }
}

/**
 * Whether this exchange answers the act the page is showing. The session is bound to a hash, and the page displays an act: they
 * have to be the same act, or the page would offer to decide something its reader never saw. No hash displayed, no answer.
 */
export function answersTheShownAct(out: DecideOutcome, shownPayloadHash: string | undefined): boolean {
  return out.kind === "ready" && shownPayloadHash !== undefined && out.viewedPayloadHash === shownPayloadHash
}

/** The signed proof a Telegram Mini App carries, and nothing else does: read off the page's own window, defensively. */
export function initDataOf(scope: unknown): string | undefined {
  if (scope === null || typeof scope !== "object") return undefined
  const telegram = (scope as Record<string, unknown>).Telegram
  if (telegram === null || typeof telegram !== "object") return undefined
  const webApp = (telegram as Record<string, unknown>).WebApp
  if (webApp === null || typeof webApp !== "object") return undefined
  const initData = (webApp as Record<string, unknown>).initData
  return typeof initData === "string" && initData !== "" ? initData : undefined
}

/**
 * The signed proof Telegram hands a Mini App it opens: the launch parameters ride in the address FRAGMENT (`#tgWebAppData=`), the
 * very place the daemon's own opening page reads them. That is one door fewer than a script fetched from elsewhere — nothing of
 * this page comes from any host but the daemon — and it is the way Telegram actually opens an inline button's Mini App.
 */
export function launchProofOf(hash: string): string | undefined {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash
  const value = new URLSearchParams(raw).get("tgWebAppData")
  return value !== null && value !== "" ? value : undefined
}

/**
 * The proof of whoever opened this page: the launch parameters Telegram handed it first, then the Mini App's own `initData` for a
 * client that fills it. Absent both, this page was opened in a browser and only reads.
 */
export function proofOf(scope: unknown, hash: string): string | undefined {
  return launchProofOf(hash) ?? initDataOf(scope)
}

/** The value the card's button carried, read off this page's own address. Absent: this page was not opened from a card. */
export function cardKeyOfSearch(search: string): string | undefined {
  const key = new URLSearchParams(search).get("k")
  return key !== null && /^[a-f0-9]{8,64}$/.test(key) ? key : undefined
}

/** The app this page is served by: the id in `/apps/<id>/ui`, wherever the daemon put it. Absent for any other address. */
export function appIdOfPath(pathname: string): string | undefined {
  const match = /\/apps\/([^/]+)\/ui(?:\/|$)/.exec(pathname)
  if (match?.[1] === undefined || match[1] === "") return undefined
  try {
    return decodeURIComponent(match[1])
  } catch {
    return undefined
  }
}
