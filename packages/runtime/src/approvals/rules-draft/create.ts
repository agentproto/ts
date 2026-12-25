import { buildDraft, type Draft, type DraftDeps, type DraftRefusal } from "./draft.js"
import type { DraftStore } from "./store.js"

export type CreateDraft = { ok: true; draft: Draft } | DraftRefusal | { ok: false; code: "too_many_drafts"; message: string }

/**
 * Works out the draft of a gesture and keeps it for `owner`, replacing the one that owner had. Nothing is written to the rules.
 * A refusal keeps the owner's earlier draft as it was.
 */
export async function createDraft(deps: DraftDeps, store: DraftStore, owner: string, gesture: unknown): Promise<CreateDraft> {
  const built = await buildDraft(deps, gesture, { id: store.newId(), owner, now: store.now(), ttlMs: store.ttlMs })
  if (!built.ok) return built
  const kept = store.put(built.draft)
  return kept === undefined ? { ok: false, code: "too_many_drafts", message: "drafts of other readers are still waiting: try again in a few minutes" } : { ok: true, draft: kept }
}
