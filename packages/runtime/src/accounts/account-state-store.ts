import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { agentprotoHome } from "../agentproto-home.js"

/** What was last announced for an account: enough to tell whether it changed. */
export interface AnnouncedState {
  status: string
  loginProblem?: string
}

/** Where the last announced state of each account is kept between daemon runs. */
export interface AccountStateStore {
  /** `undefined` when nothing usable was stored (first run, unreadable file). */
  load(): Promise<Record<string, AnnouncedState> | undefined>
  save(states: Record<string, AnnouncedState>): Promise<void>
}

export function createAccountStateStore(path = join(agentprotoHome(), "account-states.json")): AccountStateStore {
  return {
    async load() {
      try {
        const doc = JSON.parse(await readFile(path, "utf8")) as { version?: unknown; states?: unknown }
        if (doc.version !== 1 || doc.states === null || typeof doc.states !== "object" || Array.isArray(doc.states)) return undefined
        const out: Record<string, AnnouncedState> = {}
        for (const [ref, v] of Object.entries(doc.states as Record<string, unknown>)) {
          const s = v as { status?: unknown; loginProblem?: unknown } | null
          if (typeof s?.status !== "string") continue
          out[ref] = { status: s.status, ...(typeof s.loginProblem === "string" ? { loginProblem: s.loginProblem } : {}) }
        }
        return out
      } catch {
        return undefined
      }
    },
    async save(states) {
      const tmp = `${path}.${process.pid}.tmp`
      await mkdir(dirname(path), { recursive: true })
      await writeFile(tmp, JSON.stringify({ version: 1, states }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
      await rename(tmp, path)
    },
  }
}
