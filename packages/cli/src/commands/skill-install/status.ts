/**
 * `agentproto install skill/<slug> --status` — per target, the pack version the
 * installer last placed (read from the target's install record) next to the
 * version available from the resolved pack. Read-only.
 */

import { pathExists, readInstallRecord } from "./shared.js"

export interface StatusTarget {
  /** Display name: adapter slug or legacy target name. */
  target: string
  /** Directory holding the install record. Null when the format keeps none. */
  dir: string | null
}

export interface StatusRow {
  target: string
  dir: string | null
  installed: string | null
  available: string | null
  entries: number
  state: "current" | "outdated" | "not-installed" | "untracked" | "unknown" | "no-record"
}

export async function collectSkillStatus(
  targets: readonly StatusTarget[],
  available: string | null,
): Promise<StatusRow[]> {
  const rows: StatusRow[] = []
  for (const t of targets) {
    if (!t.dir) {
      rows.push({ ...t, installed: null, available, entries: 0, state: "untracked" })
      continue
    }
    const rec = await readInstallRecord(t.dir)
    if (!rec && (await pathExists(t.dir))) {
      // Installed before records existed (or by hand): the next install
      // cannot tell which skills it placed, so it prunes nothing.
      rows.push({ ...t, installed: null, available, entries: 0, state: "no-record" })
      continue
    }
    if (!rec) {
      rows.push({ ...t, installed: null, available, entries: 0, state: "not-installed" })
      continue
    }
    const state: StatusRow["state"] =
      rec.packVersion && available
        ? rec.packVersion === available
          ? "current"
          : "outdated"
        : "unknown"
    rows.push({ ...t, installed: rec.packVersion, available, entries: rec.entries.length, state })
  }
  return rows
}

export function formatSkillStatus(rows: readonly StatusRow[]): string {
  if (rows.length === 0) return "No skill install target found.\n"
  return (
    rows
      .map(
        (r) =>
          `  ${r.target}: installed ${r.installed ?? "-"}, available ${r.available ?? "-"} (${r.state})` +
          (r.dir ? ` [${r.dir}]` : ""),
      )
      .join("\n") + "\n"
  )
}
