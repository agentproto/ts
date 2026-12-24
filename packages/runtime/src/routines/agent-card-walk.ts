/**
 * One walk over every agent card the daemon can see: the `.agents/` folder of
 * the workspace and the cards shipped by installed apps. Consumers (the `on`
 * scanner today) share it instead of each re-listing the same places.
 *
 * One card wins per agent id. A workspace card wins over an app card. Two
 * cards with the same id in the workspace: the first folder (sorted) wins.
 * Two apps shipping the same id: neither is kept and the conflict is reported.
 *
 * A consumer tells three states apart for an agent id:
 *   - gone: the id is in neither `cards` nor `unreadable` (a card that no
 *     longer exists is reported as `state: "missing"` when its location is
 *     still known, e.g. a folder whose AGENT.md was deleted);
 *   - unreadable: listed in `unreadable` with `state: "unreadable"` (syntax
 *     error, mid-write): keep what was derived from it before;
 *   - readable: listed in `cards`.
 *
 * An unreadable entry carries `listedId` (folder name or app-listed id), not
 * the real agent id, which is unknown without a parse. Consumers match
 * unreadable entries by `path`, never by agent id.
 *
 * A workspace folder that is a symlink is skipped (`Dirent.isDirectory()` is
 * false for it, as before), so consumers see that agent as absent.
 */

import { access, readdir } from "node:fs/promises"
import { join } from "node:path"
import { loadAgent } from "@agentproto/agent"
import { stripOwner } from "@agentproto/app"

export type AgentCardHandle = Awaited<ReturnType<typeof loadAgent>>["handle"]

export type AgentCardOrigin =
  | { readonly kind: "workspace" }
  | { readonly kind: "app"; readonly appId: string }

/** An installed app as the walk sees it: its id and the manifest paths of its bundled agents. */
export interface AgentCardApp {
  readonly appId: string
  readonly agents: readonly { readonly id: string; readonly path: string }[]
}

export interface WalkedAgentCard {
  readonly agentId: string
  readonly origin: AgentCardOrigin
  readonly path: string
  readonly handle: AgentCardHandle
}

export interface UnreadableAgentCard {
  /** Folder name (workspace) or app-listed id (app); the real id is unknown without a parse. Match unreadable entries by `path`, not by agent id. */
  readonly listedId: string
  readonly origin: AgentCardOrigin
  readonly path: string
  /** `missing`: the file no longer exists (agent gone). `unreadable`: it exists but cannot be read or parsed. */
  readonly state: "missing" | "unreadable"
  readonly error: string
}

export interface AgentCardConflict {
  readonly agentId: string
  /** `workspace-duplicate`: the first folder is kept, the other rejected. `app-duplicate`: no card is a winner (every card stays in `readable`). */
  readonly kind: "workspace-duplicate" | "app-duplicate"
  readonly origins: readonly AgentCardOrigin[]
  /** Every card involved (for a workspace duplicate: the kept one first, then the rejected one). */
  readonly cards: readonly WalkedAgentCard[]
  readonly error: string
}

export interface AgentCardWalk {
  /** The one winner per agent id: workspace cards first, then app cards. An id shipped by several apps has no winner. */
  readonly cards: readonly WalkedAgentCard[]
  /** App cards that lost to a workspace card with the same id (not winners; kept for consumers that still read them). */
  readonly shadowed: readonly WalkedAgentCard[]
  /**
   * Every card that loaded, in walk order: workspace folders sorted, then apps
   * in order, then each app's `agents` order. It includes `shadowed` cards and
   * the cards of an `app-duplicate` conflict; it leaves out only the rejected
   * second card of a workspace duplicate. Readers that key by `(appId, agentId)`
   * (the `on` scanner) use it; readers that need one agent per id use `cards`.
   */
  readonly readable: readonly WalkedAgentCard[]
  readonly unreadable: readonly UnreadableAgentCard[]
  /** Ids with no winner (`app-duplicate`) or a rejected duplicate (`workspace-duplicate`). */
  readonly conflicts: readonly AgentCardConflict[]
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (err) {
    // Only a definite "not there" counts as gone; anything else (EACCES, ...) is unreadable.
    return (err as NodeJS.ErrnoException).code !== "ENOENT" && (err as NodeJS.ErrnoException).code !== "ENOTDIR"
  }
}

