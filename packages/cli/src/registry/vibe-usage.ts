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
 * Two properties of the journal shape the reader:
 *
 *   - The counts are PER COMPLETION, so they are summed here. `input_tokens`
 *     of one completion is the whole prompt it sent, cached part included, and
 *     `total_tokens` is `input_tokens + output_tokens`.
 *   - `output_tokens` INCLUDES `reasoning_tokens` (no completion in a corpus of
 *     38k observed across 1.3k sessions has reasoning above output), so the
 *     reader reports `outputIncludesReasoning: true` and the runtime can take
 *     the visible-output count as `output − reasoning`.
 *
 * Reads are incremental, like the claude-code reader: the daemon polls this
 * every few seconds, so each journal file keeps a byte offset and its own
 * running sum, and only the appended tail is parsed on the next call. Vibe
 * rotates the journal — old files are deleted, not rewritten — so a file that
 * disappears from the directory has its sum folded into a per-session
 * `vanished` total instead of vanishing with it. That total is in-memory: a
 * daemon restarted after a rotation starts from the files that are still
 * there.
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
  hasCached?: boolean
  hasCacheWrite?: boolean
  hasReasoning?: boolean
}

/** Everything known about one session's journal directory. */
interface SessionState {
  /** Live journal files, by absolute path. */
  files: Map<string, FileState>
  /** Sums of files that were rotated away after this process read them. */
  vanished: Omit<FileState, "offset">
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined

function emptyFileState(offset = 0): FileState {
  return { offset, input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, completions: 0 }
}

/**
 * Fold one journal line into `state`. Records that are not a completion
 * result with a usage object are ignored — the journal also carries intents,
 * projections, tool results and hooks, none of which report tokens.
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
    payload?: { result?: { result?: { usage?: unknown } } }
  }
  if (r.type !== "action_result") return
  const usage = r.payload?.result?.result?.usage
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
  if (cached !== undefined) state.hasCached = true
  if (cacheWrite !== undefined) state.hasCacheWrite = true
  if (reasoning !== undefined) state.hasReasoning = true
}

/** Bring one file's state up to date with the file on disk. Returns
 *  undefined when the file is gone. */
async function refreshFile(path: string, previous: FileState | undefined): Promise<FileState | undefined> {
  let size: number
  try {
    size = (await stat(path)).size
  } catch {
    return undefined
  }
  // Shrunk = rewritten, start over (Vibe rotates by creating a new file, so
  // this is the belt-and-braces path, not the rotation path).
  let state = !previous || size < previous.offset ? emptyFileState() : previous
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

async function refreshJournalDir(
  dir: string,
  previous: SessionState | undefined,
): Promise<SessionState | undefined> {
  let names: string[]
  try {
    names = (await readdir(dir)).filter(n => n.endsWith(".jsonl")).sort()
  } catch {
    // No journal (yet, or ever): nothing to report, and the caller must not
    // keep a stale offset for a directory that may come back later.
    sessionStates.delete(dir)
    return undefined
  }
  const state: SessionState = previous ?? {
    files: new Map(),
    vanished: { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, completions: 0 },
  }
  const live = new Set(names.map(n => join(dir, n)))
  // Rotation: a file we had already read is gone. Its tokens were real, so
  // keep them rather than letting the session's total drop.
  for (const [path, file] of [...state.files]) {
    if (live.has(path)) continue
    state.vanished.input += file.input
    state.vanished.cached += file.cached
    state.vanished.cacheWrite += file.cacheWrite
    state.vanished.output += file.output
    state.vanished.reasoning += file.reasoning
    state.vanished.completions += file.completions
    if (file.hasCached) state.vanished.hasCached = true
    if (file.hasCacheWrite) state.vanished.hasCacheWrite = true
    if (file.hasReasoning) state.vanished.hasReasoning = true
    state.files.delete(path)
  }
  for (const path of live) {
    const file = await refreshFile(path, state.files.get(path))
    if (file) state.files.set(path, file)
  }
  sessionStates.set(dir, state)
  return state
}

/** Sum every file still present plus everything rotated away. */
function project(state: SessionState): VibeUsage | null {
  let input = state.vanished.input
  let cached = state.vanished.cached
  let cacheWrite = state.vanished.cacheWrite
  let output = state.vanished.output
  let reasoning = state.vanished.reasoning
  let completions = state.vanished.completions
  let hasCached = state.vanished.hasCached === true
  let hasCacheWrite = state.vanished.hasCacheWrite === true
  let hasReasoning = state.vanished.hasReasoning === true
  for (const file of state.files.values()) {
    input += file.input
    cached += file.cached
    cacheWrite += file.cacheWrite
    output += file.output
    reasoning += file.reasoning
    completions += file.completions
    if (file.hasCached) hasCached = true
    if (file.hasCacheWrite) hasCacheWrite = true
    if (file.hasReasoning) hasReasoning = true
  }
  // Nothing recognised: the caller must see "no usage", not a block of zeros.
  if (completions === 0) return null
  const out: VibeUsage = {}
  // `input_tokens` is the whole prompt of the completion, cache included;
  // `tokensIn` is uncached input, the same convention every other reader
  // follows (see `UsageReadResult`).
  if (hasCached) {
    out.tokensIn = Math.max(0, input - cached)
    out.cacheReadTokens = cached
  } else {
    out.tokensIn = input
  }
  if (hasCacheWrite) out.cacheWriteTokens = cacheWrite
  out.tokensOut = output
  if (hasReasoning) out.reasoningTokens = reasoning
  // Observed on every completion in a large corpus: reasoning is billed and
  // counted inside the output count.
  out.outputIncludesReasoning = true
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
