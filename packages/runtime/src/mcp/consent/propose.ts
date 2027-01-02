/**
 * `POST /mcps/imports/propose`: ask the owner about an MCP import, on the exact content that a card shows.
 *
 *   { url | command + args, alias?, transport?, allowTools?, envNames?, headerNames?, readOnly? }
 *     ->  201 { requestId, contentHash, cardSentTo }
 *
 * It opens one personal approval request and does nothing else: nothing is launched or contacted, and
 * `imported-mcps.json` is read (for the aliases) and never written. Approving the card adds nothing yet:
 * there is no commit step. Off unless `approvals.mcpImportProposals` is true.
 *
 * Who may ask: the operator (operator proof) or a daemon session (session token), as
 * `currentCallerProof()` judges them (AIP-46). A claimed session id, a daemon bearer alone, a paired
 * device, an app or an anonymous call is refused before anything is opened or hashed. The card and the
 * log say which of the two asked.
 *
 * An alias already used by an import is refused here. The commit step has to check it again.
 *
 * Waiting proposals are counted apart: 5 for the operator; 4 for all sessions together, 2 for one.
 * So are the cards sent over an hour, whatever became of them: 10 for the operator; 8 for all sessions
 * together, 4 for one. That count is read from the approval records, so a restart does not reset it.
 * A session cannot propose a content again for {@link MCP_IMPORT_REFUSED_DELAY_MS} after it was refused.
 * That memory is held in the process and bounded: a daemon restart clears it.
 *
 * Contract for the commit step: the tools of the server and each tool's read-only mention are listed
 * AGAIN from the server at commit time. They are never taken from the proposal, nor from what the owner
 * approved: the approved list is what the fresh answer is compared against, not what gets written. If the
 * server's answer differs from the approved list, nothing is written. With `readOnly`, the allow list
 * saved is the intersection of the tools the server declares read-only at commit time and the approved
 * ones. Do not "optimise" this into a copy of the request.
 */

import type { IncomingMessage, ServerResponse } from "node:http"

import type { ApprovalsEngine } from "../../approvals/engine.js"
import { errorStatus } from "../../approvals/error-status.js"
import { MCP_IMPORT_KIND, mintMcpImportMark } from "../../approvals/mcp-import-kind.js"
import { newOperationId } from "../../approvals/request-intake/operation-id.js"
import { ApprovalError, type ApprovalRequester } from "../../approvals/types.js"
import { loadConfig, type AgentprotoConfig } from "../../config/config.js"
import { currentCallerProof } from "../../operator-proof/context.js"
import { readBoundedJson } from "../../http/http-request-body.js"
import { loadImportedMcps } from "../imports.js"
import { importCardText, MCP_IMPORT_CARD_MAX, renderImportCard } from "./card.js"
import { canonicalImportContent, importContentHash, ProposalRefused, serialiseImportContent } from "./content.js"

export const MCP_IMPORT_PROPOSE_PATH = "/mcps/imports/propose"
export const MCP_IMPORT_TTL_MS = 10 * 60_000
const BODY_MAX = 16_384
/** How long a refused content stays closed to the session that proposed it: the lifetime of a card. */
export const MCP_IMPORT_REFUSED_DELAY_MS = MCP_IMPORT_TTL_MS
const MAX_PENDING_OPERATOR = 5
const MAX_PENDING_SESSIONS = 4
const MAX_PENDING_PER_SESSION = 2
const MAX_REMEMBERED = 256
/**
 * Cards sent per {@link MCP_IMPORT_CARD_WINDOW_MS}. The numbers are choices, not measurements. A card whose send
 * failed still counts: what is counted is each proposal that set out to send one.
 */
export const MCP_IMPORT_CARD_WINDOW_MS = 60 * 60_000
const CARDS_OPERATOR = 10
const CARDS_SESSIONS = 8
const CARDS_PER_SESSION = 4
const CHANNEL = "telegram"

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}