/**
 * Walks the workspace and the apps. Throws only when `.agents/` cannot be
 * listed for a reason other than its absence; a card that fails to load is
 * reported in `unreadable`.
 */
export async function walkAgentCards(opts: {
  workspace: string
  apps?: readonly AgentCardApp[]
  loadAgent?: typeof loadAgent
}): Promise<AgentCardWalk> {
  const load = opts.loadAgent ?? loadAgent
  const agentsDir = join(opts.workspace, ".agents")
  let names: string[] = []
  try {
    const entries = await readdir(agentsDir, { withFileTypes: true })
    names = entries
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
  }

  const unreadable: UnreadableAgentCard[] = []
  const conflicts: AgentCardConflict[] = []

  const read = async (
    path: string,
    listedId: string,
    origin: AgentCardOrigin,
  ): Promise<WalkedAgentCard | undefined> => {
    try {
      const { handle } = await load(path, { workspace: opts.workspace })
      return { agentId: stripOwner(handle.id), origin, path, handle }
    } catch (err) {
      unreadable.push({
        listedId,
        origin,
        path,
        state: (await exists(path)) ? "unreadable" : "missing",
        error: messageOf(err),
      })
      return undefined
    }
  }

  const workspaceCards = new Map<string, WalkedAgentCard>()
  const order: WalkedAgentCard[] = []
  const rejected = new Set<WalkedAgentCard>()
  for (const name of names) {
    const card = await read(join(agentsDir, name, "AGENT.md"), name, { kind: "workspace" })
    if (!card) continue
    if (workspaceCards.has(card.agentId)) {
      rejected.add(card)
      conflicts.push({
        agentId: card.agentId,
        kind: "workspace-duplicate",
        origins: [card.origin],
        cards: [workspaceCards.get(card.agentId)!, card],
        error: "duplicate agent id",
      })
      continue
    }
    workspaceCards.set(card.agentId, card)
    order.push(card)
  }
  // A workspace card that exists but fails to load still holds its folder name for this
  // walk, so an app card with that id cannot win and flap with the parse state. The match is by folder name, a deliberate heuristic: an unreadable card has no manifest id. A `missing` card (no AGENT.md) means the agent is gone and reserves nothing.
  const reserved = new Set(
    unreadable.filter(entry => entry.state === "unreadable").map(entry => entry.listedId),
  )

  const appCards = new Map<string, WalkedAgentCard[]>()
  for (const app of opts.apps ?? []) {
    for (const ref of app.agents) {
      const card = await read(ref.path, ref.id, { kind: "app", appId: app.appId })
      if (!card) continue
      const list = appCards.get(card.agentId) ?? []
      list.push(card)
      order.push(card)
      appCards.set(card.agentId, list)
    }
  }

  const cards: WalkedAgentCard[] = [...workspaceCards.values()]
  const shadowed: WalkedAgentCard[] = []
  for (const [agentId, list] of appCards) {
    if (workspaceCards.has(agentId) || reserved.has(agentId)) {
      shadowed.push(...list)
    } else if (list.length === 1) {
      cards.push(list[0]!)
    } else {
      const appIds = [
        ...new Set(list.map(card => (card.origin.kind === "app" ? card.origin.appId : ""))),
      ]
      conflicts.push({
        agentId,
        kind: "app-duplicate",
        origins: list.map(card => card.origin),
        cards: list,
        error:
          appIds.length === 1
            ? `agent id shipped more than once by ${appIds[0]}: no single winner`
            : `agent id shipped by several apps (${appIds.join(", ")}): no single winner`,
      })
    }
  }

  return { cards, shadowed, readable: order.filter(card => !rejected.has(card)), unreadable, conflicts }
}
