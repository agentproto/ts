/**
 * Real per-completion usage for a `mistral-vibe` session, read from Vibe's
 * own journal.
 *
 * Over ACP, Vibe's `usage_update` frames carry cumulative `tokensIn`,
 * `tokensOut` and `cacheReadTokens` at turn end only, and never
 * `reasoningTokens` — so a session's reasoning throughput cannot be derived
 * from the stream, and a turn in flight shows nothing until it closes. Vibe
 * itself records every completion with its own accounting, in
 * `<VIBE_HOME>/logs/session/unified/<sessionId>/journal/*.jsonl`
 * (`VIBE_HOME` defaults to `~/.vibe`):
 *
 *   `type: "action_result"` with `payload.result.type: "completion_succeeded"`
 *   carries `payload.result.result.usage` —
 *   `input_tokens`, `output_tokens`, `reasoning_tokens`, `cached_input_tokens`,
 *   `cache_write_tokens`, `total_tokens` — plus `finish_reason`.
 *
 * The session id the daemon hands the reader (`adapterSessionId`) IS that
 * directory name.
 *
 * Three properties of the journal shape the reader:
 *
 *   - The counts are PER COMPLETION, so they are summed here. `input_tokens`
 *     of one completion is the whole prompt it sent, cache reads and cache
 *     writes INCLUDED (`total_tokens` is `input_tokens + output_tokens`), so
 *     `tokensIn` is reported net of both — the convention every other reader
 *     follows, and what keeps a cached prompt from being priced as fresh
 *     input twice.
 *   - `output_tokens` INCLUDES `reasoning_tokens` (no completion in a corpus of
 *     38k observed across 1.3k sessions has reasoning above output), so the
 *     reader reports `outputIncludesReasoning: true` and the runtime can take
 *     the visible-output count as `output − reasoning`.
 *   - Only `completion_succeeded` rows carry usage — the 124
 *     `completion_failed` rows in that corpus carry none — so only those count.
 *     Counting any `action_result` with a `usage` object would let a future
 *     variant of a different shape read as tokens.
 *
 * Reads are incremental, like the claude-code reader: the daemon polls this
 * every few seconds, so each journal file keeps a byte offset and its own
 * running sum, and only the appended tail is parsed on the next call. Vibe
 * rotates the journal — old files are deleted, not rewritten — so a file that
 * disappears from the directory has its sum folded into a per-session
 * `vanished` total instead of vanishing with it. That total is in-memory: a
 * daemon restarted after a rotation starts from the files that are still
 * there.
 *
 * Two reads CAN overlap in practice: the daemon's 5 s live poller can already
 * be awaiting this reader when a turn ends and the turn-end refresh reads
 * again. So a refresh never mutates the state another call is holding — it
 * derives a new one from the previous and commits it only if nobody committed
 * in between — and the same bytes are therefore never folded twice. An
 * overlapped call returns whatever the winner committed; anything appended
 * after the winner's read is picked up by the next poll.
 */
