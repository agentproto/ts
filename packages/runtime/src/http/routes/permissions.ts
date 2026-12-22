import { loadConfig } from "../../config/config.js"
import { type IncomingMessage, type ServerResponse } from "node:http"
import type { AgentPromptAnswers } from "@agentproto/acp"
import type { SessionsRegistry } from "../../sessions/types.js"
import { resolveMessagingDefaults, type ResolvedMessagingDefaults } from "../../config/messaging-defaults.js"
import { deriveEffectiveGrants, resolveOperatorDelegates } from "../../permissions/effective-grants.js"
import { delegationReport, type DelegationGateMode, DEFAULT_DELEGATION_GATE_MODE } from "../../permissions/delegation-gate.js"
import { profileReport, type ProfileGateMode, DEFAULT_PROFILE_GATE_MODE } from "../../accounts/profile-gate.js"
import { stdioMountReport, type StdioMountGateMode, DEFAULT_STDIO_MOUNT_GATE_MODE } from "../../permissions/stdio-mount-gate.js"
import type { SpawnDefaultsConfig } from "../../config/spawn-defaults.js"
import { readJsonBody } from "../http-request-body.js"
import { sendJsonWithEtag } from "../json-etag.js"

/** `defaults.spawn.delegationGate`, read per call; a missing or malformed config gives observe. */
export async function resolveDelegationGateMode(
  loadCfg: () => Promise<{ defaults?: SpawnDefaultsConfig }> = loadConfig,
): Promise<DelegationGateMode> {
  try {
    return (await loadCfg()).defaults?.spawn?.delegationGate ?? DEFAULT_DELEGATION_GATE_MODE
  } catch {
    return DEFAULT_DELEGATION_GATE_MODE
  }
}

/** `defaults.spawn.stdioMountGate`, read per call; a missing or malformed config gives observe. */
export async function resolveStdioMountGateMode(
  loadCfg: () => Promise<{ defaults?: SpawnDefaultsConfig }> = loadConfig,
): Promise<StdioMountGateMode> {
  try {
    return (await loadCfg()).defaults?.spawn?.stdioMountGate ?? DEFAULT_STDIO_MOUNT_GATE_MODE
  } catch {
    return DEFAULT_STDIO_MOUNT_GATE_MODE
  }
}

/** `defaults.spawn.profileGate`, read per call; a missing or malformed config gives observe. */
export async function resolveProfileGateMode(
  loadCfg: () => Promise<{ defaults?: SpawnDefaultsConfig }> = loadConfig,
): Promise<ProfileGateMode> {
  try {
    return (await loadCfg()).defaults?.spawn?.profileGate ?? DEFAULT_PROFILE_GATE_MODE
  } catch {
    return DEFAULT_PROFILE_GATE_MODE
  }
}

/**
 * /permissions routes — the cross-session permission inbox:
 *   GET  /permissions            → { permissions: [...] } across all sessions
 *                                  (optional ?sessionId=<id> filter)
 *   GET  /permissions/grants     → { grants, unmapped, inputs, delegation, profileUse }:
 *                                  the effective grants derived from the
 *                                  messaging switches and allowPromptFrom,
 *                                  plus the entries no grant expresses, plus
 *                                  the delegation and auth-profile gates'
 *                                  modes and counters.
 *                                  Read-only.
 *   POST /permissions/:id        → { decision, optionId?, scope?, feedback? } approve/deny,
 *                                  or { answers } to submit a multi-field question
 *
 * Mirrors the MCP `permissions_list` / `permissions_respond` tools over the
 * same SessionsRegistry inbox. Each list entry is enriched with the owning
 * session's adapter/title for a self-contained render, and carries the
 * request's raw tool input (`rawInput`) when the driver supplied one.
 */
