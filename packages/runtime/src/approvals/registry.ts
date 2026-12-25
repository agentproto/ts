/**
 * The open decision-surface registry — AIP-7's amendment ("Channels and
 * surfaces are registered, not hardcoded") and AIP-80 `reach/v1`
 * conformance #8 ("a host that registers further adapter kinds does so by
 * configuration and adapter packages; no adapter kind or instance
 * identifier is hardcoded in the decision engine").
 *
 * Two axes, two registries, never mixed:
 *
 * - a **channel** is where a human is reached and authenticated; every
 *   entry declares the actor proof it carries (the amendment's "what a
 *   human channel must prove"). An MCP `accept` is not a channel.
 * - a **form** is what an environment renders (native actions, a webview,
 *   a page, a ui card, a bare link).
 *
 * A **surface** is the declared coupling of a channel and a form. A
 * channel may offer several forms; the same request must be decidable
 * from any of them with the same guarantees.
 *
 * A gateway owns its registry. Its active surfaces determine the available
 * decision channels; persisted approval records retain their original ids.
 */

import { OPERATOR_TERMINAL_CHANNEL } from "./rules-change/engine-glue.js"

/** How a channel proves its actor (AIP-7 amendment reference proofs). An
 *  open set on purpose — a host MAY register a channel with its own kind. */
export type ApprovalActorProofKind =
  | "origin_allowlist" // web_click: an Origin allowlist plus the host's own credential
  | "one_time_ticket" // ui_card: a one-time ticket bound to a rendered card
  | "link_token" // an AIP-53 link token whose exchange verifies the opener
  | "messaging_identity" // an adapter-verified messaging identity (user/chat)
  | (string & {})

export interface ApprovalChannelRegistration {
  /** The AIP-7 channel id — the same id a request lists in `channels`. */
  id: string
  /** The actor proof this channel carries. */
  proof: ApprovalActorProofKind
  /** For operators and logs; never parsed. */
  description?: string
}

export interface ApprovalFormRegistration {
  /** A rendering form id (`native_actions`, `webview`, `page`, …). */
  id: string
  description?: string
}

export interface ApprovalSurfaceRegistration {
  /** A registered channel id. */
  channel: string
  /** A registered form id. */
  form: string
  description?: string
  /** Actor proof for this surface when it differs from the channel default. */
  proof?: ApprovalActorProofKind
  /** Other credentials accepted for the same rendering. */
  alternativeProofs?: readonly ApprovalActorProofKind[]
}

/** The AIP-7 base spec's two reference channels. */
export const WEB_CLICK_CHANNEL = "web_click"
export const UI_CARD_CHANNEL = "ui_card"

/** Reference rendering forms. */
export const NATIVE_ACTIONS_FORM = "native_actions"
export const WEBVIEW_FORM = "webview"
export const PAGE_FORM = "page"
export const UI_CARD_FORM = "ui_card"
export const LINK_FORM = "link"

