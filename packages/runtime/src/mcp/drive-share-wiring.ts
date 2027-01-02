/**
 * The daemon's side of the Drive share relay: where each of its dependencies is
 * read from. Installed once on the imported-MCP proxy.
 */

import type { CallGate } from "../approvals/call-gate/index.js"
import type { ApprovalsEngine } from "../approvals/engine.js"
import { loadConfig } from "../config/config.js"
import { resolveAuthority } from "../permissions/imported-call-gate.js"
import type { ActionGate } from "../permissions/action-gate.js"
import { approvalTrustOptions, telegramApprovalFacts } from "../reach/telegram-approval-surfaces.js"
import type { SessionsRegistry } from "../sessions/sessions.js"
import { DriveShareRelay } from "./input-required.js"
import { DRIVE_SHARE_TOOL, isDriveShareBinding } from "./modern/drive-share.js"
import { fromCredentialDeps, getFreshMcpOAuthAccessToken, mcpOAuthRef } from "./oauth.js"
import type { McpProxyRegistry } from "./proxy.js"
import { importIdentity } from "./server-identity.js"

export function installDriveShareRelay(opts: {
  proxy: McpProxyRegistry
  approvals: ApprovalsEngine
  /** The facts of the resolved approval surfaces: the same ones the engine's owner proof is built from. */
  approvalFacts: Record<string, unknown>
  workspace: string
  registry: Pick<SessionsRegistry, "get">
  actionGate: ActionGate
  callGate: CallGate
  exposedNames: (alias: string, toolName: string) => readonly string[]
}): void {
  const { proxy } = opts
  proxy.setDriveShareRelay(new DriveShareRelay({
    approvals: opts.approvals,
    getEntry: async importId => {
      await proxy.ensureCurrent()
      return proxy.getEntryById(importId)
    },
    getOwner: async () => {
      // The card needs the one declared owner to be able to tap it.
      const facts = telegramApprovalFacts(opts.approvalFacts)
      const [only] = facts.humanTelegramIds
      const answers = only !== undefined && facts.telegramCardsOn && facts.cardUserIds.includes(only)
      return { ownerHumanIds: facts.humanTelegramIds, ownerProof: answers ? approvalTrustOptions({ facts: opts.approvalFacts }).owner : undefined }
    },
    getBinding: async () => {
      const binding = (await loadConfig().catch(() => undefined))?.mcp?.driveShare
      return isDriveShareBinding(binding) ? binding : undefined
    },
    resolveAuthority: async ({ callerSessionId, args }, entry, calledAs) => {
      const serverIdentity = await importIdentity(entry)
      return resolveAuthority({
        alias: entry.alias,
        calledAs,
        toolName: DRIVE_SHARE_TOOL,
        args,
        ...(serverIdentity !== undefined ? { serverIdentity } : {}),
        callerSessionId,
        workspace: opts.workspace,
        registry: opts.registry,
        exposedNames: opts.exposedNames,
        actionGate: opts.actionGate,
        callGate: opts.callGate,
        readOnlyHint: proxy.cachedReadOnlyHint(entry.alias, DRIVE_SHARE_TOOL),
      })
    },
    getOAuthOrigin: async entry => {
      const raw = await fromCredentialDeps()?.read(mcpOAuthRef(entry.id))
      return raw ? (JSON.parse(raw) as { serverOrigin?: string }).serverOrigin : undefined
    },
    getAccessToken: entry => {
      const io = fromCredentialDeps()
      return getFreshMcpOAuthAccessToken({
        importId: entry.id,
        alias: entry.alias,
        serverUrl: entry.snapshot.url!,
        ...(entry.auth?.scope ? { scope: entry.auth.scope } : {}),
        ...(io ? { io } : {}),
      })
    },
  }))
}
