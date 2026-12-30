import { createHash, randomUUID } from "node:crypto"
import { closeSync, linkSync, openSync, readFileSync, writeFileSync } from "node:fs"
import { ensurePrivateFileModeSync, writeFileDurableSync } from "../durable-file.js"
import { readApprovalBotAliases } from "../operator-proof/owner-keys.js"
import type { InboundEndpoint, InboundEndpointStore } from "./inbound-endpoints.js"

type ApprovalState = "owner-proven" | "carried-over"

interface AcceptedEntry {
  /** The entries file key, with the original slug recorded if it differs. */
  slug: string
  entrySlug?: string
  provider: "telegram"
  alias: string
  secretHash: string
  state: ApprovalState
}

interface Migration {
  version: 1
  complete: boolean
  accepted: AcceptedEntry[]
  candidates: AcceptedEntry[]
  previous?: AcceptedEntry
}

const optionalCommand = "To secure this webhook, run agentproto approvals secure-webhook."

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex")
}

function record(slug: string, entry: InboundEndpoint | undefined, state: ApprovalState): AcceptedEntry | undefined {
  if (entry?.provider !== "telegram" ||
      typeof entry.alias !== "string" || typeof entry.secret !== "string" || !entry.secret) return undefined
  return {
    slug, provider: entry.provider, alias: entry.alias, secretHash: hashSecret(entry.secret), state,
    ...(entry.slug !== slug ? { entrySlug: entry.slug } : {}),
  }
}

function validRecord(entry: AcceptedEntry | null): boolean {
  return entry !== null && typeof entry === "object" && typeof entry.slug === "string" &&
    (entry.entrySlug === undefined || typeof entry.entrySlug === "string") &&
    entry.provider === "telegram" && typeof entry.alias === "string" && typeof entry.secretHash === "string" &&
    /^[a-f0-9]{64}$/.test(entry.secretHash) && (entry.state === "owner-proven" || entry.state === "carried-over")
}

function validTransition(data: Migration): boolean {
  const previous = data.previous
  if (previous === undefined) return true
  if (!validRecord(previous)) return false
  const next = data.accepted.find(entry => entry.slug === previous.slug)
  return next?.state === "owner-proven" &&
    differs(previous, next)
}

function differs(a: AcceptedEntry, b: AcceptedEntry): boolean {
  return a.entrySlug !== b.entrySlug || a.alias !== b.alias || a.secretHash !== b.secretHash
}