import { open, readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

/** Cumulative token usage for one mistral-vibe session. Fields are omitted
 *  when no completion reported them (never zero-filled). */
export interface VibeUsage {
  tokensIn?: number
  tokensOut?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  outputIncludesReasoning?: true
}

/** One file's running sum, plus the cursor that produced it. */
interface FileState {
  /** Byte offset just past the last complete (newline-terminated) line. */
  offset: number
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  completions: number
  /** Whether any completion here carried the field at all: a count the
   *  provider never reports must stay absent, and one it reports as 0 is a
   *  measured zero. */
  hasInput?: boolean
  hasOutput?: boolean
  hasCached?: boolean
  hasCacheWrite?: boolean
  hasReasoning?: boolean
}

/** Everything known about one session's journal directory. */
interface SessionState {
  /** Live journal files, by absolute path. Never mutated once committed. */
  files: Map<string, FileState>
  /** Sums of files that were rotated away after this process read them. */
  vanished: Omit<FileState, "offset">
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined

function emptySums(): Omit<FileState, "offset"> {
  return {
    input: 0,
    cached: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    completions: 0,
  }
}

function emptyFileState(offset = 0): FileState {
  return { offset, ...emptySums() }
}

/**
 * Fold one journal line into `state`. Only a `completion_succeeded` result
 * with a recognised usage object counts — the journal also carries intents,
 * projections, tool results, hooks and failed completions, none of which
 * report tokens.
 */
function foldLine(state: FileState, line: string): void {
  const trimmed = line.trim()
  if (!trimmed) return
  let record: unknown
  try {
    record = JSON.parse(trimmed)
  } catch {
    return
  }
  if (!record || typeof record !== "object") return
  const r = record as {
    type?: unknown
    payload?: { result?: { type?: unknown; result?: { usage?: unknown } } }
  }
  if (r.type !== "action_result") return
  if (r.payload?.result?.type !== "completion_succeeded") return
  const usage = r.payload.result.result?.usage
  if (!usage || typeof usage !== "object") return
  const u = usage as Record<string, unknown>
  const input = num(u.input_tokens)
  const output = num(u.output_tokens)
  const reasoning = num(u.reasoning_tokens)
  const cached = num(u.cached_input_tokens)
  const cacheWrite = num(u.cache_write_tokens)
  // A usage object with no token count at all is not a recognised shape;
  // counting it as a completion would let an unknown format read as zeros.
  if (input === undefined && output === undefined && reasoning === undefined) return
  state.completions += 1
  state.input += input ?? 0
  state.output += output ?? 0
  state.reasoning += reasoning ?? 0
  state.cached += cached ?? 0
  state.cacheWrite += cacheWrite ?? 0
  if (input !== undefined) state.hasInput = true
  if (output !== undefined) state.hasOutput = true
  if (cached !== undefined) state.hasCached = true
  if (cacheWrite !== undefined) state.hasCacheWrite = true
  if (reasoning !== undefined) state.hasReasoning = true
}

/** Bring one file's state up to date with the file on disk, WITHOUT mutating
 *  the state the caller passed: an overlapped read still holding `previous`
 *  must not see its own cursor move under it. Returns undefined when the file
 *  is gone. */
async function refreshFile(
  path: string,
  previous: FileState | undefined,
): Promise<FileState | undefined> {
  let size: number
  try {
    size = (await stat(path)).size
  } catch {
    return undefined
  }
  // Shrunk = rewritten, start over (Vibe rotates by creating a new file, so
  // this is the belt-and-braces path, not the rotation path).
  let state = !previous || size < previous.offset ? emptyFileState() : { ...previous }
  if (size === state.offset) return state
  const start = state.offset
  const fh = await open(path, "r")
  try {
    const len = size - start
    const buf = Buffer.alloc(len)
    const { bytesRead } = await fh.read(buf, 0, len, start)
    // Only consume through the last newline: whatever follows is a line still
    // being written, re-read whole next time (cutting on a byte boundary
    // could also split a multi-byte character).
    const end = buf.subarray(0, bytesRead).lastIndexOf(0x0a)
    if (end < 0) return state
    state.offset = start + end + 1
    for (const line of buf.subarray(0, end).toString("utf8").split("\n")) foldLine(state, line)
  } finally {
    await fh.close()
  }
  return state
}

/** Incremental state, keyed by journal directory. */
const sessionStates = new Map<string, SessionState>()

/**
 * Read one session's journal directory and commit the new state. Derives a
 * fresh {@link SessionState} (so a concurrent caller's copy is untouched) and
 * commits it only when the map still holds the state this call started from:
 * an overlapped read (the live poller, the turn-end refresh) then returns the
 * committed state instead of overwriting a newer cursor with an older one —
 * which is what would make the same bytes fold twice.
 */
async function refreshJournalDir(
  dir: string,
  previous: SessionState | undefined,
): Promise<SessionState | undefined> {
  let names: string[]
  try {
    names = (await readdir(dir)).filter(n => n.endsWith(".jsonl")).sort()
  } catch {
    // No journal (yet, or ever): nothing to report, and the caller must not
    // keep a stale cursor for a directory that may come back later.
    if ((sessionStates.get(dir) ?? undefined) === previous) sessionStates.delete(dir)
    return undefined
  }
  const live = new Set(names.map(n => join(dir, n)))
  const vanished = { ...(previous?.vanished ?? emptySums()) }
  // Rotation: a file we had already read is gone. Its tokens were real, so
  // keep them rather than letting the session's total drop.
  for (const [path, file] of previous?.files ?? new Map<string, FileState>()) {
    if (live.has(path)) continue
    vanished.input += file.input
    vanished.cached += file.cached
    vanished.cacheWrite += file.cacheWrite
    vanished.output += file.output
    vanished.reasoning += file.reasoning
    vanished.completions += file.completions
    if (file.hasInput) vanished.hasInput = true
    if (file.hasOutput) vanished.hasOutput = true
    if (file.hasCached) vanished.hasCached = true
    if (file.hasCacheWrite) vanished.hasCacheWrite = true
    if (file.hasReasoning) vanished.hasReasoning = true
  }
  const files = new Map<string, FileState>()
  for (const path of live) {
    const file = await refreshFile(path, previous?.files.get(path))
    if (file) files.set(path, file)
  }
  const next: SessionState = { files, vanished }
  if ((sessionStates.get(dir) ?? undefined) === previous) sessionStates.set(dir, next)
  return sessionStates.get(dir) ?? next
}

/** Sum every file still present plus everything rotated away. */
function project(state: SessionState): VibeUsage | null {
  const sums = { ...state.vanished }
  for (const file of state.files.values()) {
    sums.input += file.input
    sums.cached += file.cached
    sums.cacheWrite += file.cacheWrite
    sums.output += file.output
    sums.reasoning += file.reasoning
    sums.completions += file.completions
    if (file.hasInput) sums.hasInput = true
    if (file.hasOutput) sums.hasOutput = true
    if (file.hasCached) sums.hasCached = true
    if (file.hasCacheWrite) sums.hasCacheWrite = true
    if (file.hasReasoning) sums.hasReasoning = true
  }
  // Nothing recognised: the caller must see "no usage", not a block of zeros.
  if (sums.completions === 0) return null
  const out: VibeUsage = {}
  if (sums.hasInput) {
    // `input_tokens` is the whole prompt of the completion, cache reads and
    // cache writes included; `tokensIn` is uncached input, so both are taken
    // back out (each only if the provider reported it at all).
    const cached = sums.hasCached ? sums.cached : 0
    const cacheWrite = sums.hasCacheWrite ? sums.cacheWrite : 0
    out.tokensIn = Math.max(0, sums.input - cached - cacheWrite)
  }
  if (sums.hasCached) out.cacheReadTokens = sums.cached
  if (sums.hasCacheWrite) out.cacheWriteTokens = sums.cacheWrite
  if (sums.hasOutput) {
    out.tokensOut = sums.output
    // Observed on every completion in a large corpus: reasoning is billed and
    // counted inside the output count.
    out.outputIncludesReasoning = true
  }
  if (sums.hasReasoning) out.reasoningTokens = sums.reasoning
  return out
}

/** Candidate Vibe homes, in the order the read tries them. */
function vibeHomes(ctx?: { configDir?: string }): string[] {
  const homes: string[] = []
  if (ctx?.configDir) homes.push(resolve(ctx.configDir))
  const env = process.env.VIBE_HOME
  if (env && env.length > 0) homes.push(resolve(env))
  homes.push(resolve(homedir(), ".vibe"))
  return [...new Set(homes)]
}

/**
 * Best-effort cumulative usage for a mistral-vibe session, from its journal.
 * Returns null when no journal (or no completion with a recognised usage
 * object) is found; never throws.
 */
export async function readVibeUsage(
  sessionId: string,
  ctx?: { cwd?: string; configDir?: string },
): Promise<VibeUsage | null> {
  try {
    if (!sessionId) return null
    for (const home of vibeHomes(ctx)) {
      const dir = join(home, "logs", "session", "unified", sessionId, "journal")
      const state = await refreshJournalDir(dir, sessionStates.get(dir))
      if (!state) continue
      const usage = project(state)
      if (usage) return usage
    }
    return null
  } catch {
    return null
  }
}

/** Test hook: drop the incremental parse state. */
export function resetVibeUsageCache(): void {
  sessionStates.clear()
}
