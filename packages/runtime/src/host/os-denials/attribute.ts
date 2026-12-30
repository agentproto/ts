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
 *   3. a job started with `launchctl submit` has neither: it hangs off launchd
 *      and carries no marker. Its pid is looked up in `launchctl list`, and its
 *      label names the session: `sh.agentproto.<session>.` in front of it, or,
 *      failing that, the ONE live session whose own output shows that label in
 *      a `launchctl` command. Two sessions showing it is "not attributed".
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
  /** `pid → launchd label` for the given pids. Default: `launchctl list`. */
  readLabels?: (pids: readonly number[]) => Promise<Map<number, string>>
  /** Live sessions' ids, to look for a label in their output. */
  liveSessionIds?: () => readonly string[]
  /** Last lines of a session's output. */
  readTail?: (sessionId: string, lastN: number) => string[]
}

const LABEL_PREFIX_RE = /^sh\.agentproto\.([A-Za-z0-9_-]+?)\./

/** `launchctl list` output (`PID<TAB>Status<TAB>Label`) → label by pid. Pure. */
export function parseLaunchctlList(text: string): Map<number, string> {
  const out = new Map<number, string>()
  for (const line of text.split("\n")) {
    const m = /^(\d+)\t-?\d+\t(\S+)$/.exec(line)
    if (m) out.set(Number(m[1]), m[2]!)
  }
  return out
}

async function defaultReadLabels(pids: readonly number[]): Promise<Map<number, string>> {
  const { execFile } = await import("node:child_process")
  const text = await new Promise<string>((resolve, reject) => {
    execFile("/bin/launchctl", ["list"], { timeout: 5_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
  })
  const all = parseLaunchctlList(text)
  return new Map([...all].filter(([pid]) => pids.includes(pid)))
}

/** The session a launchd label points at, or undefined. Pure over its readers. */
export function sessionOfLabel(label: string, deps: Pick<AttributeDeps, "isKnownSession" | "liveSessionIds" | "readTail">): string | undefined {
  const m = LABEL_PREFIX_RE.exec(label)
  if (m && deps.isKnownSession(m[1]!)) return m[1]
  if (!deps.liveSessionIds || !deps.readTail || label.length < 4) return undefined
  const hits = deps.liveSessionIds().filter(id => deps.readTail!(id, 200).some(l => l.includes("launchctl") && l.includes(label)))
  return hits.length === 1 ? hits[0] : undefined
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
    const labels = await (deps.readLabels ?? defaultReadLabels)(chain)
    for (const p of chain) {
      const label = labels.get(p)
      const id = label === undefined ? undefined : sessionOfLabel(label, deps)
      if (id !== undefined) return id
    }
  } catch {
    // a table or env that cannot be read is "not attributed"
  }
  return undefined
}
