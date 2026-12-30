/**
 * Which agent session a denied program belongs to.
 *
 * The log names the process that made the access (`accessing`), not a session.
 * The session is found from the process tree, read at once because such a
 * process can be gone in seconds:
 *   1. an ancestor is the adapter process of a live session (the registry knows it);
 *   2. otherwise an ancestor carries the daemon's session marker in its
 *      environment (`AGENTPROTO_SESSION_ID`, the one `process-stats.ts` reads).
 * A hint is accepted only when it names a session the registry knows.
 * Nothing found: the denial is unattributed and never becomes a card.
 */

import type { EnvHintReader, ProcessTableSource, ProcRow } from "../process-stats.js"

const MAX_DEPTH = 32

/** The pid and its ancestors, nearest first, from a process table. Pure. */
export function ancestorsOf(pid: number, table: readonly ProcRow[]): number[] {
  const parent = new Map<number, number>()
  for (const r of table) parent.set(r.pid, r.ppid)
  const chain: number[] = []
  const seen = new Set<number>()
  let cur: number | undefined = pid
  while (cur !== undefined && cur > 1 && !seen.has(cur) && chain.length < MAX_DEPTH) {
    chain.push(cur)
    seen.add(cur)
    cur = parent.get(cur)
  }
  return chain
}

export interface AttributeDeps {
  /** Live sessions' adapter pid → session id. */
  livePids: () => ReadonlyMap<number, string>
  isKnownSession: (id: string) => boolean
  readTable?: ProcessTableSource
  readHints?: EnvHintReader
}

/** The session a pid belongs to, or undefined. Never throws. */
export async function attributeToSession(pid: number | undefined, deps: AttributeDeps): Promise<string | undefined> {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1) return undefined
  try {
    // The real readers are loaded when first needed: nothing of `process-stats` is read at daemon start by this module.
    const table = await (deps.readTable ?? (await import("../process-stats.js")).defaultProcessTableSource)()
    const chain = ancestorsOf(pid, table)
    if (chain.length === 0) return undefined
    const live = deps.livePids()
    for (const p of chain) {
      const id = live.get(p)
      if (id !== undefined) return id
    }
    const hints = await (deps.readHints ?? (await import("../process-stats.js")).defaultEnvHintReader)(chain)
    for (const p of chain) {
      const hint = hints.get(p)
      if (hint !== undefined && deps.isKnownSession(hint)) return hint
    }
  } catch {
    // a table or env that cannot be read is "not attributed"
  }
  return undefined
}
