import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"

import { APPROVAL_CHANNEL as TELEGRAM_CHANNEL } from "@agentproto/reach-telegram"

import type { ApprovalsConfig } from "../config.js"
import { approvalDecisionAdaptersSchema } from "../config-schema.js"
import type { AdapterDecisionSurface } from "./http.js"
import {
  createApprovalRegistry,
  NATIVE_ACTIONS_FORM,
  PAGE_FORM,
  UI_CARD_CHANNEL,
  UI_CARD_FORM,
  WEB_CLICK_CHANNEL,
  WEBVIEW_FORM,
  type ApprovalActorProofKind,
  type ApprovalFormRegistration,
  type ApprovalSurfaceRegistration,
} from "./registry.js"

/** An installed adapter exports this as `approvalDecisionAdapter`. Its bridge
 * submits decisions to POST /approvals/:id/decision/:channel with the configured
 * bearer. The verifier identifies the human from the adapter's evidence. */
export interface ApprovalDecisionAdapter {
  channel: string
  form: ApprovalFormRegistration
  proof: ApprovalActorProofKind
  verifyActor: NonNullable<AdapterDecisionSurface["verifyActor"]>
}

function telegramCardsEnabled(config?: ApprovalsConfig): boolean {
  return config?.telegramApprovalCards === true &&
    !!config.permissionTelegramChatId &&
    (config.permissionTelegramUserIds?.length ?? 0) > 0
}

export async function resolveApprovalSurfaces(config: ApprovalsConfig | undefined, configPath: string) {
  const registry = createApprovalRegistry()
  const bridgeRoutes = new Map<string, AdapterDecisionSurface>()

  const add = (surface: ApprovalSurfaceRegistration) => registry.registerApprovalSurface(surface)
  add({ channel: UI_CARD_CHANNEL, form: UI_CARD_FORM, proof: "one_time_ticket" })
  const webOrigins = config?.webOrigins ?? []
  if (webOrigins.length > 0) {
    add({ channel: WEB_CLICK_CHANNEL, form: PAGE_FORM, proof: "origin_allowlist" })
  }

  const native = telegramCardsEnabled(config)
  const humanTelegramIds = (config?.humanTelegramIds ?? []).filter(id => typeof id === "string" && /^\d+$/.test(id))
  const link = humanTelegramIds.length > 0
  const telegramSecret = config?.telegramBotSecret
  if (native || link || telegramSecret) {
    registry.registerApprovalChannel({ id: TELEGRAM_CHANNEL, proof: "messaging_identity" })
    if (native || telegramSecret) {
      add({
        channel: TELEGRAM_CHANNEL,
        form: NATIVE_ACTIONS_FORM,
        proof: native ? "messaging_identity" : "trusted_bridge",
        ...(native && telegramSecret ? { alternativeProofs: ["trusted_bridge"] } : {}),
      })
    }
    if (link) add({ channel: TELEGRAM_CHANNEL, form: WEBVIEW_FORM, proof: "link_token" })
    if (telegramSecret) bridgeRoutes.set(TELEGRAM_CHANNEL, { channel: TELEGRAM_CHANNEL, secret: telegramSecret })
  }

  const ownerRequire = createRequire(configPath)
  const entries = approvalDecisionAdaptersSchema.parse(config?.decisionAdapters ?? [])
  for (const entry of entries) {
    let moduleId = entry.package
    try {
      moduleId = pathToFileURL(ownerRequire.resolve(entry.package)).href
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error
    }
    const module = await import(moduleId)
    const adapter = (module.approvalDecisionAdapter ?? module.default?.approvalDecisionAdapter) as
      ApprovalDecisionAdapter | undefined
    if (
      typeof adapter?.channel !== "string" || !/^[a-z][a-z0-9_-]*$/.test(adapter.channel) ||
      typeof adapter.form?.id !== "string" || !adapter.form.id.trim() ||
      typeof adapter.proof !== "string" || !adapter.proof.trim() ||
      adapter.proof === "one_time_ticket" || adapter.proof === "link_token" ||
      typeof adapter.verifyActor !== "function"
    ) {
      throw new Error(`Invalid approvalDecisionAdapter export from ${entry.package}`)
    }
    if (adapter.channel === TELEGRAM_CHANNEL || registry.getApprovalChannel(adapter.channel)) {
      throw new Error(`Approval channel "${adapter.channel}" is already reserved or registered`)
    }
    registry.registerApprovalChannel({ id: adapter.channel, proof: adapter.proof })
    registry.registerApprovalForm(adapter.form)
    add({ channel: adapter.channel, form: adapter.form.id, proof: adapter.proof })
    bridgeRoutes.set(adapter.channel, {
      channel: adapter.channel,
      secret: entry.secret,
      verifyActor: (body, context) => adapter.verifyActor(body, context),
    })
  }

  const surfaces = registry.listApprovalSurfaces()
  const channels = [...new Set(surfaces.map(surface => surface.channel))]
  return {
    surfaces,
    channels,
    webOrigins,
    humanTelegramIds,
    telegramCardsOn: native,
    ticketChannel: surfaces.find(surface => surface.proof === "one_time_ticket")?.channel,
    linkChannel: surfaces.find(surface => surface.proof === "link_token")?.channel,
    adapterRoutes: channels.map(channel => bridgeRoutes.get(channel)).filter(
      (route): route is AdapterDecisionSurface => route !== undefined,
    ),
  }
}
