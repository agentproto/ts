/**
 * `POST /mcps/imports/commit`: the second half of the consent route. A proposal only opens a personal
 * card and writes nothing; this consumes that one approval and writes one import.
 *
 *   { requestId }  ->  201 { importId, alias, contentHash, allowTools? }
 *
 * Off by the same key as the proposal (`approvals.mcpImportProposals`). Only the caller that proposed it
 * (the operator with the operator proof, or the very same daemon session) may commit it. The approval is
 * spent through the approvals engine (`consume`), never by a file; the owner's in-memory presence issued
 * by the engine must cover the record, so a clone, a body field, a header or a file cannot stand in for
 * the person.
 *
 * Before anything is written, every check is made again at commit time:
 *   - the approved content is read back from the record's pinned payload and its hash re-checked;
 *   - the named secret values are read from `agentproto/mcp-consent/<requestId>/<NAME>` only (never
 *     the daemon's environment, another request's namespace, or a literal), and a missing value or a
 *     value holding a `${NAME}` placeholder refuses the whole import;
 *   - a stdio command is a plain absolute path of at most 500 characters;
 *   - the tools and their read-only mention are listed again from the server. The fresh answer is
 *     compared against the approved list; a difference writes nothing and asks for a new card. The
 *     allow-list saved is derived from the fresh answer (filtered by the approved list and, when
 *     read-only was requested, by the tools the server declares read-only now), never copied from the
 *     request;
 *   - an alias collision is re-checked under the imports lock, and an existing import is never replaced.
 *
 * Nothing is written until all of this holds; a failed attempt spends the approval and leaves no import.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { isAbsolute, resolve as resolvePath } from "node:path"

import type { ApprovalsEngine } from "../../approvals/engine.js"
import { errorStatus } from "../../approvals/error-status.js"
import { MCP_IMPORT_KIND } from "../../approvals/mcp-import-kind.js"
import { isOwnerPresence, type OwnerPresence } from "../../approvals/owner-presence.js"
import { ApprovalError, type ApprovalRecord, type ApprovalRequester } from "../../approvals/types.js"
import { loadConfig, type AgentprotoConfig } from "../../config/config.js"
import { readBoundedJson } from "../../http/http-request-body.js"
import { currentCallerProof } from "../../operator-proof/context.js"
import { matchesAnyToolPattern } from "../../tools/tool-name-pattern.js"
import { openMcpClient, safeClose, type McpConnectionConfig } from "../client-pool.js"
import { getMcpCredentialDeps } from "../credential-deps.js"
import type { DiscoveredMcp } from "../discovery.js"
import {
  addImport,
  loadImportedMcps,
  saveImportedMcps,
  SECRET_REF_MARKER,
  withImportsLock,
  type ImportedMcpEntry,
  type ImportedMcpSecretRefs,
} from "../imports.js"
import { readOnlyAllowTools, type ListedTool } from "../library/read-only.js"
import {
  importContentHash,
  MCP_IMPORT_COMMAND_MAX,
  parseCanonicalImportContent,
  ProposalRefused,
  type McpImportContent,
} from "./content.js"
import { consentSecretRef, resolveConsentSecrets, type ConsentKeychainRead } from "./secret-source.js"

export const MCP_IMPORT_COMMIT_PATH = "/mcps/imports/commit"
const BODY_MAX = 4096
const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/
export const MCP_IMPORT_MAX_TOOL_PAGES = 50

export class ToolListTooLongError extends Error {
  readonly code = "tools_too_long" as const
}

export class ImportCommitRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message)
  }
}

function refuse(code: string, message: string, status = 400): never {
  throw new ImportCommitRefused(code, message, status)
}

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}

/** Test seams: the default wires the daemon's keychain and the real MCP client. */
export interface ImportCommitOptions {
  readConsentSecret?: ConsentKeychainRead
  listTools?: (config: McpConnectionConfig, label: string) => Promise<ListedTool[]>
}

const defaultReadConsentSecret = (): ConsentKeychainRead | undefined => {
  const resolve = getMcpCredentialDeps().resolveMcpSecret
  return resolve ? ref => resolve(ref) : undefined
}

async function defaultListTools(config: McpConnectionConfig, label: string): Promise<ListedTool[]> {
  const client = await openMcpClient(config, { label, programEnv: "declared" })
  try {
    const tools: ListedTool[] = []
    let cursor: string | undefined
    for (let page = 0; page < MCP_IMPORT_MAX_TOOL_PAGES; page++) {
      const result = await client.listTools(cursor !== undefined ? { cursor } : undefined)
      for (const tool of result.tools) {
        const hint = tool.annotations?.readOnlyHint
        tools.push({ name: tool.name, ...(typeof hint === "boolean" ? { readOnlyHint: hint } : {}) })
      }
      if (!result.nextCursor) return tools
      cursor = result.nextCursor
    }
    throw new ToolListTooLongError(
      `the server lists more than ${MCP_IMPORT_MAX_TOOL_PAGES} pages of tools: the list is too long to be approved`,
    )
  } finally {
    await safeClose(client)
  }
}

