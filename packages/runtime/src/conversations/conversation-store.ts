/**
 * Conversation as pivot: one store abstraction per provider, read on any
 * session. A "conversation" is the provider's own persisted session — the
 * durable object. An agentproto session (ACP or PTY) is just an attachment
 * to it. `CONVERSATION_STORES` is the single source of truth for "where does
 * this provider keep its conversations, and how do I read/attach to one" —
 * `RESUME_STRATEGIES` (resume-strategies.ts) and `EXPORT_STRATEGIES`
 * (transcript-export.ts) are thin adapters over it so the two historically
 * drifted tables can never diverge again.
 */

import { promises as fs, createReadStream, existsSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { createInterface } from "node:readline"
import { join, resolve } from "node:path"
import type { ExportedSession, ExportedMessage } from "../transcripts/transcript-export.js"
import { hermesSessionHomeEnv, isHermesSessionHome } from "../transcripts/hermes-home.js"

/** Where a captured conversation id is recorded on the descriptor.
 *  Same union as resume-strategies.ts's ResumeMetadataKey — re-exported
 *  from there, NOT redefined, so the two can never drift. */
export type { ResumeMetadataKey } from "../lifecycle/resume-strategies.js"
import type { ResumeMetadataKey } from "../lifecycle/resume-strategies.js"

/** One conversation found in a provider's native store, plus enough
 *  evidence for a caller (or a human) to pick between several. */
export interface ConversationCandidate {
  /** The provider-native conversation id (claude: the jsonl uuid). */
  conversationId: string
  startedAt?: string
  lastActivityAt?: string
  messageCount?: number
  /** First user message, truncated to ~120 chars. Disambiguation aid. */
  preview?: string
  /** Which attachment wrote the tail, provider-native vocabulary
   *  (claude-code: "sdk-ts" = ACP arm, "cli" = native TUI). */
  lastWriter?: string
}

export interface DiscoverInput {
  cwd: string
  /** Only consider conversations active at-or-after this ISO ts. */
  since?: string
  /** Only consider conversations that STARTED at-or-before this ISO ts —
   *  an upper bound, typically a dead session's `endedAt`. A conversation
   *  whose own first message postdates it provably belongs to some other,
   *  later session. Omit for a live/ongoing session (no `endedAt` yet) —
   *  it must keep matching conversations that started after `since` with
   *  no upper bound. Conservative: a candidate with no discoverable
   *  `startedAt` is never dropped by this filter. */
  until?: string
  /** The requesting session's attachment mode, in ABSTRACT (provider-
   *  agnostic) vocabulary — `"native"` for a real PTY/TUI attach,
   *  `"acp"` for the agent-cli/ACP arm. When set, drops candidates whose
   *  `lastWriter` is present and maps to the OPPOSITE mode (a native PTY's
   *  conversation is never written by the ACP arm, and vice versa).
   *  Conservative: a candidate with no `lastWriter` is never dropped, and
   *  omitting this field applies no mode filtering at all. */
  attachmentMode?: "native" | "acp"
  /** The session's isolated provider config dir (`SessionDescriptor.
   *  adapterConfigDir` — the `CLAUDE_CONFIG_DIR` the daemon spawns
   *  claude-code with since the #824 MCP-isolation fix). When set, the
   *  provider wrote its transcripts under THIS dir, not its global
   *  default (`~/.claude`), so discovery must look there. Omit for a
   *  native PTY / pre-#824 session — the global store applies. A
   *  store that does not key off a config dir ignores this field. */
  configDir?: string
  /** When set, bind to EXACTLY this conversation or return [].
   *  MUST NOT fall back to a recency guess — see invariants. */
  expectedId?: string
}

export interface ConversationStore {
  storeAs: ResumeMetadataKey
  /** Capture the conversation id from a live output line; group 1 = the id. */
  outputHint?: RegExp
  /** argv that attaches a NATIVE PTY to an existing conversation.
   *  Omitted ⇒ this provider has no native attach path. */
  attachArgv?(conversationId: string): string[]
  /** Absolute path of the conversation's on-disk transcript, when the
   *  provider's own resume command also accepts a path in place of a bare
   *  id (claude-code: `claude --resume /abs/….jsonl`, which works from any
   *  directory and does not depend on the project-slug folder). Pure path
   *  arithmetic — never stats the file; callers check existence. Omitted
   *  for providers whose resume takes ids only (hermes). `configDir` has
   *  the same semantics as `DiscoverInput.configDir`. */
  transcriptPath?(cwd: string, conversationId: string, configDir?: string): string
  /** The env var `attachArgv`'s spawned PTY reads to find its conversation
   *  store, when the store is keyed off a per-session isolated config dir
   *  (`DiscoverInput.configDir`'s doc — today only claude-code's
   *  `CLAUDE_CONFIG_DIR`; see #824). When set, `session_restart`'s
   *  `pty-native` branch (session-tools.ts) passes
   *  `{ [configDirEnvVar]: descriptor.adapterConfigDir }` to the resumed
   *  PTY's env — omitting it is what leaves a `claude --resume <id>`
   *  looking in the global `~/.claude` for a transcript that only exists
   *  under the session's isolated dir, failing with "No conversation
   *  found" before the resumed session's first turn. Omitted for stores
   *  with no config-dir isolation. */
  configDirEnvVar?: string
  /** Whether `configDir` really holds this provider's store. Declared by a
   *  provider that started isolating later than the daemon started recording
   *  `adapterConfigDir` (hermes): pointing `configDirEnvVar` at an older
   *  session's dir would hide the conversation instead of finding it. Omitted
   *  = always. */
  ownsConfigDir?(configDir: string): boolean
  /** Env the resumed PTY needs next to `configDirEnvVar` (hermes: its shared
   *  tool store, see `hermesSessionHomeEnv`). */
  configDirEnv?(configDir: string): Record<string, string>
  /** Find conversations in the provider's native store. `[]` = none —
   *  a normal answer (e.g. the PTY is a bash shell). Never throws for
   *  "nothing found"; throws only on a genuinely unreadable store. */
  discover(input: DiscoverInput): Promise<ConversationCandidate[]>
  /** Read a full conversation into the shared export model. `configDir`
   *  has the same semantics as `DiscoverInput.configDir`. */
  read(conversationId: string, cwd?: string, configDir?: string): Promise<ExportedSession>
  /** Follow a conversation live. Resolves to an unsubscribe fn.
   *  Omitted ⇒ no live tail for this provider (caller polls `read`). */
  follow?(input: {
    conversationId: string
    cwd?: string
    onMessage: (m: ExportedMessage) => void
  }): Promise<() => void>
}

// ── claude-code store ──────────────────────────────────────────────────
//
// Native store: ~/.claude/projects/<cwd-encoded>/<uuid>.jsonl, one file per
// conversation. `<cwd-encoded>` is the absolute cwd run through
// `claudeProjectSlug` (claude's own convention — see that function's
// docblock for the empirically-verified rule). A daemon-spawned session is
// config-dir-isolated (#824) and its store root is the session's
// `CLAUDE_CONFIG_DIR` instead of `~/.claude` — same `projects/<slug>`
// layout under it; see `DiscoverInput.configDir`.

interface ClaudeJsonlMeta {
  type?: string
  timestamp?: string
  entrypoint?: string
  message?: { role?: string; content?: unknown }
}

/**
 * Claude Code's own `cwd` → project-dir-name encoder.
 *
 * The real rule (verified empirically against `~/.claude/projects/`
 * directory names for dozens of known cwds, including dotted worktree
 * paths and macOS temp dirs): every character that is NOT `[a-zA-Z0-9]`
 * is replaced 1:1 with `-`. Crucially, runs of consecutive non-alnum
 * characters are NOT collapsed — each input character produces exactly
 * one output character.
 *
 * This used to be `cwd.replace(/\//g, "-")` — slashes only. That's wrong
 * for any cwd containing a dot (every `.agentproto` worktree, any
 * dotdir), an underscore-prefixed segment, a space, etc., because those
 * characters are left untouched instead of becoming `-`, so the computed
 * directory never matches the one claude actually created.
 *
 * Reconstruction proof (both real, both `ls ~/.claude/projects/`-verified):
 *   cwd  /Users/me/.agentproto/worktrees/ts/gc-fresh-hold
 *   →    -Users-me--agentproto-worktrees-ts-gc-fresh-hold
 *   (note the "--" from "/." — one dash for "/", one for ".", not collapsed)
 *
 *   cwd  /Volumes/SSD/Code/_agentproto-worktrees/adapter-claude-sdk
 *   →    -Volumes-SSD-Code--agentproto-worktrees-adapter-claude-sdk
 *   (same double-dash shape, this time from "/_")
 */
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-")
}