export async function handlePermissions(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: SessionsRegistry,
  messagingDefaultsFor: () => Promise<ResolvedMessagingDefaults> = resolveMessagingDefaults,
  operatorDelegatesFor: () => Promise<string[]> = resolveOperatorDelegates,
  delegationGateModeFor: () => Promise<DelegationGateMode> = resolveDelegationGateMode,
  profileGateModeFor: () => Promise<ProfileGateMode> = resolveProfileGateMode,
  stdioMountGateModeFor: () => Promise<StdioMountGateMode> = resolveStdioMountGateMode,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/permissions" && req.method === "GET") {
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const sessionId = qs.get("sessionId") ?? undefined
    const permissions = registry
      .listPendingPermissions(sessionId ? { sessionId } : undefined)
      .map(p => enrichPermission(p, registry))
    // ageMs is derived from Date.now() and would defeat every 304; digest the
    // list without it while the response body keeps the field unchanged.
    const stablePermissions = permissions.map(p =>
      Object.fromEntries(Object.entries(p).filter(([key]) => key !== "ageMs")),
    )
    await sendJsonWithEtag(
      req,
      res,
      { permissions },
      { etagBody: { permissions: stablePermissions }, weak: true },
    )
    return true
  }

  if (path === "/permissions/grants" && req.method === "GET") {
    const [messaging, operatorDelegates, delegationGateMode, profileGateMode, stdioMountGateMode] =
      await Promise.all([
        messagingDefaultsFor(),
        operatorDelegatesFor(),
        delegationGateModeFor(),
        profileGateModeFor(),
        stdioMountGateModeFor(),
      ])
    const report = deriveEffectiveGrants({
      messaging: {
        allowSiblings: messaging.allowSiblings,
        allowSameWorkspace: messaging.allowSameWorkspace,
        peerGroups: messaging.peerGroups.map(g => [...g]),
        peerBinding: messaging.peerBinding,
      },
      operatorDelegates,
      sessions: registry.list().map(d => ({
        id: d.id,
        ...(d.operatorLabel ? { operatorLabel: d.operatorLabel } : {}),
        ...(d.allowPromptFrom ? { allowPromptFrom: d.allowPromptFrom } : {}),
      })),
    })
    json(200, {
      ...report,
      // The explicit grants as the operator wrote them, beside the derived
      // list above.
      configured: messaging.grants,
      delegation: delegationReport(delegationGateMode ?? DEFAULT_DELEGATION_GATE_MODE),
      profileUse: profileReport(profileGateMode ?? DEFAULT_PROFILE_GATE_MODE),
      stdioMounts: stdioMountReport(stdioMountGateMode ?? DEFAULT_STDIO_MOUNT_GATE_MODE),
    })
    return true
  }

  const idMatch = path.match(/^\/permissions\/([^/]+)$/)
  if (idMatch && req.method === "POST") {
    const id = decodeURIComponent(idMatch[1] ?? "")
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const answers =
      b.answers && typeof b.answers === "object" && !Array.isArray(b.answers)
        ? (b.answers as AgentPromptAnswers)
        : undefined
    if (b.answers !== undefined && !answers) {
      json(400, { error: "invalid_answers", message: "body.answers must be an object keyed by field id" })
      return true
    }
    const decision = b.decision ?? (answers ? "approve" : undefined)
    if (decision !== "approve" && decision !== "deny") {
      json(400, {
        error: "invalid_decision",
        message: 'body.decision must be "approve" or "deny"',
      })
      return true
    }
    const optionId = typeof b.optionId === "string" ? b.optionId : undefined
    const scope = b.scope === "always" || b.scope === "once" ? b.scope : undefined
    const feedback = typeof b.feedback === "string" ? b.feedback : undefined
    const result = await registry.respondPermission(id, {
      decision,
      ...(answers ? { answers } : {}),
      ...(optionId ? { optionId } : {}),
      ...(scope ? { scope } : {}),
      ...(feedback ? { feedback } : {}),
    })
    if (!result.ok) {
      const status =
        result.error === "not_found" || result.error === "session_gone"
          ? 404
          : result.error === "invalid_answers"
            ? 400
            : 409
      json(status, { error: result.error, message: result.message })
      return true
    }
    json(200, {
      ok: true,
      id,
      sessionId: result.permission.sessionId,
      decision: result.decision,
      ...(result.optionId ? { optionId: result.optionId } : {}),
    })
    return true
  }

  if (path === "/permissions" || idMatch) {
    json(405, { error: "method_not_allowed", message: "GET /permissions or POST /permissions/:id" })
    return true
  }
  return false
}

/** Enrich a raw PendingPermission with the owning session's adapter/title/age
 *  so a REST/MCP list entry is self-contained. */
export function enrichPermission(
  p: import("../../sessions/sessions.js").PendingPermission,
  registry: SessionsRegistry,
): Record<string, unknown> {
  const desc = registry.get(p.sessionId)
  const ageMs = Date.now() - new Date(p.requestedAt).getTime()
  return {
    ...p,
    ...(desc?.adapterSlug ? { adapter: desc.adapterSlug } : {}),
    ...(desc?.label ? { sessionLabel: desc.label } : {}),
    ...(desc?.command ? { sessionTitle: desc.command } : {}),
    ageMs: ageMs >= 0 ? ageMs : 0,
  }
}
