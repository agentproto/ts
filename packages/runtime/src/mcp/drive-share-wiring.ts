/**
 * The daemon's side of the Drive share relay: where each of its dependencies is
 * read from. Installed once on the imported-MCP proxy.
 */

import { join } from "node:path"
import { agentprotoHome } from "../agentproto-home.js"
import { sha256Hex } from "../approvals/canonical.js"
import type { CallGate } from "../approvals/call-gate/index.js"
import type { ApprovalsEngine } from "../approvals/engine.js"
import { loadConfig } from "../config/config.js"
import { makeTelegramBotCredsStore } from "../messaging/telegram-bot-creds.js"
import { resolveAuthority } from "../permissions/imported-call-gate.js"
import type { ActionGate } from "../permissions/action-gate.js"
import { approvalTrustOptions, telegramApprovalFacts } from "../reach/telegram-approval-surfaces.js"
import type { SessionsRegistry } from "../sessions/sessions.js"
import { DriveShareRelay } from "./input-required.js"
import { DRIVE_SHARE_TOOL, isDriveShareBinding } from "./modern/drive-share.js"
import { renderShareNotice } from "./modern/share-notice.js"
import { createOwnerNoticeOutbox, NoticeRefusedError } from "./owner-notice-outbox.js"
import { fromCredentialDeps, getFreshMcpOAuthAccessToken, mcpOAuthRef, type McpOAuthState } from "./oauth.js"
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
  // Creating it also sends what an earlier run of the daemon could not.
  const notices = createOwnerNoticeOutbox({
    file: join(agentprotoHome(), "drive-share-notices.json"),
    send: async kept => {
      const text = renderShareNotice(kept)
      if (text === undefined) throw new NoticeRefusedError("its fields do not pass the check")
      const chatId = (await loadConfig()).approvals?.permissionTelegramChatId
      const creds = await makeTelegramBotCredsStore().read(telegramApprovalFacts(opts.approvalFacts).botAlias)
      if (!chatId || !creds) throw new Error("no Telegram channel for the owner")
      const res = await fetch(`https://api.telegram.org/bot${creds.token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
        signal: AbortSignal.timeout(10_000),
      })
      // Too long, or a chat that rejects the bot: sending it again cannot work.
      if (res.status === 400 || res.status === 403) throw new NoticeRefusedError(`Telegram answered ${res.status}`)
      if (!res.ok) throw new Error("Telegram refused the message")
    },
  })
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
    getLogin: async entry => {
      const raw = await fromCredentialDeps()?.read(mcpOAuthRef(entry.id))
      if (!raw) return undefined
      // Each login writes a new state and code verifier; a token refresh keeps them. Read from the
      // store, so a login made by another process (`agentproto mcp login`) is seen too.
      const { clientInformation, state, codeVerifier } = JSON.parse(raw) as McpOAuthState
      return sha256Hex(JSON.stringify([clientInformation?.client_id, state, codeVerifier]))
    },
    tellOwner: notice => notices.post(notice),
    stopTelling: () => notices.stop(),
    holdSend: notice => notices.hold(notice),
    unreadSendLeft: notices.recovered.length > 0,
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
