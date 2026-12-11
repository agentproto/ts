/**
 * Filesystem persistence for the follow-up ledger: one versioned document,
 * `<home>/followups/ledger.json`, written atomically (write-tmp + rename, the
 * recipe of `approvals/store.ts`) on every mutation, so a follow-up is on disk
 * before `followup_open` returns.
 *
 * The document carries `schemaVersion`. Reading runs the migrations from the
 * file's version up to {@link FOLLOWUP_SCHEMA_VERSION}, in order; a file
 * written by a NEWER daemon is refused rather than read and rewritten
 * (a downgrade must not clobber what it does not understand). Never edit the
 * stored shape ad hoc: add a migration.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { agentprotoHome } from "../agentproto-home.js"
import type { FollowUp } from "./types.js"

export const FOLLOWUP_SCHEMA_VERSION = 1

export interface LineageCounters {
  redates: number
  rerequests: number
}

export interface FollowupDocument {
  schemaVersion: number
  savedAt: string
  followups: FollowUp[]
  lineages: Record<string, LineageCounters>
}

export class FollowupStoreError extends Error {
  readonly name = "FollowupStoreError" as const
  constructor(
    readonly code: "unreadable" | "newer_schema" | "migration_failed",
    message: string,
  ) {
    super(message)
  }
}

export function defaultFollowupsHomeDir(): string {
  return join(agentprotoHome(), "followups")
}

const ledgerPath = (homeDir: string): string => join(homeDir, "ledger.json")

type RawDoc = Record<string, unknown>

/** `migrations[n]` upgrades a document at version n to version n + 1. */
export const FOLLOWUP_MIGRATIONS: Readonly<Record<number, (doc: RawDoc) => RawDoc>> = {
  // v0 -> v1: before the schema was versioned a ledger was a bare array of
  // records (or `{ followups }` without counters). Wrap it and derive the
  // lineage counters from the records.
  0: doc => {
    const list = Array.isArray(doc.followups) ? (doc.followups as FollowUp[]) : []
    const lineages: Record<string, LineageCounters> = {}
    for (const f of list) {
      const lineage = f.lineage ?? f.id
      const cur = lineages[lineage] ?? { redates: 0, rerequests: 0 }
      cur.redates = Math.max(cur.redates, f.redates ?? 0)
      cur.rerequests = Math.max(cur.rerequests, f.rerequests ?? 0)
      lineages[lineage] = cur
    }
    return { ...doc, schemaVersion: 1, followups: list, lineages: (doc.lineages as object | undefined) ?? lineages }
  },
}

/** Bring a parsed document to the current version. Exported for tests. */
export function migrateFollowupDocument(raw: unknown): FollowupDocument {
  let doc: RawDoc = Array.isArray(raw) ? { followups: raw } : raw && typeof raw === "object" ? { ...(raw as RawDoc) } : {}
  let version = typeof doc.schemaVersion === "number" ? doc.schemaVersion : 0
  if (version > FOLLOWUP_SCHEMA_VERSION) {
    throw new FollowupStoreError(
      "newer_schema",
      `follow-up ledger is schema v${version}, this daemon understands up to v${FOLLOWUP_SCHEMA_VERSION}; refusing to read or overwrite it`,
    )
  }
  while (version < FOLLOWUP_SCHEMA_VERSION) {
    const step = FOLLOWUP_MIGRATIONS[version]
    if (!step) throw new FollowupStoreError("migration_failed", `no migration from follow-up schema v${version}`)
    doc = step(doc)
    version = typeof doc.schemaVersion === "number" ? doc.schemaVersion : version + 1
  }
  return {
    schemaVersion: FOLLOWUP_SCHEMA_VERSION,
    savedAt: typeof doc.savedAt === "string" ? doc.savedAt : new Date(0).toISOString(),
    followups: Array.isArray(doc.followups) ? (doc.followups as FollowUp[]) : [],
    lineages: (doc.lineages as Record<string, LineageCounters> | undefined) ?? {},
  }
}

/** Read the ledger; a missing file is an empty ledger. Throws
 *  {@link FollowupStoreError} for a file it must not touch. */
export function readFollowupDocument(homeDir: string): FollowupDocument {
  const path = ledgerPath(homeDir)
  if (!existsSync(path)) return migrateFollowupDocument({ schemaVersion: FOLLOWUP_SCHEMA_VERSION })
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"))
  } catch (err) {
    throw new FollowupStoreError("unreadable", `follow-up ledger at ${path} is not valid JSON: ${(err as Error).message}`)
  }
  return migrateFollowupDocument(parsed)
}

export function writeFollowupDocument(homeDir: string, doc: FollowupDocument): void {
  const path = ledgerPath(homeDir)
  mkdirSync(homeDir, { recursive: true })
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
  renameSync(tmp, path)
}