/** Exported so `conversation-index.ts` can resolve the same directory
 *  without re-deriving the slug rule itself.
 *
 *  `configDir` is the session's isolated `CLAUDE_CONFIG_DIR` (see
 *  `DiscoverInput.configDir`): the SDK mirrors the global layout under it
 *  (`<configDir>/projects/<slug>/<uuid>.jsonl`, empirically verified
 *  against real `~/.agentproto/adapter-config/sess_<id>` trees), so the
 *  only difference is the base dir. */
export function claudeCodeProjectDir(cwd: string, configDir?: string): string {
  const base = configDir ?? resolve(homedir(), ".claude")
  const dir = resolve(base, "projects", claudeProjectSlug(cwd))
  // Claude Code names the directory after the cwd it resolved (symlinks
  // followed), but a cwd handed to us may be the path as typed: on macOS
  // `/tmp/x` is `/private/tmp/x`, so the slug of the typed path points at a
  // directory that never exists. Only when the typed path has no directory do
  // we retry with its realpath, so the common case stays a pure computation.
  if (existsSync(dir)) return dir
  let real: string
  try {
    real = realpathSync(cwd)
  } catch {
    return dir
  }
  if (real === cwd) return dir
  const realDir = resolve(base, "projects", claudeProjectSlug(real))
  return existsSync(realDir) ? realDir : dir
}