/** The chat the card goes to, when the one declared owner can tap it there. */
function cardChat(config: AgentprotoConfig, engine: ApprovalsEngine): string | undefined {
  const approvals = config.approvals
  const owners = [...new Set((approvals?.humanTelegramIds ?? []).filter(id => /^\d+$/.test(id)))]
  const [owner] = owners
  if (owners.length !== 1 || owner === undefined || !engine.isOwnerDecision(CHANNEL, owner)) return undefined
  if (approvals?.telegramApprovalCards !== true || !approvals.permissionTelegramUserIds?.map(String).includes(owner)) return undefined
  const route = config.reach?.routes?.owner
  if (route?.length && !route.some(entry => entry.kind === CHANNEL)) return undefined
  return approvals.permissionTelegramChatId || undefined
}

interface Bounds {
  operator: number
  sessions: number
  perSession: number
}
const PENDING: Bounds = { operator: MAX_PENDING_OPERATOR, sessions: MAX_PENDING_SESSIONS, perSession: MAX_PENDING_PER_SESSION }
const CARDS: Bounds = { operator: CARDS_OPERATOR, sessions: CARDS_SESSIONS, perSession: CARDS_PER_SESSION }

/** Is the requester's share of these proposals used up? The operator and the sessions are counted apart. */
function isFull(askers: readonly ApprovalRequester[], requester: ApprovalRequester, bounds: Bounds): boolean {
  const sessions = askers.flatMap(by => ("sessionId" in by ? [by.sessionId] : []))
  if (!("sessionId" in requester)) return askers.length - sessions.length >= bounds.operator
  return sessions.length >= bounds.sessions || sessions.filter(id => id === requester.sessionId).length >= bounds.perSession
}

/** What sessions proposed, by request id, oldest first: enough to recognise a content that was refused. */
const proposedBySessions = new Map<string, { sessionId: string; contentHash: string }>()

/** How long until this session may propose this content again; 0 when it may now. Forgets what no longer counts. */
function refusedFor(engine: ApprovalsEngine, sessionId: string, contentHash: string): number {
  let wait = 0
  for (const [requestId, proposed] of proposedBySessions) {
    const record = engine.get(requestId)
    const left = record?.status === "denied" && record.decision ? Date.parse(record.decision.decidedAt) + MCP_IMPORT_REFUSED_DELAY_MS - Date.now() : 0
    if (record?.status !== "pending" && left <= 0) proposedBySessions.delete(requestId)
    else if (proposed.sessionId === sessionId && proposed.contentHash === contentHash) wait = Math.max(wait, left)
  }
  return wait
}

function remember(requestId: string, sessionId: string, contentHash: string): void {
  proposedBySessions.set(requestId, { sessionId, contentHash })
  if (proposedBySessions.size > MAX_REMEMBERED) proposedBySessions.delete(proposedBySessions.keys().next().value!)
}

const unverified = (): never => {
  throw new ProposalRefused("verified_caller_required", "a proposal comes from the operator (operator proof) or from a daemon session (session token)", 403)
}

interface Asker {
  requester: ApprovalRequester
  /** Said on the card and in the log. Daemon-written: no caller text. */
  words: string
}

/** The body and who sent it. An operator proof is bound to the body, so it is judged once the body was read; nobody else's body is read. */
async function readFromVerifiedCaller(req: IncomingMessage): Promise<{ body: unknown; asker: Asker }> {
  const early = currentCallerProof()
  if (early?.kind !== "operator" && early?.kind !== "session" && !(early?.kind === "invalid" && early.of === "operator-proof")) return unverified()
  const read = await readBoundedJson(req, BODY_MAX).then(
    value => ({ value }),
    () => undefined,
  )
  const proof = currentCallerProof()
  const asker: Asker | undefined =
    proof?.kind === "operator"
      ? { requester: { operator: true }, words: "the operator of this daemon" }
      : proof?.kind === "session"
        ? { requester: { sessionId: proof.sessionId }, words: `an agent session of this daemon (${proof.sessionId})` }
        : undefined
  if (!asker) return unverified()
  if (read === undefined) throw new ProposalRefused("invalid_input", "the body is not readable JSON of a reasonable size")
  return { body: read.value, asker }
}