const unverified = (): never => {
  throw new ImportCommitRefused(
    "verified_caller_required",
    "a commit comes from the operator (operator proof) or from the daemon session that proposed it (session token)",
    403,
  )
}

interface Asker {
  requester: ApprovalRequester
  words: string
}

/** The body and who sent it. Unproven callers get nothing read. */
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
  if (read === undefined) refuse("invalid_input", "the body is not readable JSON of a reasonable size")
  return { body: read.value, asker }
}

/** Is this requester exactly the one that proposed (same operator, or the very same session)? */
function requestedByMatches(recorded: ApprovalRequester, requester: ApprovalRequester): boolean {
  if ("operator" in requester) return "operator" in recorded && recorded.operator === true
  if ("sessionId" in requester) return "sessionId" in recorded && recorded.sessionId === requester.sessionId
  return false
}

interface ApprovedPayload {
  content: McpImportContent
  contentHash: string
}

function readApprovedPayload(payload: unknown): ApprovedPayload {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    refuse("invalid_approval_payload", "the approval carries no readable payload", 409)
  }
  const p = payload as Record<string, unknown>
  if (typeof p.canonical !== "string" || typeof p.contentHash !== "string" || !/^[0-9a-f]{64}$/.test(p.contentHash)) {
    refuse("invalid_approval_payload", "the approval carries no pinned content", 409)
  }
  const canonical = p.canonical
  const contentHash = p.contentHash
  let content: McpImportContent | undefined
  try {
    content = parseCanonicalImportContent(canonical)
  } catch (err) {
    if (err instanceof ProposalRefused && err.code === "invalid_command") return refuse(err.code, err.message, 400)
    return refuse("invalid_approval_payload", "the approved content is not readable", 409)
  }
  if (content === undefined) return refuse("invalid_approval_payload", "the approved content is not readable", 409)
  if (content.v !== p.version || p.version !== 1) return refuse("invalid_approval_payload", "the approved content version does not match", 409)
  if (importContentHash(canonical) !== contentHash) {
    refuse("invalid_approval_payload", "the approved content does not match its hash", 409)
  }
  return { content, contentHash }
}

const statusRefusal = (record: ApprovalRecord): never => {
  switch (record.status) {
    case "pending":
      return refuse("approval_pending", `approval ${record.id} is pending`, 409)
    case "denied":
      return refuse("approval_denied", `approval ${record.id} is denied`, 409)
    case "cancelled":
      return refuse("approval_cancelled", `approval ${record.id} is cancelled`, 409)
    case "expired":
      return refuse("approval_expired", `approval ${record.id} expired`, 409)
    case "consumed":
      return refuse("approval_already_consumed", `approval ${record.id} was already consumed`, 409)
    default:
      return refuse("approval_not_approved", `approval ${record.id} is not approved`, 409)
  }
}

/**
 * Verify the engine-issued presence before spending the approval. An object that is not one the
 * approvals engine issued (a clone, a parsed JSON value, a boolean from a body or a header) is refused.
 */
export function requireOwnerPresence(presence: unknown, record: Pick<ApprovalRecord, "id" | "payloadHash">): OwnerPresence {
  if (!isOwnerPresence(presence)) {
    refuse("owner_presence_required", "the owner's presence (issued by the approvals engine) is required to commit an import", 403)
  }
  if (presence.requestId !== record.id || presence.payloadHash !== record.payloadHash) {
    refuse("owner_presence_required", "the owner's presence does not cover this approval", 403)
  }
  if (presence.expiresAt !== undefined && Date.parse(presence.expiresAt) <= Date.now()) {
    refuse("owner_presence_required", "the owner's presence expired with its approval", 403)
  }
  return presence
}

function redactValues(text: string, values: Iterable<string>): string {
  let out = text
  for (const value of [...new Set(values)].filter(v => v.length > 0).sort((a, b) => b.length - a.length)) {
    out = out.split(value).join("<hidden>")
  }
  return out
}