function extractFirstText(content: unknown): string | undefined {
  if (typeof content === "string") {
    const t = content.trim()
    return t || undefined
  }
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: string }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        const t = ((block as { text: string }).text).trim()
        if (t) return t
      }
    }
  }
  return undefined
}

/** Claude records local slash-command bookkeeping as user messages. They are
 * not the user's prompt and must not become the session's title. */
function isClaudeControlText(text: string): boolean {
  return /^<(?:local-command-caveat|local-command-stdout|command-name|task-notification)>/i.test(text)
}

/** Light line-scan for candidate metadata — NOT the full transcript parser
 *  (that's exportClaudeCodeSession). Streams the file so large jsonl files
 *  don't get pulled fully into memory. */
async function scanClaudeJsonl(filePath: string): Promise<{
  startedAt?: string
  lastActivityAt?: string
  messageCount: number
  preview?: string
  lastWriter?: string
}> {
  const stream = createReadStream(filePath, { encoding: "utf8" })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })

  let startedAt: string | undefined
  let lastActivityAt: string | undefined
  let messageCount = 0
  let preview: string | undefined
  let lastWriter: string | undefined

  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let entry: ClaudeJsonlMeta
    try {
      entry = JSON.parse(trimmed) as ClaudeJsonlMeta
    } catch {
      continue
    }

    if (typeof entry.timestamp === "string") {
      if (!startedAt) startedAt = entry.timestamp
      lastActivityAt = entry.timestamp
    }
    if (typeof entry.entrypoint === "string") {
      lastWriter = entry.entrypoint
    }
    if (entry.type === "user" || entry.type === "assistant") {
      messageCount += 1
      if (preview === undefined && entry.type === "user") {
        const text = extractFirstText(entry.message?.content)
        if (text !== undefined && !isClaudeControlText(text)) {
          preview = text.length > 120 ? text.slice(0, 120) : text
        }
      }
    }
  }

  return { startedAt, lastActivityAt, messageCount, preview, lastWriter }
}

async function buildClaudeCandidate(
  filePath: string,
  conversationId: string,
): Promise<ConversationCandidate> {
  const scanned = await scanClaudeJsonl(filePath)
  return { conversationId, ...scanned }
}

/** Maps an abstract `attachmentMode` to claude's own jsonl `entrypoint`
 *  vocabulary. Kept local to this store — callers deal only in
 *  `"native" | "acp"`, never `"cli" | "sdk-ts"`. */
function claudeEntrypointFor(mode: "native" | "acp"): string {
  return mode === "native" ? "cli" : "sdk-ts"
}

