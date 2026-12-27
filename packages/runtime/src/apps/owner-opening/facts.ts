/** Reads what `decide.ts` needs about an installed app: its record and the TOOL.md cards it bundles. */

import { loadAppBundledTools } from "@agentproto/app"

import type { InstalledApp } from "../registry.js"
import type { OwnerAppFacts, OwnerToolCard } from "./decide.js"

export const cardOf = (t: { riskLevel: number; costClass: string; approval: string; mutates: readonly string[]; tags: readonly string[] }): OwnerToolCard => ({
  riskLevel: t.riskLevel,
  costClass: t.costClass,
  approval: t.approval,
  mutates: t.mutates,
  tags: t.tags,
})

/** The facts of an installed app, read afresh (the cards come from disk, as they do for the call itself). */
export async function ownerAppFacts(app: InstalledApp): Promise<OwnerAppFacts> {
  let cards = new Map<string, OwnerToolCard>()
  let cardsReadable = true
  try {
    cards = new Map((await loadAppBundledTools(app.dir)).tools.map(t => [t.id, cardOf(t)]))
  } catch {
    cardsReadable = false
  }
  return {
    appId: app.appId,
    uiTools: app.ui?.tools ?? [],
    pageTools: app.ui?.pageTools ?? [],
    exposes: new Map((app.exposes?.tools ?? []).map(t => [t.id, t.access])),
    cards,
    cardsReadable,
    remoteOpen: app.ui?.remote?.open ?? [],
    remoteClose: app.ui?.remote?.close ?? [],
  }
}
