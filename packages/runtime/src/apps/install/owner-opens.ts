/**
 * AIP-53, owner opening, rule 11: the install and update plans show the owner the tools listed in `ui.remote.open`, because a card can be wrong.
 * An update says when it ADDS one.
 */

import type { InstalledApp } from "../registry.js"
import { readLinkPolicy } from "../../links/read-settings.js"
import { remoteOpenProblem, type OwnerAppFacts } from "../owner-opening/decide.js"

const plainIds = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v !== "") : [])

export interface LinkRouteNote {
  linkRouteAdded?: "telegram-allowed"
}

export async function linkRouteNote(before: unknown, after: unknown): Promise<LinkRouteNote> {
  if (before === "telegram-allowed" || after !== "telegram-allowed" || (await readLinkPolicy()).state !== "on") return {}
  return { linkRouteAdded: "telegram-allowed" }
}

/** `ui.remote.open` of an APP.md front matter, as plain tool ids (a value that is not a list of strings reads as none: the loader refuses it at install). */
export function ownerOpensOfFrontMatter(data: Record<string, unknown>): string[] {
  const ui = data.ui
  const remote = typeof ui === "object" && ui !== null ? (ui as { remote?: unknown }).remote : undefined
  return typeof remote === "object" && remote !== null ? plainIds((remote as { open?: unknown }).open) : []
}

/** `ui.remote.open` of an installed record. */
export const ownerOpensOf = (app: Pick<InstalledApp, "ui"> | undefined): string[] => [...(app?.ui?.remote?.open ?? [])]

/** The note an update result carries: the tools now open to the owner, and those this update adds. Empty when the app opens nothing. */
export function ownerOpensNote(before: Pick<InstalledApp, "ui"> | undefined, after: Pick<InstalledApp, "ui"> | undefined): { ownerOpens?: string[]; ownerOpensAdded?: string[] } {
  const now = ownerOpensOf(after)
  if (now.length === 0) return {}
  const had = new Set(ownerOpensOf(before))
  const added = now.filter(t => !had.has(t))
  return { ownerOpens: now, ...(added.length > 0 ? { ownerOpensAdded: added } : {}) }
}

/** One warning per `ui.remote.open` entry the host would refuse on every call. The install is never refused for it; the call is. */
export function remoteOpenWarnings(app: { id?: string; ui?: { remote?: { open?: readonly string[]; close?: readonly string[] } } }, facts: Pick<OwnerAppFacts, "uiTools" | "cards" | "exposes" | "cardsReadable">): string[] {
  return (app.ui?.remote?.open ?? []).flatMap(tool => {
    const problem = remoteOpenProblem({ ...facts, remoteClose: app.ui?.remote?.close ?? [] }, tool)
    return problem === undefined ? [] : [`ui.remote.open entry "${tool}" will never open to the owner: ${problem}.`]
  })
}