async function discoverClaudeCode(input: DiscoverInput): Promise<ConversationCandidate[]> {
  const { cwd, since, until, attachmentMode, configDir, expectedId } = input
  const dir = claudeCodeProjectDir(cwd, configDir)

  // Ground truth beats heuristic: bind to exactly the conversation we were
  // asked about, never whichever transcript happens to be newest. Never
  // falls through to the mtime path below — see invariants.
  if (expectedId) {
    const filePath = join(dir, `${expectedId}.jsonl`)
    try {
      await fs.stat(filePath)
    } catch {
      return []
    }
    return [await buildClaudeCandidate(filePath, expectedId)]
  }

  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch {
    return []
  }
  const jsonlFiles = entries.filter(e => e.endsWith(".jsonl"))
  if (jsonlFiles.length === 0) return []

  const sinceMs = since ? Date.parse(since) : NaN
  const untilMs = until ? Date.parse(until) : NaN
  const wantEntrypoint = attachmentMode ? claudeEntrypointFor(attachmentMode) : undefined
  const scored: { candidate: ConversationCandidate; mtimeMs: number }[] = []
  for (const f of jsonlFiles) {
    const filePath = join(dir, f)
    let mtimeMs: number
    try {
      mtimeMs = (await fs.stat(filePath)).mtimeMs
    } catch {
      continue
    }
    if (Number.isFinite(sinceMs) && mtimeMs < sinceMs - 1000) continue
    const conversationId = f.replace(/\.jsonl$/, "")
    const candidate = await buildClaudeCandidate(filePath, conversationId)
    // `until` is an upper bound on the conversation's own first message —
    // provably not this session's if it started after the session ended.
    // Conservative: no discoverable startedAt ⇒ never dropped.
    if (Number.isFinite(untilMs) && candidate.startedAt !== undefined) {
      const startedMs = Date.parse(candidate.startedAt)
      if (Number.isFinite(startedMs) && startedMs > untilMs) continue
    }
    // Attachment-mode match: a native PTY's conversation is never written
    // by the ACP arm and vice versa. Conservative: no lastWriter ⇒ never
    // dropped, and an unset attachmentMode applies no filtering at all.
    if (wantEntrypoint !== undefined && candidate.lastWriter !== undefined && candidate.lastWriter !== wantEntrypoint) {
      continue
    }
    scored.push({ candidate, mtimeMs })
  }

  // Newest first — mirrors the old fsProbe's mtime-desc pick, and gives
  // callers of `discover` (which may just want "the likely one") a sane
  // default ordering without silently collapsing the list.
  scored.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return scored.map(s => s.candidate)
}

async function readClaudeCode(conversationId: string, cwd?: string, configDir?: string): Promise<ExportedSession> {
  // Dynamic import, not a top-level one: resume-strategies.ts is its own
  // lean tsup entry (splitting:false) and pulls this module in as a value
  // import via CONVERSATION_STORES. esbuild still bundles transcript-
  // export.ts's bytes into that entry either way (no code-splitting means
  // no separate chunk to defer to) — what the dynamic import buys is
  // deferred MODULE INIT: transcript-export.ts's top-level code only runs
  // the first time `read()` is actually called, not merely by importing
  // resume-strategies.ts. See resume-strategies.ts's splitting:false note.
  const { exportClaudeCodeSession } = await import("../transcripts/transcript-export.js")
  return exportClaudeCodeSession(conversationId, cwd, configDir)
}

// ── hermes store ────────────────────────────────────────────────────
//
// Native store: state.db in the session's private HERMES_HOME (its
// `configDir`), or ~/.hermes for a hermes agentproto did not spawn: a sqlite
// `sessions` table keyed by `id` (the agentproto UUID passed as
// resumeSessionId — the same id agentproto records as `adapterSessionId`,
// unlike claude-code's on-disk jsonl uuid). It has a `cwd` column (live-verified 2026-07-17), so
// cwd-scoped discovery is possible, unlike a plain folder-of-files store.

async function discoverHermes(input: DiscoverInput): Promise<ConversationCandidate[]> {
  // Dynamic import, not a top-level one — same reasoning as readClaudeCode
  // above: keeps transcript-export.ts's sqlite plumbing out of
  // resume-strategies.ts's lean tsup entry until a hermes store method
  // actually runs.
  const { discoverHermesSessions } = await import("../transcripts/transcript-export.js")
  return discoverHermesSessions(input.cwd, input.since, input.expectedId, input.configDir)
}

async function readHermes(
  conversationId: string,
  _cwd?: string,
  configDir?: string,
): Promise<ExportedSession> {
  const { exportHermesSession } = await import("../transcripts/transcript-export.js")
  return exportHermesSession(conversationId, configDir)
}