/** The tools the server lists now must agree with the approved list (when one was approved). */
function assertFreshToolsMatchApproved(content: McpImportContent, tools: readonly ListedTool[]): void {
  if (content.allowTools === null) return
  const approved = new Set(content.allowTools)
  const patterns = content.allowTools.filter(entry => entry.includes("*"))
  const fresh = new Set(tools.map(t => t.name))
  const differs = (): never =>
    refuse(
      "tools_changed",
      "the tools the server lists now differ from the list the owner approved; nothing was written: propose a new card",
      409,
    )
  if (patterns.length === 0) {
    if (fresh.size !== approved.size || [...approved].some(name => !fresh.has(name))) differs()
    return
  }
  if (![...fresh].every(name => matchesAnyToolPattern(approved, name))) differs()
  for (const name of content.allowTools) if (!name.includes("*") && !fresh.has(name)) differs()
}

/** The allow-list saved is derived from the fresh server answer, never copied from the request. */
function savedAllowTools(content: McpImportContent, tools: readonly ListedTool[]): string[] | undefined {
  // The same name check as the read-only path, whichever mode: a name holding pattern characters is refused whole.
  let readOnly: string[] = []
  try {
    readOnly = readOnlyAllowTools(tools)
  } catch (err) {
    refuse("invalid_tool_name", err instanceof Error ? err.message : "a listed tool name is not acceptable", 422)
  }
  if (content.readOnly) {
    if (content.allowTools === null) return readOnly
    const approved = new Set(content.allowTools)
    return readOnly.filter(name => matchesAnyToolPattern(approved, name))
  }
  if (content.allowTools === null) return undefined
  const approved = new Set(content.allowTools)
  return [...new Set(tools.map(t => t.name).filter(name => matchesAnyToolPattern(approved, name)))]
}

function connectionOfApproved(content: McpImportContent, values: ReadonlyMap<string, string>): McpConnectionConfig {
  if (content.transport === "stdio") {
    return {
      type: "stdio",
      command: content.command,
      args: [...content.args],
      ...(content.envNames.length > 0
        ? { env: Object.fromEntries(content.envNames.map(name => [name, values.get(name)!])) }
        : {}),
    }
  }
  return {
    type: content.transport,
    url: content.url,
    ...(content.headerNames.length > 0
      ? { headers: Object.fromEntries(content.headerNames.map(name => [name, values.get(name)!])) }
      : {}),
  }
}

function snapshotOfApproved(requestId: string, content: McpImportContent): DiscoveredMcp {
  const id = `manual:consent:${requestId}`
  if (content.transport === "stdio") {
    return {
      id,
      source: "workspace",
      scope: "manual",
      name: content.alias,
      type: "stdio",
      command: content.command,
      args: [...content.args],
      ...(content.envNames.length > 0
        ? { env: Object.fromEntries(content.envNames.map(name => [name, SECRET_REF_MARKER])) }
        : {}),
    }
  }
  return {
    id,
    source: "workspace",
    scope: "manual",
    name: content.alias,
    type: content.transport,
    url: content.url,
    ...(content.headerNames.length > 0
      ? { headers: Object.fromEntries(content.headerNames.map(name => [name, SECRET_REF_MARKER])) }
      : {}),
  }
}

function secretRefsOfApproved(requestId: string, content: McpImportContent): ImportedMcpSecretRefs | undefined {
  if (content.transport === "stdio") {
    if (content.envNames.length === 0) return undefined
    return { env: Object.fromEntries(content.envNames.map(name => [name, consentSecretRef(requestId, name)])) }
  }
  if (content.headerNames.length === 0) return undefined
  return { headers: Object.fromEntries(content.headerNames.map(name => [name, consentSecretRef(requestId, name)])) }
}

/** After every check: re-check alias under the imports lock and write exactly one entry. */
async function writeImport(
  requestId: string,
  content: McpImportContent,
  contentHash: string,
  allowTools: string[] | undefined,
): Promise<ImportedMcpEntry> {
  return withImportsLock(async () => {
    const config = await loadImportedMcps()
    const alias = content.alias.toLowerCase()
    const id = `manual:consent:${requestId}`
    if (config.imports.some(entry => entry.alias.toLowerCase() === alias || entry.id === id)) {
      refuse("alias_taken", "an import already uses this alias: a commit never replaces one", 409)
    }
    const snapshot = snapshotOfApproved(requestId, content)
    const added = addImport(config, {
      snapshot,
      alias: content.alias,
      ...(allowTools !== undefined ? { allowTools } : {}),
    })
    const base = added.imports.find(entry => entry.id === id)!
    const secretRefs = secretRefsOfApproved(requestId, content)
    const entry: ImportedMcpEntry = secretRefs ? { ...base, secretRefs } : base
    const next = { ...added, imports: added.imports.map(candidate => (candidate.id === id ? entry : candidate)) }
    await saveImportedMcps(next)
    return entry
  })
}

