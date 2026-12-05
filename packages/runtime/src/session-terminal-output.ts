/**
 * Pure helpers over a session's terminal output: bracketed-paste mode
 * tracking and wrapping for terminal input, visible-paint detection, ANSI
 * stripping, and the heuristic that spots a trailing clarifying question in
 * an agent transcript. None of them touch registry state. Extracted from
 * `sessions.ts`, which re-exports the public names.
 */

import type { SessionAwaitingQuestion } from "./session-event-bus.js"

/** Bracketed-paste mode as last observed in a PTY's OUTPUT stream.
 *  `"unknown"` means neither `\x1b[?2004h` nor `\x1b[?2004l` has been seen
 *  yet for this session — callers must treat unknown the same as "off"
 *  (i.e. never wrap) to avoid a regression for sessions/shells that don't
 *  use bracketed paste at all. */
export type BracketedPasteMode = "on" | "off" | "unknown"

/** Scanner state threaded across `pty.onData` chunks. `carry` holds a
 *  trailing partial escape sequence (starting at the last unmatched
 *  `\x1b` in the chunk) that MIGHT be completed by the next chunk — PTY
 *  output is not guaranteed to deliver a full `\x1b[?2004h`/`\x1b[?2004l`
 *  sequence in one `onData` callback. */
export interface BracketedPasteScanState {
  mode: BracketedPasteMode
  carry: string
}

const BRACKETED_PASTE_ON = "\x1b[?2004h"
const BRACKETED_PASTE_OFF = "\x1b[?2004l"

/** True iff `candidate` is a non-empty, strict prefix of `full` — used to
 *  decide whether a chunk's unmatched tail could be the START of one of
 *  the two bracketed-paste sequences split across an `onData` boundary. */
function isStrictPrefixOf(candidate: string, full: string): boolean {
  return candidate.length > 0 && candidate.length < full.length && full.startsWith(candidate)
}

/** Update bracketed-paste scan state with one more chunk of PTY OUTPUT
 *  bytes (decoded latin1 so escape bytes round-trip 1-to-1). Scans left to
 *  right for `\x1b[?2004h` (paste mode ON) / `\x1b[?2004l` (paste mode
 *  OFF) — the LAST one seen wins, matching how a real terminal's mode
 *  flag works. Any trailing bytes that could still be the start of one of
 *  those two sequences (i.e. begin at the last unmatched `\x1b` and are a
 *  strict prefix of either) are carried forward into the next call rather
 *  than discarded, so a sequence split across two chunks is still
 *  detected. Pure function — no session/registry access — so it's
 *  directly unit-testable. */
export function scanBracketedPaste(
  state: BracketedPasteScanState,
  chunk: Buffer
): BracketedPasteScanState {
  const text = state.carry + chunk.toString("latin1")
  let mode = state.mode
  let matchEnd = 0
  let i = 0
  while (i < text.length) {
    if (text.startsWith(BRACKETED_PASTE_ON, i)) {
      mode = "on"
      i += BRACKETED_PASTE_ON.length
      matchEnd = i
      continue
    }
    if (text.startsWith(BRACKETED_PASTE_OFF, i)) {
      mode = "off"
      i += BRACKETED_PASTE_OFF.length
      matchEnd = i
      continue
    }
    i++
  }
  const tail = text.slice(matchEnd)
  const escIdx = tail.lastIndexOf("\x1b")
  let carry = ""
  if (escIdx !== -1) {
    const candidate = tail.slice(escIdx)
    if (
      isStrictPrefixOf(candidate, BRACKETED_PASTE_ON) ||
      isStrictPrefixOf(candidate, BRACKETED_PASTE_OFF)
    ) {
      carry = candidate
    }
  }
  return { mode, carry }
}

/** Decide whether `terminal_input`'s `text` needs the bracketed-paste
 *  wrapper (`\x1b[200~`…`\x1b[201~`) before the isolated Enter CR. Only
 *  wraps when BOTH the text is multi-line (a lone `\n` in single-line text
 *  is not what bracketed paste guards against) AND the session's last
 *  observed mode is `"on"` — `"unknown"` (never seen either sequence) and
 *  `"off"` both take the no-wrap path, so a shell/TUI that never emits
 *  `2004h` at all sees byte-for-byte the same behavior as before this
 *  fix. */
