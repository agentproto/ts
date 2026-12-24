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
  /** The folder name (workspace) or the id the app declared (app): the real id is unknown without a parse. */
  readonly agentId: string
  readonly origin: AgentCardOrigin
  readonly path: string
  /** `missing`: the file no longer exists (agent gone). `unreadable`: it exists but cannot be read or parsed. */
  readonly state: "missing" | "unreadable"
  readonly error: string
}

export interface AgentCardConflict {
  readonly agentId: string
  readonly origins: readonly AgentCardOrigin[]
  readonly error: string
}

export interface AgentCardWalk {
  /** The winning card per agent id: workspace cards first, then app cards. */
  readonly cards: readonly WalkedAgentCard[]
  /** App cards that lost to a workspace card with the same id (not winners; kept for consumers that still read them). */
  readonly shadowed: readonly WalkedAgentCard[]
  readonly unreadable: readonly UnreadableAgentCard[]
  /** Ids with no winner (two apps) or a rejected duplicate (two workspace folders). */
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
        agentId: listedId,
        origin,
        path,
        state: (await exists(path)) ? "unreadable" : "missing",
        error: messageOf(err),
      })
      return undefined
    }
  }

  const workspaceCards = new Map<string, WalkedAgentCard>()
  for (const name of names) {
    const card = await read(join(agentsDir, name, "AGENT.md"), name, { kind: "workspace" })
    if (!card) continue
    if (workspaceCards.has(card.agentId)) {
      conflicts.push({ agentId: card.agentId, origins: [card.origin], error: "duplicate agent id" })
      continue
    }
    workspaceCards.set(card.agentId, card)
  }

  const appCards = new Map<string, WalkedAgentCard[]>()
  for (const app of opts.apps ?? []) {
    for (const ref of app.agents) {
      const card = await read(ref.path, ref.id, { kind: "app", appId: app.appId })
      if (!card) continue
      const list = appCards.get(card.agentId) ?? []
      list.push(card)
      appCards.set(card.agentId, list)
    }
  }

  const cards: WalkedAgentCard[] = [...workspaceCards.values()]
  const shadowed: WalkedAgentCard[] = []
  for (const [agentId, list] of appCards) {
    if (workspaceCards.has(agentId)) {
      shadowed.push(...list)
    } else if (list.length === 1) {
      cards.push(list[0]!)
    } else {
      conflicts.push({
        agentId,
        origins: list.map(card => card.origin),
        error: `agent id shipped by several apps (${list
          .map(card => (card.origin.kind === "app" ? card.origin.appId : "workspace"))
          .join(", ")}): none is kept`,
      })
    }
  }

  return { cards, shadowed, unreadable, conflicts }
}