export async function handleImportPropose(req: IncomingMessage, res: ServerResponse, engine: ApprovalsEngine | undefined): Promise<void> {
  try {
    const config = await loadConfig()
    if (config.approvals?.mcpImportProposals !== true) {
      throw new ProposalRefused("mcp_import_proposals_disabled", "MCP import proposals are off (approvals.mcpImportProposals)", 403)
    }
    const { body, asker } = await readFromVerifiedCaller(req)
    const chatId = engine ? cardChat(config, engine) : undefined
    if (!engine || chatId === undefined) {
      throw new ProposalRefused(
        "card_unavailable",
        "no card can be sent to the owner: it needs exactly one approvals.humanTelegramIds, native Telegram approval cards, and that id in approvals.permissionTelegramUserIds",
        409,
      )
    }
    const content = await canonicalImportContent(body)
    const card = renderImportCard(content, asker.words)
    if (importCardText(card).length > MCP_IMPORT_CARD_MAX) {
      throw new ProposalRefused("content_too_large", "the content does not fit entirely on one card: nothing is shown cut, so nothing is asked", 422)
    }
    const serialised = serialiseImportContent(content)
    const contentHash = importContentHash(serialised)
    const { imports } = await loadImportedMcps()
    const alias = content.alias.toLowerCase()
    if (imports.some(entry => entry.alias.toLowerCase() === alias)) {
      throw new ProposalRefused("alias_taken", "an import already uses this alias: a proposal never replaces one", 409)
    }
    // No `await` between these checks and the opening.
    const session = "sessionId" in asker.requester ? asker.requester.sessionId : undefined
    const wait = session === undefined ? 0 : refusedFor(engine, session, contentHash)
    if (wait > 0) {
      throw new ProposalRefused("recently_refused", `the owner refused this content: this session can propose it again in ${Math.ceil(wait / 60_000)} min`, 429)
    }
    const proposals = engine.list().filter(r => r.kind === MCP_IMPORT_KIND)
    if (isFull(proposals.filter(r => r.status === "pending").map(r => r.requestedBy), asker.requester, PENDING)) {
      throw new ProposalRefused("too_many_pending", "too many proposals are already waiting for an answer", 429)
    }
    const since = Date.now() - MCP_IMPORT_CARD_WINDOW_MS
    if (isFull(proposals.filter(r => Date.parse(r.requestedAt) > since).map(r => r.requestedBy), asker.requester, CARDS)) {
      throw new ProposalRefused("too_many_cards", "too many cards were sent in the last hour: try again later", 429)
    }
    const { record } = engine.openRequest(
      {
        kind: MCP_IMPORT_KIND,
        mcpImportMark: mintMcpImportMark(),
        title: "Add an MCP server?",
        preview: { act: card.act, block: card.block },
        payload: { version: content.v, canonical: serialised, contentHash },
        facts: { attested: true, source: { type: "host", id: "mcp-import", verified: true }, category: "authority", control: "host" },
        intake: { operationId: newOperationId(), personal: true },
        channels: [CHANNEL],
        expiresAt: new Date(Date.now() + MCP_IMPORT_TTL_MS).toISOString(),
      },
      asker.requester,
    )
    if (session !== undefined) remember(record.id, session, contentHash)
    console.warn(`[mcp-import] proposal ${record.id} opened, asked by ${asker.words}, content ${contentHash}`)
    send(res, 201, { requestId: record.id, contentHash, cardSentTo: chatId })
  } catch (err) {
    if (err instanceof ProposalRefused) return send(res, err.status, { error: err.code, message: err.message })
    if (err instanceof ApprovalError) return send(res, errorStatus(err.code), { error: err.code, message: err.message })
    // Never the cause: it could quote what was sent.
    send(res, 500, { error: "propose_failed", message: "the proposal could not be opened" })
  }
}
