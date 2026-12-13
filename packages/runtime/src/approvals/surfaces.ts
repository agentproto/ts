import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"

import type { ApprovalsConfig } from "../config/config.js"
import { approvalDecisionAdaptersSchema } from "../config/config-schema.js"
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

/**
 * What a messaging package contributes to the approval registry. The engine
 * names no vendor: a package hands over its channels, surfaces and bridge
 * routes here, and its own findings travel back to the host in `facts`.
 */
export interface ApprovalSurfaceContribution {
  /** Channel ids that no installed adapter may take, even when this
   *  contribution registers nothing for the current config. */
  reservedChannels?: readonly string[]
  /** Channels to declare, registered before the surfaces. */
  channels?: readonly { id: string; proof: ApprovalActorProofKind }[]
  surfaces?: readonly ApprovalSurfaceRegistration[]
  /** Bridge routes, keyed by the channel they serve. */
  bridgeRoutes?: readonly AdapterDecisionSurface[]
  /** Opaque to the engine; read back by the contributor's own host code. */
  facts?: Record<string, unknown>
}

export type ApprovalSurfaceContributor = (config: ApprovalsConfig | undefined) => ApprovalSurfaceContribution

export async function resolveApprovalSurfaces(
  config: ApprovalsConfig | undefined,
  configPath: string,
  contributors: readonly ApprovalSurfaceContributor[] = [],
) {
  const registry = createApprovalRegistry()
  const bridgeRoutes = new Map<string, AdapterDecisionSurface>()
  const reserved = new Set<string>()
  const facts: Record<string, unknown> = {}

  const add = (surface: ApprovalSurfaceRegistration) => registry.registerApprovalSurface(surface)
  add({ channel: UI_CARD_CHANNEL, form: UI_CARD_FORM, proof: "one_time_ticket" })
  const webOrigins = config?.webOrigins ?? []
  if (webOrigins.length > 0) {
    add({ channel: WEB_CLICK_CHANNEL, form: PAGE_FORM, proof: "origin_allowlist" })
  }

  for (const contribute of contributors) {
    const contribution = contribute(config)
    for (const id of contribution.reservedChannels ?? []) reserved.add(id)
    for (const channel of contribution.channels ?? []) registry.registerApprovalChannel(channel)
    for (const surface of contribution.surfaces ?? []) add(surface)
    for (const route of contribution.bridgeRoutes ?? []) bridgeRoutes.set(route.channel, route)
    Object.assign(facts, contribution.facts)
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
    if (reserved.has(adapter.channel) || registry.getApprovalChannel(adapter.channel)) {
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
    facts,
    ticketChannel: surfaces.find(surface => surface.proof === "one_time_ticket")?.channel,
    linkChannel: surfaces.find(surface => surface.proof === "link_token")?.channel,
    adapterRoutes: channels.map(channel => bridgeRoutes.get(channel)).filter(
      (route): route is AdapterDecisionSurface => route !== undefined,
    ),
  }
}
