import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { EMPTY_STATE, type WatchState } from "./types.js"

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.AGENTPROTO_HOME ?? join(homedir(), ".agentproto"), "sandbox-watch")
}

const safe = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, "_")

/** Per-box state and hold markers in one directory, so a restarted watcher continues where it stopped. */
export class WatchStore {
  constructor(readonly dir: string) {
    mkdirSync(join(dir, "hold"), { recursive: true })
  }
  private statePath(id: string): string {
    return join(this.dir, `${safe(id)}.state.json`)
  }
  load(id: string): WatchState {
    try {
      const s = JSON.parse(readFileSync(this.statePath(id), "utf8")) as WatchState
      return { ...EMPTY_STATE, ...s, outbox: Array.isArray(s.outbox) ? s.outbox : [] }
    } catch {
      return { ...EMPTY_STATE, outbox: [] }
    }
  }
  save(id: string, state: WatchState): void {
    const p = this.statePath(id)
    writeFileSync(`${p}.tmp`, JSON.stringify(state, null, 1), { mode: 0o600 })
    renameSync(`${p}.tmp`, p)
  }
  private holdPath(id: string): string {
    return join(this.dir, "hold", `${safe(id)}.json`)
  }
  /** Mark a deliberate pause / restore / activation: nothing is triggered until `until` (never open-ended). */
  setHold(id: string, reason: string, until: number): void {
    writeFileSync(this.holdPath(id), JSON.stringify({ reason, until }), { mode: 0o600 })
  }
  releaseHold(id: string): void {
    rmSync(this.holdPath(id), { force: true })
  }
  holdActive(id: string, now: number): { reason: string; until: number } | undefined {
    try {
      const h = JSON.parse(readFileSync(this.holdPath(id), "utf8")) as { reason: string; until: number }
      if (typeof h.until === "number" && h.until > now) return h
      this.releaseHold(id) // expired: monitoring resumes by itself
    } catch {
      /* no marker */
    }
    return undefined
  }
}