// ── codex store ───────────────────────────────────────────────────────
//
// Native store: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl.
// The rollout uuid == the ACP session id agentproto records as
// `adapterSessionId` (verified empirically), so a codex session's export
// binds by that id directly (step 1 of the conversation-read ladder), and
// `discover` scopes a PTY-only codex by the session_meta `cwd`. Reader in
// transcript-export.ts, dynamically imported for the same reason as
// readClaudeCode above (keep it out of resume-strategies.ts's lean entry).

async function discoverCodex(input: DiscoverInput): Promise<ConversationCandidate[]> {
  const { discoverCodexSessions } = await import("../transcripts/transcript-export.js")
  return discoverCodexSessions(input.cwd, input.since, input.until, input.expectedId)
}

async function readCodex(conversationId: string): Promise<ExportedSession> {
  const { exportCodexSession } = await import("../transcripts/transcript-export.js")
  return exportCodexSession(conversationId)
}

// ── opencode store ────────────────────────────────────────────────────
//
// Native store: ${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db. The
// `session` table's id is the `ses_…` id agentproto records as
// `adapterSessionId` (verified), and its `directory` column is the cwd — so
// discovery is cwd-scoped like hermes.

async function discoverOpenCode(input: DiscoverInput): Promise<ConversationCandidate[]> {
  const { discoverOpenCodeSessions } = await import("../transcripts/transcript-export.js")
  return discoverOpenCodeSessions(input.cwd, input.since, input.expectedId, input.configDir)
}

async function readOpenCode(
  conversationId: string,
  _cwd?: string,
  configDir?: string,
): Promise<ExportedSession> {
  const { exportOpenCodeSession } = await import("../transcripts/transcript-export.js")
  return exportOpenCodeSession(conversationId, configDir)
}

// ── mastracode-inprocess store ────────────────────────────────────────
//
// Native store: ${AGENTPROTO_HOME:-~/.agentproto}/mastracode-inprocess/
// storage.db (Mastra libsql). sessionId is "<resourceId>:<threadId>";
// `read` splits out the threadId. No cwd column, so `discover` is
// exact-bind only (this in-process arm always supplies an adapterSessionId).

async function discoverMastracodeInprocess(input: DiscoverInput): Promise<ConversationCandidate[]> {
  const { discoverMastracodeInprocessSessions } = await import("../transcripts/transcript-export.js")
  return discoverMastracodeInprocessSessions(input.cwd, input.since, input.expectedId)
}

async function readMastracodeInprocess(conversationId: string): Promise<ExportedSession> {
  const { exportMastracodeInprocessSession } = await import("../transcripts/transcript-export.js")
  return exportMastracodeInprocessSession(conversationId)
}

// ── pi store ──────────────────────────────────────────────────────────
//
// Native store: ~/.pi/agent/sessions/<cwd-slug>/<ts>_<uuid>.jsonl. The uuid
// == pi's RPC sessionId recorded as `adapterSessionId`; discovery keys off
// each file's authoritative `session.cwd` (the slug encoding is
// version-dependent, so it is never trusted for scoping).

async function discoverPi(input: DiscoverInput): Promise<ConversationCandidate[]> {
  const { discoverPiSessions } = await import("../transcripts/transcript-export.js")
  return discoverPiSessions(input.cwd, input.since, input.until, input.expectedId)
}

async function readPi(conversationId: string): Promise<ExportedSession> {
  const { exportPiSession } = await import("../transcripts/transcript-export.js")
  return exportPiSession(conversationId)
}

