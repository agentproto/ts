/**
 * One walk over every agent card the daemon can see: the `.agents/` folder of
 * the workspace and the cards shipped by installed apps. Consumers (the `on`
 * scanner today) share it instead of each re-listing the same places.
 *
 * Agents are keyed per origin: `agentCardKey` is the bare agent id for a
 * workspace card and `app/<appId>/<agentId>` for an app card, so two different
 * apps shipping the same agent id are two distinct agents and both are in
 * `cards`. One card wins per key: for two workspace folders with the same id
 * the first (sorted) wins; for one app listing the same id more than once
 * (or the same app listed twice) the first in walk order wins. The others are
 * reported in `conflicts` and left out of `readable`.
 *
 * A workspace card also wins over an app card whose bare agent id is the same:
 * that app card goes to `shadowed` instead of `cards`, and so does an app card
 * whose id equals the folder name of an unreadable workspace card.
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

/** The unique key of a card: the agent id for a workspace card, `app/<appId>/<agentId>` for an app card. */
export function agentCardKey(origin: AgentCardOrigin, agentId: string): string {
  return origin.kind === "app" ? `app/${origin.appId}/${agentId}` : agentId
}

export interface WalkedAgentCard {
  readonly agentId: string
  /** Unique per card: see `agentCardKey`. */
  readonly key: string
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
  /** The key of the duplicated card (`agentCardKey`). */
  readonly key: string
  /** `workspace-duplicate`: two workspace folders with one id. `app-duplicate`: one app listing one id more than once. The first card is kept, the others rejected. */
  readonly kind: "workspace-duplicate" | "app-duplicate"
  readonly origins: readonly AgentCardOrigin[]
  /** Every card involved (the kept one first, then the rejected ones). */
  readonly cards: readonly WalkedAgentCard[]
  readonly error: string
}

export interface AgentCardWalk {
  /** The one winner per key: workspace cards first, then app cards. Two apps shipping one agent id are both here. */
  readonly cards: readonly WalkedAgentCard[]
  /** App cards that lost to a workspace card with the same id (not winners; kept for consumers that still read them). */
  readonly shadowed: readonly WalkedAgentCard[]
  /**
   * Every card that loaded, in walk order: workspace folders sorted, then apps
   * in order, then each app's `agents` order. It includes `shadowed` cards and
   * leaves out only the rejected cards of a duplicate.
   */
  readonly readable: readonly WalkedAgentCard[]
  readonly unreadable: readonly UnreadableAgentCard[]
  /** One entry per duplicated key; the first card is kept. */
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
      const agentId = stripOwner(handle.id)
      return { agentId, key: agentCardKey(origin, agentId), origin, path, handle }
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
        key: card.key,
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
      const list = appCards.get(card.key) ?? []
      list.push(card)
      order.push(card)
      appCards.set(card.key, list)
    }
  }

  const cards: WalkedAgentCard[] = [...workspaceCards.values()]
  const shadowed: WalkedAgentCard[] = []
  for (const [key, list] of appCards) {
    const winner = list[0]!
    if (list.length > 1) {
      for (const extra of list.slice(1)) rejected.add(extra)
      conflicts.push({
        agentId: winner.agentId,
        key,
        kind: "app-duplicate",
        origins: [winner.origin],
        cards: list,
        error: "duplicate agent id",
      })
    }
    if (workspaceCards.has(winner.agentId) || reserved.has(winner.agentId)) shadowed.push(winner)
    else cards.push(winner)
  }

  return { cards, shadowed, readable: order.filter(card => !rejected.has(card)), unreadable, conflicts }
}
