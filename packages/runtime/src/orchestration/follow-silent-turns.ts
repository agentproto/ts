/**
 * Silent-turn recognition for session follows.
 *
 * A followed agent that has nothing to report may still complete a normal
 * turn: it notes something (a message, a quick check) and ends with an agreed
 * no-op phrase (`RIEN`) or after calling a tool that means "skip this turn".
 * The runtime already flags a turn with NO output at all (`empty`) and a turn
 * that acknowledged its wake through `inbox_ack({ noop: true })` (`silent`);
 * this module adds the same notion for the other two shapes, WITHOUT hardcoding
 * any product's wording: the marker phrases and tool names are configurable
 * (daemon `follow.silentTurns` + per-follow `silentTurns`).
 *
 * A silent turn is never one that asks a question, is awaiting input, errored
 * or was interrupted. `pr-opened`/`pr-merged` are separate events and are
 * never touched by this filter: it only ever drops a `turn-end`.
 */

export interface FollowSilentTurnsInput {
  /** Final assistant messages that mean "nothing to report": matched as the
   *  WHOLE final message, after trimming, collapsing whitespace and ignoring
   *  case. Default none. */
  texts?: string[]
  /** Tool names whose call marks a completed turn as a no-op (`skip_turn`,
   *  ...). Matched against the turn's toolCalls. Default none. */
  tools?: string[]
}

export interface FollowSilentTurnFields {
  awaitingInput?: boolean
  /** A question carried by the turn-end (never silent). */
  question?: unknown
  error?: string
  interrupted?: boolean
  reason?: string
  /** The turn's final assistant message. */
  lastMessage?: string
  /** Tool names the turn called. */
  toolCalls?: string[]
}

export interface ResolvedFollowSilentTurns {
  texts: ReadonlySet<string>
  tools: ReadonlySet<string>
}

const normalize = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase()

function setOf(values: readonly string[] | undefined): Set<string> {
  const out = new Set<string>()
  for (const value of values ?? []) {
    const norm = normalize(value)
    if (norm) out.add(norm)
  }
  return out
}

/** Merge the daemon default and the follow's own markers (union: a follow can
 *  add markers, and `skipEmptyTurns: false` turns the whole filter off). */
export function resolveFollowSilentTurns(
  daemon?: FollowSilentTurnsInput,
  follow?: FollowSilentTurnsInput,
): ResolvedFollowSilentTurns {
  return {
    texts: new Set([...setOf(daemon?.texts), ...setOf(follow?.texts)]),
    tools: new Set([...setOf(daemon?.tools), ...setOf(follow?.tools)]),
  }
}

/** Is this completed turn-end a silent no-op for the given markers? Never
 *  true for an error, an interruption, a non-completed reason, or a turn that
 *  is awaiting input / carries a question. */
export function isSilentTurn(
  fields: FollowSilentTurnFields,
  markers: ResolvedFollowSilentTurns,
): boolean {
  if (markers.texts.size === 0 && markers.tools.size === 0) return false
  if (fields.awaitingInput || fields.question !== undefined) return false
  if (fields.error !== undefined || fields.interrupted === true) return false
  if (fields.reason !== undefined && fields.reason !== "completed") return false
  if (markers.texts.size > 0 && fields.lastMessage !== undefined && markers.texts.has(normalize(fields.lastMessage))) {
    return true
  }
  if (markers.tools.size > 0 && fields.toolCalls?.some(tool => markers.tools.has(normalize(tool)))) {
    return true
  }
  return false
}

/** Does this follow skip `entry` as a silent turn under the given daemon
 *  markers? Only a `turn-end` can be skipped; a follow without
 *  `skipEmptyTurns` never drops it. */
export function followSkipsSilentTurn(
  follow: { skipEmptyTurns: boolean; silentTurns?: FollowSilentTurnsInput } | undefined,
  entry: FollowSilentTurnFields & { event?: string },
  daemon?: FollowSilentTurnsInput,
): boolean {
  if (!follow?.skipEmptyTurns) return false
  if (entry.event !== undefined && entry.event !== "turn-end") return false
  return isSilentTurn(entry, resolveFollowSilentTurns(daemon, follow.silentTurns))
}

/** Keep only the entries no contributing follow skips as a silent turn. The
 *  daemon markers may be a getter so a hot config change is read at flush. */
export function filterSilentEntries<E extends FollowSilentTurnFields & { event?: string; followId?: string }>(
  entries: readonly E[],
  follows: readonly { id: string; skipEmptyTurns: boolean; silentTurns?: FollowSilentTurnsInput }[],
  daemon: FollowSilentTurnsInput | (() => FollowSilentTurnsInput | undefined) | undefined,
): E[] {
  const markers = typeof daemon === "function" ? daemon() : daemon
  return entries.filter(entry => !followSkipsSilentTurn(follows.find(f => f.id === entry.followId), entry, markers))
}

/** The silent-turn fields a batch entry carries over from its signal. */
export function silentTurnFieldsOf(signal: FollowSilentTurnFields): FollowSilentTurnFields {
  return {
    ...(signal.error !== undefined ? { error: signal.error } : {}),
    ...(signal.question !== undefined ? { question: signal.question } : {}),
    ...(signal.interrupted ? { interrupted: true } : {}),
    ...(signal.lastMessage ? { lastMessage: signal.lastMessage } : {}),
    ...(signal.toolCalls?.length ? { toolCalls: signal.toolCalls } : {}),
  }
}