export const CONVERSATION_STORES: Record<string, ConversationStore> = {
  "claude-code": {
    storeAs: "claudeResumeId",
    // Printed by claude on graceful exit when session persistence is on
    // (default). Example: `claude --resume 0e483f81-1a44-4bec-9667-b37158450296`
    outputHint: /claude\s+--resume\s+([0-9a-f-]{8,})/i,
    attachArgv: (conversationId: string) => ["claude", "--resume", conversationId],
    transcriptPath: (cwd: string, conversationId: string, configDir?: string) =>
      join(claudeCodeProjectDir(cwd, configDir), `${conversationId}.jsonl`),
    configDirEnvVar: "CLAUDE_CONFIG_DIR",
    discover: discoverClaudeCode,
    read: readClaudeCode,
  },
  hermes: {
    storeAs: "hermesResumeId",
    // `hermes acp` is the ACP arm (bin_args in adapters/hermes/src/index.ts);
    // `--resume SESSION --tui` is the native TUI resume path — same binary,
    // different flags, unlike claude-code where the two arms are different
    // binaries. Verified via `hermes --help`: `--resume SESSION, -r` =
    // "Resume a previous session by ID or title", `--tui` = the real TUI.
    attachArgv: (conversationId: string) => ["hermes", "--resume", conversationId, "--tui"],
    configDirEnvVar: "HERMES_HOME",
    ownsConfigDir: isHermesSessionHome,
    configDirEnv: hermesSessionHomeEnv,
    discover: discoverHermes,
    read: readHermes,
  },
  // codex-acp writes no resume flag we sniff, and there's no native PTY
  // reattach argv to declare — export/read only, so no outputHint/attachArgv.
  codex: {
    storeAs: "codexResumeId",
    discover: discoverCodex,
    read: readCodex,
  },
  opencode: {
    storeAs: "openCodeResumeId",
    // Match the adapter's portable npx installation: a direct `opencode`
    // binary is not guaranteed to be on the daemon's PATH on every host.
    attachArgv: (conversationId: string) => [...NATIVE_LAUNCH_ARGV.opencode!, "-s", conversationId],
    discover: discoverOpenCode,
    read: readOpenCode,
  },
  "mastracode-inprocess": {
    storeAs: "mastracodeInprocessResumeId",
    discover: discoverMastracodeInprocess,
    read: readMastracodeInprocess,
  },
  pi: {
    storeAs: "piResumeId",
    discover: discoverPi,
    read: readPi,
  },
}

/**
 * Bare (non-resume) launch argv for a provider's native terminal/TUI — the
 * "start fresh" counterpart to `attachArgv`, used to open a NEW native
 * session (e.g. a harness card's "Terminal" button) rather than reattach an
 * existing conversation.
 *
 * Coverage is deliberately BROADER than `attachArgv`'s: reattach needs a
 * documented resume flag, but a fresh launch only needs the CLI's
 * interactive arm. npx-spawned adapters use the same npx form here so the
 * terminal works wherever the adapter itself works, PATH binary or not.
 *
 * Absent on purpose (no interactive arm to launch):
 *  - `mastracode-inprocess` — in-process SDK, nothing to exec
 *  - `mastra-agent`, `claude-sdk` — first-party ACP servers, no TUI
 *  - `antigravity` — `agy` is headless-only (`-p`/stream-json), no TUI
 */
export const NATIVE_LAUNCH_ARGV: Record<string, string[]> = {
  "claude-code": ["claude"],
  hermes: ["hermes", "--tui"],
  // Bare arm of the same npx package the adapter spawns IS the TUI.
  opencode: ["npx", "-y", "@opencode/cli"],
  mastracode: ["npx", "-y", "mastracode"],
  // The adapter bundles the codex-acp wrapper (ACP-only); the interactive
  // Codex TUI lives in @openai/codex, fetched by npx on first use.
  codex: ["npx", "-y", "@openai/codex"],
  // ACP arms add flags/subcommands to these binaries; bare is interactive.
  "grok-cli": ["grok"],
  pi: ["pi"],
  jcode: ["jcode"],
  // `openclaw chat` = "Open a local terminal UI (alias for tui --local)".
  openclaw: ["openclaw", "chat"],
  // Generic ACP catalog CLIs whose ACP arm is a separate binary/subcommand;
  // the bare bin is the interactive TUI.
  "qwen-code": ["qwen"],
  "mistral-vibe": ["vibe"],
  "kimi-cli": ["kimi"],
}

/**
 * Direct-installed binaries that ARE the same TUI as an npx launch arm,
 * keyed by slug. The npm package behind `npx -y <pkg>` often installs a
 * different bin name (opencode-ai → `opencode`), so a PATH entry appears
 * inargv as the bare bin, not the npx spec. Keep npx compatibility — the
 * NATIVE_LAUNCH_ARGV npx forms keep matching the full npx argv; this table
 * only adds the bare-binary arm.
 */
const BARE_LAUNCH_BINS: Record<string, readonly string[]> = {
  opencode: ["opencode"],
  mastracode: ["mastracode"],
  // `agentproto sessions terminal -- codex` / `-- copilot`: the interactive
  // TUI of these harnesses is launched by its bare bin. Classified so the PTY
  // is an addressable provider TUI (it can receive `message_send`) instead of
  // an opaque shell-like row.
  codex: ["codex"],
  "copilot-cli": ["copilot"],
}