export function shouldWrapBracketedPaste(mode: BracketedPasteMode, text: string): boolean {
  return mode === "on" && text.includes("\n")
}

/**
 * True when a PTY chunk paints something visible: text after dropping OSC
 * sequences (window-title updates), CSI sequences (cursor moves, colours,
 * mode toggles) and bare ESC pairs. Some TUIs emit such invisible chunks
 * forever while idle — Hermes rewrites its window title with a clock every
 * second — so "no bytes for N ms" would never read as idle; "no visible paint
 * for N ms" does, while a working TUI (spinner, streamed tokens) keeps
 * painting visible characters.
 */
export function hasVisiblePaint(chunk: string): boolean {
  const stripped = chunk
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    // Remaining two-byte escapes: charset designators (ESC ( X / ESC ) X) and
    // ESC + one of `@`–`Z`, `\`, `]`–`_` (Fe), `=` / `>` (keypad modes).
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b[()][0-9A-Za-z]|\x1b[@-Z\\-_=>]/g, "")
  // eslint-disable-next-line no-control-regex
  return /[^\s\x00-\x1f\x7f]/.test(stripped)
}

/** Wrap `text` in the bracketed-paste markers. Callers should gate this
 *  with `shouldWrapBracketedPaste` first. */
export function wrapBracketedPaste(text: string): string {
  return `\x1b[200~${text}\x1b[201~`
}

/** One-stop call for every terminal-input entry point (MCP `terminal_input`,
 *  `POST /sessions/:id/terminal/input`, and the PTY WebSocket `{kind:
 *  "input"}` frame) — reads the session's tracked bracketed-paste mode off
 *  `registry` and returns `text` wrapped in `\x1b[200~`…`\x1b[201~` when
 *  (and only when) that's warranted (`shouldWrapBracketedPaste`'s rule).
 *  Centralizing this here means the three call sites can never drift out
 *  of sync on the wrap decision. */
export function applyBracketedPasteWrap(
  registry: { getBracketedPasteMode(id: string): BracketedPasteMode },
  sessionId: string,
  text: string
): string {
  const mode = registry.getBracketedPasteMode(sessionId)
  return shouldWrapBracketedPaste(mode, text) ? wrapBracketedPaste(text) : text
}

/** Strip CSI / SGR ANSI sequences so resume-pattern matching works
 *  on dim/coloured output. Liberal regex covering most cases — we
 *  don't need byte-perfect parsing here. */
export function stripAnsiCodes(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
}

/** Lines the ring buffer itself injects (turn separators, [tool] /
 *  [thought] / [awaiting input] markers) — never real transcript content,
 *  so the heuristic below skips them when looking for a trailing question. */
const SYNTHETIC_LINE = /^(?:──|\[)/

const OPTION_LINE_PATTERN = /^(?:[-*•]|\d+[.)]|[a-zA-Z][.)])\s+(.+)$/

/** Best-effort fallback for drivers that never report a structured
 *  "agent-prompt" (i.e. every currently-supported adapter — none emits
 *  ACP's `requestPermission` as a surfaced clarifying question today, they
 *  auto-answer it). A clarifying question's shape in a transcript is the
 *  question line followed by its enumerated options ("1. yes", "- retry",
 *  "a) skip", ...), so this scans backwards from the end of the transcript
 *  collecting a trailing run of option-shaped lines, then checks whether
 *  the line just before that run ends in "?". Always tagged
 *  `source: "heuristic"` so callers know this is a guess, not an
 *  authoritative signal. */
export function deriveHeuristicQuestion(
  recentLines: string[],
): SessionAwaitingQuestion | undefined {
  const visible = recentLines
    .map(stripAnsiCodes)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !SYNTHETIC_LINE.test(l))
  if (visible.length === 0) return undefined

  const options: string[] = []
  let i = visible.length - 1
  while (i >= 0 && options.length < 6) {
    const m = OPTION_LINE_PATTERN.exec(visible[i]!)
    if (!m) break
    options.unshift(m[1]!.trim())
    i--
  }
  if (i < 0) return undefined
  const candidate = visible[i]!
  if (!candidate.endsWith("?")) return undefined
  return {
    text: candidate,
    ...(options.length > 0 ? { options } : {}),
    source: "heuristic",
    kind: "harness",
  }
}