export function createApprovalRegistry() {
  const channels = new Map<string, ApprovalChannelRegistration>()
  const forms = new Map<string, ApprovalFormRegistration>()
  const surfaces = new Map<string, ApprovalSurfaceRegistration>()

  function registerChannel(reg: ApprovalChannelRegistration): void {
    const id = reg.id.trim()
    if (!id) throw new Error("an approval channel needs a non-empty id")
    // The terminal is the operator's own command, not a channel a configuration or an adapter can register.
    if (id === OPERATOR_TERMINAL_CHANNEL) throw new Error(`"${id}" is reserved: it is not an approval channel anything can register`)
    if (!reg.proof) throw new Error(`approval channel "${id}" needs an actor proof`)
    const existing = channels.get(id)
    if (existing) {
      if (existing.proof !== reg.proof) {
        throw new Error(`approval channel "${id}" is already registered with proof "${existing.proof}"`)
      }
      return
    }
    channels.set(id, { ...reg, id })
  }

  function registerForm(reg: ApprovalFormRegistration): void {
    const id = reg.id.trim()
    if (!id) throw new Error("an approval form needs a non-empty id")
    if (forms.has(id)) return
    forms.set(id, { ...reg, id })
  }

  function surfaceKey(channel: string, form: string): string {
    return `${channel}\u0000${form}`
  }

  function registerSurface(reg: ApprovalSurfaceRegistration): void {
    const channel = reg.channel.trim()
    const form = reg.form.trim()
    if (!channel || !form) throw new Error("an approval surface needs a channel and a form")
    if (!channels.has(channel)) {
      throw new Error(`approval surface: channel "${channel}" is not registered`)
    }
    if (!forms.has(form)) {
      throw new Error(`approval surface: form "${form}" is not registered`)
    }
    const key = surfaceKey(channel, form)
    if (surfaces.has(key)) return
    surfaces.set(key, { ...reg, channel, form })
  }

  /** Register a channel. Idempotent for an identical id+proof pair; a
   *  re-registration with a different proof is a wiring error and throws. */
  function registerApprovalChannel(reg: ApprovalChannelRegistration): void {
    registerChannel(reg)
  }

  /** Register a rendering form. Idempotent by id. */
  function registerApprovalForm(reg: ApprovalFormRegistration): void {
    registerForm(reg)
  }

  /** Register a surface — the declared coupling of a channel and a form.
   *  Both must already be registered: a surface never introduces an id on
   *  either axis. Idempotent per channel+form pair. */
  function registerApprovalSurface(reg: ApprovalSurfaceRegistration): void {
    registerSurface(reg)
  }

  function getApprovalChannel(id: string): ApprovalChannelRegistration | undefined {
    return channels.get(id)
  }

  function getApprovalForm(id: string): ApprovalFormRegistration | undefined {
    return forms.get(id)
  }

  function listApprovalChannels(): ApprovalChannelRegistration[] {
    return Array.from(channels.values())
  }

  function listApprovalForms(): ApprovalFormRegistration[] {
    return Array.from(forms.values())
  }

  function listApprovalSurfaces(): ApprovalSurfaceRegistration[] {
    return Array.from(surfaces.values())
  }

  /** Every surface a channel offers (the forms its environment renders). */
  function surfacesForApprovalChannel(id: string): ApprovalSurfaceRegistration[] {
    return Array.from(surfaces.values()).filter(s => s.channel === id)
  }

  /** Empty the registry and re-register the AIP-7 reference channels and
   *  forms — tests isolate themselves from whatever another test file
   *  registered in the same process. */
  function resetApprovalsRegistryForTests(): void {
    channels.clear()
    forms.clear()
    surfaces.clear()
    registerReferenceApprovals()
  }

  function registerReferenceApprovals(): void {
    registerChannel({
      id: WEB_CLICK_CHANNEL,
      proof: "origin_allowlist",
      description: "A browser Origin in the configured allowlist plus the host's own credential.",
    })
    registerChannel({
      id: UI_CARD_CHANNEL,
      proof: "one_time_ticket",
      description: "A one-time ticket bound to a rendered card, minted while the request is pending.",
    })
    for (const form of [NATIVE_ACTIONS_FORM, WEBVIEW_FORM, PAGE_FORM, UI_CARD_FORM, LINK_FORM]) {
      registerForm({ id: form })
    }
  }
  registerReferenceApprovals()
  return {
    registerApprovalChannel,
    registerApprovalForm,
    registerApprovalSurface,
    getApprovalChannel,
    getApprovalForm,
    listApprovalChannels,
    listApprovalForms,
    listApprovalSurfaces,
    surfacesForApprovalChannel,
    resetApprovalsRegistryForTests,
  }
}

export const {
  registerApprovalChannel,
  registerApprovalForm,
  registerApprovalSurface,
  getApprovalChannel,
  getApprovalForm,
  listApprovalChannels,
  listApprovalForms,
  listApprovalSurfaces,
  surfacesForApprovalChannel,
  resetApprovalsRegistryForTests,
} = createApprovalRegistry()