// ── Conversation-terminal classification ───────────────────────────────
//
// A native provider TUI in a PTY (claude, hermes, grok, …) is a
// CONVERSATION the operator happens to be driving through a terminal —
// trackable in the Sessions list, linkable to its native transcript,
// switchable to the ACP harness. A plain shell (`bash`, `zsh`, one-shot
// `bash -lc …`) is none of those and stays Activity-only. This is the ONE
// shared classifier for that split — the runtime owns it (sessions.ts's
// list/lane/link paths) and the VS Code extension imports it; do not copy
// the table client-side.

/** The descriptor fields classification reads. A full `SessionDescriptor`
 *  or `SessionSummary` satisfies this structurally. */
export interface ConversationTerminalSubject {
  kind?: string
  adapterSlug?: string
  argv?: readonly string[]
  resumeMetadata?: Record<string, string>
}

/** Every `resumeMetadata` key any conversation store records under —
 *  presence of one on a PTY row is proof it holds a provider conversation
 *  (the graceful-exit sniffer or the link probe put it there). */
const CONVERSATION_RESUME_KEYS: ReadonlySet<string> = new Set(
  Object.values(CONVERSATION_STORES).map(s => s.storeAs),
)

function argvBasename(path: string): string {
  const idx = path.lastIndexOf("/")
  return idx === -1 ? path : path.slice(idx + 1)
}

/**
 * The adapter/store slug a terminal's argv (or stamped `adapterSlug`) maps
 * to, or `undefined` for anything that isn't a known provider TUI. Matches:
 *   - a stamped `adapterSlug` that is a `CONVERSATION_STORES` /
 *     `NATIVE_LAUNCH_ARGV` key;
 *   - argv[0]'s basename against each launch table entry's own binary
 *     (`claude` → `claude-code`, `grok` → `grok-cli`, …);
 *   - an npx-launched TUI only when the FULL npx launch argv is a prefix
 *     of the session's argv (`npx -y opencode-ai …` → `opencode`) — a bare
 *     `npx` running anything else is not a conversation;
 *   - a direct-installed TUI binary from `BARE_LAUNCH_BINS` (bare
 *     `opencode` / `mastracode` on PATH) — same terminal as the npx arm.
 * The returned slug may have no `CONVERSATION_STORES` entry yet (grok):
 * classifiable and trackable, but no transcript to link or read.
 */
export function conversationTerminalSlugFor(
  subject: Pick<ConversationTerminalSubject, "adapterSlug" | "argv">,
): string | undefined {
  if (
    subject.adapterSlug &&
    (CONVERSATION_STORES[subject.adapterSlug] || NATIVE_LAUNCH_ARGV[subject.adapterSlug])
  ) {
    return subject.adapterSlug
  }
  const argv = subject.argv
  if (!argv || argv.length === 0 || !argv[0]) return undefined
  const bin = argvBasename(argv[0])
  // Sessions started before the OpenCode 2 migration still carry the v1 argv.
  if (bin === "npx" && argv[1] === "-y" && argv[2] === "opencode-ai") return "opencode"
  for (const [slug, bins] of Object.entries(BARE_LAUNCH_BINS)) {
    if (bins.some(b => argvBasename(b) === bin)) return slug
  }
  for (const [slug, launch] of Object.entries(NATIVE_LAUNCH_ARGV)) {
    const launchBin = launch[0]
    if (!launchBin || argvBasename(launchBin) !== bin) continue
    if (launchBin === "npx") {
      if (launch.every((arg, i) => argv[i] === arg)) return slug
      continue
    }
    return slug
  }
  return undefined
}

/**
 * True when this PTY row is a provider TUI we can treat as a conversation:
 * a known native launch/store binary or slug, OR a resume id one of the
 * conversation stores already recorded on it. False for plain shells and
 * for `kind === "command"` — those stay in the Activity panel only.
 */
export function isConversationTerminal(subject: ConversationTerminalSubject): boolean {
  if (subject.kind !== "terminal") return false
  if (conversationTerminalSlugFor(subject) !== undefined) return true
  const meta = subject.resumeMetadata
  if (meta) {
    for (const key of CONVERSATION_RESUME_KEYS) {
      if (meta[key]) return true
    }
  }
  return false
}
