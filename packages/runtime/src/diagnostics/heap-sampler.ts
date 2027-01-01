/**
 * Names what holds the heap, without a snapshot.
 *
 * V8's sampling heap profiler records the allocation stack of one object per
 * `samplingInterval` bytes and forgets it when the object is collected, so its
 * profile is an estimate of the LIVE heap by allocating code. It stays on at
 * negligible cost, and reading it neither copies the heap nor blocks for long,
 * unlike `v8.writeHeapSnapshot`. Only function names, file names and line
 * numbers are reported, never any value.
 */
import { Session } from "node:inspector"

/** `0` turns the sampler off. */
export const HEAP_SAMPLING_ENV = "AGENTPROTO_HEAP_SAMPLING"

const SAMPLING_INTERVAL_BYTES = 512 * 1024
/** Stack frames kept per site, innermost first. */
const FRAMES_PER_SITE = 6

export interface HeapSampler {
  /** The `limit` allocation sites holding the most live bytes, as log text. */
  top(limit?: number): string[]
  stop(): void
}

interface ProfileNode {
  callFrame: { functionName: string; url: string; lineNumber: number }
  selfSize: number
  children: ProfileNode[]
}

const frameLabel = ({ functionName, url, lineNumber }: ProfileNode["callFrame"]): string => {
  const file = url.slice(url.lastIndexOf("/") + 1)
  return `${functionName || "(anonymous)"}${file ? `@${file}:${lineNumber + 1}` : ""}`
}

/** Start sampling, or return nothing when turned off or no inspector is built in. */
export function startHeapSampler(env: NodeJS.ProcessEnv = process.env): HeapSampler | undefined {
  if (env[HEAP_SAMPLING_ENV] === "0") return undefined
  let session: Session
  try {
    session = new Session()
    // In-process only: `connect()` opens no port.
    session.connect()
    session.post("HeapProfiler.startSampling", { samplingInterval: SAMPLING_INTERVAL_BYTES })
  } catch {
    return undefined
  }
  let stopped = false
  return {
    top(limit = 8) {
      if (stopped) return []
      let head: ProfileNode | undefined
      // A same-thread session answers before `post` returns.
      session.post("HeapProfiler.getSamplingProfile", (err, result) => {
        if (!err) head = (result as unknown as { profile: { head: ProfileNode } }).profile.head
      })
      if (!head) return []
      const sites = new Map<string, number>()
      const pending: Array<[ProfileNode, string[]]> = [[head, []]]
      for (let next = pending.pop(); next; next = pending.pop()) {
        const [node, callers] = next
        const stack = [frameLabel(node.callFrame), ...callers].slice(0, FRAMES_PER_SITE)
        if (node.selfSize > 0) {
          const key = stack.join(" < ")
          sites.set(key, (sites.get(key) ?? 0) + node.selfSize)
        }
        for (const child of node.children) pending.push([child, stack])
      }
      return [...sites]
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([stack, bytes]) => `${Math.round(bytes / (1024 * 1024))}MB ${stack}`)
    },
    stop() {
      if (stopped) return
      stopped = true
      session.disconnect()
    },
  }
}