function preserveDamagedState(path: string): void {
  const backup = `${path}.damaged-${randomUUID()}`
  try {
    linkSync(path, backup)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
  }

  let contents: Buffer
  try {
    contents = readFileSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  const fd = openSync(backup, "wx", 0o600)
  try {
    ensurePrivateFileModeSync(fd)
    writeFileSync(fd, contents, { flush: true })
  } finally {
    closeSync(fd)
  }
}

export function loadApprovalWebhookCompatibility(
  path: string,
  config: string,
  endpoints: Map<string, InboundEndpoint>,
) {
  let persisted: Migration | undefined
  let unreadable = false
  let dirty = false
  let warnedDeferred = false
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Migration | null
    if (data?.version !== 1 || typeof data.complete !== "boolean" ||
        !Array.isArray(data.accepted) || !data.accepted.every(validRecord) ||
        new Set(data.accepted.map(entry => entry.slug)).size !== data.accepted.length ||
        !Array.isArray(data.candidates) || !data.candidates.every(entry => validRecord(entry) && entry.state === "carried-over") ||
        new Set(data.candidates.map(entry => entry.slug)).size !== data.candidates.length || !validTransition(data)) {
      throw new Error("invalid approval webhook state")
    }
    persisted = data
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      unreadable = true
      console.warn("[inbound-endpoints] approval webhook state is unreadable or invalid. Repair the state file and reload to restore its records.")
    }
  }

  let complete = persisted?.complete ?? false
  let accepted = new Map((persisted?.accepted ?? []).map(entry => [entry.slug, entry]))
  let previous: AcceptedEntry | undefined
  let candidates = new Map((persisted?.candidates ?? []).map(entry => [entry.slug, entry]))

  function matches(saved: AcceptedEntry, slug: string, entry: InboundEndpoint): boolean {
    const current = record(slug, entry, saved.state)
    return current !== undefined && saved.slug === slug && saved.provider === current.provider && !differs(saved, current)
  }

  function apply(): void {
    for (const [slug, entry] of endpoints) {
      const match = accepted.get(slug)
      const state = match && matches(match, slug, entry) ? match.state : undefined
      if (state !== match?.state) {
        accepted.delete(slug)
        dirty = true
      }
      if (entry.ownerProof !== (state === "owner-proven" ? true : undefined) ||
          entry.carriedOverApproval !== (state === "carried-over" ? true : undefined)) {
        endpoints.set(slug, {
          ...entry,
          ownerProof: state === "owner-proven" ? true : undefined,
          carriedOverApproval: state === "carried-over" ? true : undefined,
        })
      }
    }
  }

  if (!persisted && !unreadable) {
    for (const [slug, entry] of endpoints) {
      const proven = entry.ownerProof === true ? record(slug, entry, "owner-proven") : undefined
      const candidate = record(slug, entry, "carried-over")
      if (proven) accepted.set(slug, proven)
      else if (entry.approvalWriteVersion === undefined && candidate) candidates.set(slug, candidate)
    }
    dirty = true
  }
  for (const slug of accepted.keys()) {
    if (!endpoints.has(slug)) {
      accepted.delete(slug)
      dirty = true
    }
  }

  function flush(): boolean {
    if (unreadable || !dirty) return true
    const data: Migration = {
      version: 1, complete, accepted: [...accepted.values()], candidates: [...candidates.values()], previous,
    }
    try {
      writeFileDurableSync(path, JSON.stringify(data, null, 2) + "\n")
      dirty = false
      return true
    } catch {
      console.warn("[inbound-endpoints] could not save approval webhook state. The next write or load will retry.")
      return false
    }
  }

  function migrate(): void {
    if (unreadable || complete) return
    const hasTelegram = [...endpoints.values()].some(entry => entry.provider === "telegram")
    const bots = hasTelegram ? readApprovalBotAliases(config) : []
    if (!bots) {
      if (!warnedDeferred) console.warn("[inbound-endpoints] approval webhook migration deferred until the approval configuration can be read.")
      warnedDeferred = true
      return
    }
    for (const [slug, candidate] of candidates) {
      const entry = endpoints.get(slug)
      if (entry && bots.includes(candidate.alias.toLowerCase()) && matches(candidate, slug, entry)) {
        accepted.set(slug, candidate)
      }
    }
    candidates.clear()
    complete = true
    dirty = true
    apply()
  }

  // A staged write can leave either definition on disk. Keep only the matching one.
  if (persisted?.previous) {
    const saved = persisted.previous
    const entry = endpoints.get(saved.slug)
    if (entry && matches(saved, saved.slug, entry)) accepted.set(saved.slug, saved)
    dirty = true
  }

  apply()
  migrate()
  flush()
  return {
    checkpoint(): () => void {
      const saved = {
        accepted: new Map(accepted), candidates: new Map(candidates),
        previous, complete, unreadable, dirty, warnedDeferred,
      }
      return () => {
        // A staged file may already be durable. On restart its transition
        // resolves against the definition that actually reached disk.
        accepted = saved.accepted
        candidates = saved.candidates
        previous = saved.previous
        complete = saved.complete
        unreadable = saved.unreadable
        dirty = saved.dirty
        warnedDeferred = saved.warnedDeferred
      }
    },
    /** Stage a definition change before saving the entries file. */
    update(slug: string, entry?: InboundEndpoint): boolean {
      const next = entry?.ownerProof === true ? record(slug, entry, "owner-proven") : undefined
      if (unreadable) {
        if (!next) return true
        try {
          preserveDamagedState(path)
        } catch {
          console.warn("[inbound-endpoints] could not preserve the damaged approval webhook state.")
          return false
        }
        unreadable = false
        complete = true
        accepted.clear()
        candidates.clear()
      }
      const current = accepted.get(slug)
      if (previous?.slug === slug) {
        if (!next || !differs(previous, next)) previous = undefined
      } else if (!previous && next && current && differs(current, next)) {
        previous = current
      }
      if (next) accepted.set(slug, next)
      else accepted.delete(slug)
      candidates.delete(slug)
      dirty = true
      return true
    },
    finish(): void {
      if (!previous) return
      previous = undefined
      dirty = true
      flush()
    },
    flush(): boolean {
      migrate()
      return flush()
    },
  }
}

export function approvalWebhookWarnings(store: InboundEndpointStore): { kind: string; sessionId: string; message: string }[] {
  if (!store.list().some(entry => entry.enabled && entry.carriedOverApproval === true)) return []
  return [{
    kind: "approval_webhook_carried_over", sessionId: "",
    message: `An existing Telegram approval webhook is still in use. ${optionalCommand}`,
  }]
}