/** Handle one commit request. */
export async function handleImportCommit(
  req: IncomingMessage,
  res: ServerResponse,
  engine: ApprovalsEngine | undefined,
  opts: ImportCommitOptions = {},
): Promise<void> {
  try {
    const config: AgentprotoConfig = await loadConfig()
    if (config.approvals?.mcpImportProposals !== true) {
      throw new ImportCommitRefused("mcp_import_proposals_disabled", "MCP import proposals are off (approvals.mcpImportProposals)", 403)
    }
    const { body, asker } = await readFromVerifiedCaller(req)
    if (typeof body !== "object" || body === null || Array.isArray(body)) refuse("invalid_input", "the body is a JSON object")
    const input = body as Record<string, unknown>
    if (Object.keys(input).some(key => key !== "requestId")) {
      refuse("unknown_field", "the body accepts only requestId")
    }
    if (typeof input.requestId !== "string" || !REQUEST_ID.test(input.requestId)) {
      refuse("invalid_input", "requestId is the id returned by the proposal route")
    }
    const requestId = input.requestId
    if (!engine) refuse("approvals_unavailable", "the approvals engine is not available", 503)

    const record = engine.get(requestId)
    if (!record) refuse("approval_not_found", `no approval ${requestId}`, 404)
    if (record.kind !== MCP_IMPORT_KIND || record.personal !== true) {
      refuse("invalid_approval", "this approval is not a personal MCP import proposal", 400)
    }
    if (!requestedByMatches(record.requestedBy, asker.requester)) {
      refuse("not_requester", `approval ${requestId} was proposed by another caller; only that caller may commit it`, 403)
    }
    if (record.status !== "approved") statusRefusal(record)

    const payload = engine.getPayload(requestId)
    if (payload === undefined) refuse("invalid_approval_payload", "the approval carries no readable payload", 409)
    const { content, contentHash } = readApprovedPayload(payload)
    if (content.transport === "stdio") {
      if (!isAbsolute(content.command) || resolvePath(content.command) !== content.command || content.command.length > MCP_IMPORT_COMMAND_MAX) {
        refuse("invalid_command", `the approved command is not a plain absolute path of at most ${MCP_IMPORT_COMMAND_MAX} characters`)
      }
    }

    const presence = requireOwnerPresence(engine.ownerPresence(requestId), record)
    if (presence.payloadHash !== record.payloadHash) {
      refuse("owner_presence_required", "the owner's presence does not cover this payload", 403)
    }

    // Local keychain read only: a missing value or a placeholder refuses before the approval is spent.
    const names = content.transport === "stdio" ? content.envNames : content.headerNames
    const readSecret = opts.readConsentSecret ?? defaultReadConsentSecret()
    const resolution = await resolveConsentSecrets(requestId, names, async ref => {
      if (!readSecret) return undefined
      try {
        return await readSecret(ref)
      } catch {
        return undefined
      }
    })
    if (!resolution.ok) {
      if (resolution.placeholders && resolution.placeholders.length > 0) {
        refuse(
          "secret_placeholder",
          `a stored value holds a \${NAME} placeholder, which is never expanded silently: ${resolution.placeholders.join(", ")}`,
          400,
        )
      }
      refuse(
        "secret_missing",
        `no value was provided for ${resolution.missing.join(", ")} under this request's own namespace; the import was not written`,
        409,
      )
    }
    const connection = connectionOfApproved(content, resolution.values)

    // Spend the one approval just before contacting the server: one accord = one import, never a second attempt.
    engine.consume(requestId, asker.requester, payload)

    let tools: ListedTool[] = []
    try {
      tools = await (opts.listTools ?? defaultListTools)(connection, `import "${content.alias}"`)
    } catch (err) {
      if (err instanceof ToolListTooLongError) return refuse("tools_too_long", err.message, 422)
      const text = err instanceof Error ? err.message : String(err)
      return refuse("server_unreachable", `the server could not be listed: ${redactValues(text, resolution.values.values()).slice(0, 1000)}`, 502)
    }

    assertFreshToolsMatchApproved(content, tools)
    const allowTools = savedAllowTools(content, tools)
    const entry = await writeImport(requestId, content, contentHash, allowTools)

    console.warn(`[mcp-import] commit ${requestId} wrote import ${entry.id} (asked by ${asker.words}), content ${contentHash}`)
    send(res, 201, {
      importId: entry.id,
      alias: entry.alias,
      contentHash,
      ...(entry.allowTools !== undefined ? { allowTools: entry.allowTools } : {}),
    })
  } catch (err) {
    if (err instanceof ImportCommitRefused) return send(res, err.status, { error: err.code, message: err.message })
    if (err instanceof ApprovalError) return send(res, errorStatus(err.code), { error: err.code, message: err.message })
    // Never the cause: it could quote a secret value or a server answer.
    send(res, 500, { error: "commit_failed", message: "the import could not be committed" })
  }
}
