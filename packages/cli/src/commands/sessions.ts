/**
 * `agentproto sessions [--watch] [--attach <id>] [--json]`
 * `agentproto sessions start <slug> [--cwd <dir>] [--workspace <slug>]
 *                                    [--prompt <text>] [--label <text>]
 *                                    [--title <text>] [--attach] [--json]`
 * `agentproto sessions stop <id> [--completed] [--outcome <v>] [--reason <text>]
 *                              [--error-kind <k>] [--next-step <text>]
 *                              [--question <text>] [--note <text>]`
 *
 * Browse and control the daemon's live sessions (terminals, agent
 * CLIs, custom commands) without leaving the shell:
 *
 *   agentproto sessions                  one-shot table dump
 *   agentproto sessions --watch          re-render every 2s, q to quit
 *   agentproto sessions --attach <id>    SSE-stream a session's output
 *   agentproto sessions start <slug>     POST /sessions/agent to spawn
 *                                        a persistent agent-cli session
 *   agentproto sessions prompt <id> -p .. POST /sessions/:id/prompt to send a
 *                                        message into an already-running session
 *   agentproto sessions stop <id>        POST /sessions/:id/kill (SIGTERM)
 *   agentproto sessions stop <id> --completed
 *                                        same, tagged "completed" rather than
 *                                        "stopped" (cut off early) on the
 *                                        session's outcome. On a session
 *                                        that's already ended, this instead
 *                                        relabels its outcome as completed.
 *
 * The TUI is intentionally minimal — raw stdin keypresses, no inquirer
 * / blessed dep. Terminal emulator quirks (xterm vs iTerm, key
 * sequences for arrow keys) are limited to a couple lines below.
 *
 * Endpoint discovery: layered fallback, first live candidate wins — env
 * override (`AGENTPROTO_DAEMON_URL`/`_TOKEN`) > home
 * `~/.agentproto/runtime.json` (only if its pid is still alive) > the
 * central registry `~/.agentproto/daemons/<port>.json` for the port
 * declared in config.json > each workspace's own runtime.json. A
 * descriptor whose pid is dead is skipped, never trusted — see
 * `discoverDaemon()` in `_daemon-helpers.ts` and this package's README
 * ("Discovery + token") for the full order and the daemon-restart race
 * it's guarding against.
 */
import { parseArgs } from "node:util"
import { basename, resolve } from "node:path"
import http from "node:http"
import https from "node:https"
import WebSocket from "ws"
import { loadConfig } from "@agentproto/runtime/config"
import {
  presenceFor,
  resolveAttentionDelaySec,
} from "@agentproto/runtime/session-presence"
import {
  resolveTerminalPreset,
  type TerminalPresetCliValues,
} from "../terminal-preset.js"
import {
  discoverDaemon,
  readRuntimeJsonWithStatus,
  printNoDaemonError,
  httpPostJson,
  httpGetJson,
  httpDelete,
  humaniseDelta,
  type DaemonEndpoint,
  describeDaemonError,
} from "./_daemon-helpers.js"
import { harnessFlag } from "../util/harness-flag.js"
import { waitForPolicy } from "./_policy-wait.js"
import {
  StatsFlagError,
  extractStatsFlag,
  renderStatsTable,
  type StatsMode,
} from "./sessions-stats.js"
import { renderSessionReportText } from "./sessions-report.js"
import { parseDuration, formatDuration } from "../util/duration.js"
import {
  hasResumeStrategy,
  decideRestartStrategy,
  augmentWithFsResume,
  describeResumePath,
  tokenizeCommand,
  RESUME_ID_REJECTED_RE,
  RESUME_CONNECTION_LOST_RE,
} from "@agentproto/runtime/resume-strategies"
import {
  buildStory,
  type Story,
  type StoryStepKind,
  type ExportedSession,
} from "@agentproto/runtime/session-story"
import type { LabeledProcessStatsReport, SessionDescriptor, SessionReport } from "@agentproto/runtime"
import {
  buildSessionRecap,
  defaultTranscriptBaseDir,
  deriveIndexFromTranscript,
  launchedByOf,
  launchedByText,
  readAllSessionIndexes,
  readSessionIndex,
  searchSessionIndexes,
  sessionEventsPath,
  setDefaultSessionsBaseDir,
} from "@agentproto/runtime"
import type { AcpMcpServer } from "@agentproto/acp"

const USAGE = `agentproto sessions — browse and control daemon sessions

Usage:
  agentproto sessions [list] [--watch] [--simple] [--json]
                              (--simple: with --watch, the flat-table picker
                               instead of the 3-pane dashboard)
  agentproto sessions [list] [--q <text>] [--exclude-noise]
                              [--label <exact>] [--cwd <dir>]
                              [--exclude-label-prefix <p>]... [--exclude-label <l>]...
                              [--exclude-kind <k>]... [--root-only] [--parent <id-or-name>]
                              [--updated-since <iso|24h>] [--started-since <iso|7d>]
                              [--status <s>] [--alive] [--limit N] [--fields a,b] [--json]
                              (daemon-side narrowing, newest activity first.
                               --q: case-insensitive substring over id, name,
                               label, title, cwd. --label: exact label match;
                               --cwd: only sessions under that directory.
                               --exclude-noise drops review:*
                               lanes, wf:* workflow stages and ended one-shot
                               command runs (exited/killed terminals with no
                               adapter). Times are ISO-8601 or relative: 30m,
                               24h, 7d, 2w. Repeat --exclude-* flags or comma-
                               separate. Not combinable with --watch. Text mode
                               prints "N of TOTAL"; --json stays a bare array.)
  agentproto sessions board [--json] [--watch] [--all] [--no-color]
                              (at-a-glance status board: every session
                               classified ACTIVE / IDLE / STALE / AWAITING /
                               BLOCKED / ENDED (+ COMMAND log rows with --all),
                               sorted by attention-worthiness, with a one-line
                               summary header. --json emits the classes plus
                               their evidence fields. --watch re-renders every
                               2s, q to quit.)
  agentproto sessions --stats[=full] [--json] [--no-color]
                              (RAM / CPU / process count per session, sorted
                               by RAM, with a totals row, the daemon and
                               worktree-provisioning buckets, host load and
                               free memory, and agentproto-looking orphans
                               that belong to no live session - reported,
                               never killed. --stats=full (or --stats
                               --verbose) also lists each session's child
                               processes: pid, command, RSS, CPU, elapsed.
                               CPU is ps's %CPU, kernel-averaged.)
  agentproto sessions --attach <id-or-name> [--no-color]
  agentproto sessions start <adapter> [--cwd <dir>] [--workspace <slug>]
                                      [--model <id>] [--auth subscription|api-key]
                                      [--base-url <url>] [--auth-token <token>]
                                      [--options-json <json|@file>]
                                      [--prompt <text>]
                                      [--agent <id-or-path>]
                                      [--label <text>] [--title <text>]
                                      [--attach] [--json]
                                      [--orchestrator | --orchestrator-json <json>]
                                      [--mcp-servers-json <json|@file>]
                                      [--access-profile|--profile <ref>]
                                      [--max-cost-usd <n>] [--cost-budget <spec>]
                                      [--turn-retry <spec>]
                                      [--worktree | --no-worktree]
                                      [--sandbox <provider-or-json>]
                                      [--hold-permissions] [--browser headless]
                                      [--inference-endpoint <id>] [--inference-model <id>]
                                      [--inference-force] [--inference-headroom-pct <n>]
                                      [--no-color]
  agentproto sessions terminal [--preset <name>] [-- <argv...>] [--cwd <dir>]
                                            [--workspace <slug>] [--name <slug>]
                                            [--label <text>] [--cols <n>] [--rows <n>]
                                            [--attach] [--json] [--no-color]
  agentproto sessions export <id-or-name> [--json] [-o|--output <file>]
                             [--source auto|native|daemon] [--harness <name>]
  agentproto sessions story <id-or-name> [--json] [--no-color]
                             [--source auto|native|daemon] [--harness <name>]
                             (--adapter is a deprecated alias of --harness)
  agentproto sessions find <query> [--status <status>] [--limit N] [--json]
                             (case-insensitive match on id prefix, label,
                              title, cwd or workspace slug; reads the per-session
                              index sidecars, so it is instant and works with no
                              daemon running. Default limit 20.)
  agentproto sessions recap <id-or-name> [--last N] [--json]
                             (one-glance "where did we stop": the last N user
                              prompts with timestamps, the final assistant text
                              of the last turn, and session meta. Default N=8.)
  agentproto sessions report [--since 12h] [--topN 5] [--json]
                             (fleet-wide stats over a start-time window: counts
                              by harness/model, status + end-reason breakdown,
                              duration, tokens/cost, PRs opened, top-N costliest
                              and longest sessions, active sessions, and
                              permanent keepAlive agents.)
  agentproto sessions prompt <id-or-name> --prompt <text>
                              [--wait] [--interrupt] [--force] [--json]
                              (default: fire-and-forget, queued behind any
                               in-flight turn — the reply isn't printed,
                               read it back with 'sessions story'/'export'.
                               --wait blocks until the turn this prompt
                               starts finishes (still no reply text — just
                               confirms the turn drained). --interrupt
                               cancels a mid-turn session and dispatches
                               immediately instead of queuing. --force
                               jumps the queue — only meaningful without
                               --wait.)
  agentproto sessions show <id-or-name> [--json]
                              (one session's detail: status, lineage, and —
                               once it has ended — its derived outcome: last
                               message, opened PRs, cost, run/parent links.)
  agentproto sessions stop|kill <id-or-name> [--completed] [--outcome <verdict>]
                              [--reason <text>] [--error-kind <kind>]
                              [--next-step <text>] [--question <text>]
                              [--note <text>] [--json]
                              (--completed: tag the outcome "completed" rather
                               than "stopped"; on an already-ended session,
                               relabels its outcome instead of erroring.
                               --outcome done|failed|abandoned|needs-input
                               records the verdict on the session; --reason is
                               the free-text why, --error-kind one of
                               quota|upstream|timeout|crash|logic|none,
                               --next-step what should happen next,
                               --question what a needs-input session waits on.
                               On an already-ended session an --outcome alone
                               only labels it — nothing is retired.)
  agentproto sessions pin <id-or-name> [--json]
  agentproto sessions unpin <id-or-name> [--json]
                              (list-visibility only — pinned sessions sort to
                               the top of the table, marked with a PIN
                               indicator. No effect on keepAlive/reaper/
                               notifications.)
  agentproto sessions gc [--older-than-days <n>] [--forget] [--json]
                              (archive terminal sessions by default; --forget
                               DROPS descriptors instead. Never touches live.)
  agentproto sessions gc --retention [--dry-run] [--json]
                              (DELETE old terminal session dirs on disk:
                               review lanes after daemon.reviewSessionRetentionDays
                               (7), others only if daemon.sessionRetentionDays
                               is set. --dry-run previews.)
  agentproto sessions gc --adapter-caches [--dry-run] [--json]
                              (DELETE the cache content of dead sessions'
                               ~/.agentproto/adapter-config/<id> dirs: pnpm
                               store, opencode snapshot/tool-output/log, after
                               daemon.adapterCacheRetentionDays (1) quiet days.
                               Resume data is kept. --dry-run previews.)
  agentproto sessions continue-interrupted [--send] [--id <id-or-name>]...
                              [--prompt <text>] [--json]
                              (list sessions the LAST daemon restart cut off
                               mid-turn; --send prompts each to continue —
                               without it, a dry run that sends nothing)
  agentproto sessions wait <id-or-name>... [--until <event>] [--any]
                              [--policy <policyId>] [--since <seq>]
                              [--timeout <duration>] [--json]
                              (several ids: waits for all by default, or the
                               first with --any; --policy takes no ids)
                              (duration: bare integer = ms, unchanged — or an
                               explicit unit: 500ms, 30s, 5m, 2h. default
                               timeout: 900000ms/15m with --until, 60000ms/60s
                               bare — --timeout always wins)
  agentproto sessions queue <id-or-name> [--force <n>] [--deliver <n>]
                              [--drop <n>] [--json]
                              (inspect the prompt FIFO, and optionally act on
                               an item. With no action flag, lists what's
                               queued: each item's position (1 = next to
                               dispatch), origin (user/agent/child), preview and
                               queuedAt. --force <n> jumps position n to the
                               FRONT without touching the in-flight turn.
                               --deliver <n> interrupts whatever is running and
                               dispatches position n NOW. --drop <n> removes it
                               without delivering. Positions are 1-indexed here,
                               matching 'sessions prompt' output. After any
                               action the queue is re-listed to show the result.)
  agentproto sessions inbox <id-or-name> [--ack <msgId,...|all>] [--json]
                              (list the session's un-consumed typed messages —
                               sender (relation + session), kind, urgency, text.
                               --ack removes them from the inbox, and from the
                               prompt queue if not yet delivered.)
  agentproto sessions message <id-or-name> "<text>" [--kind <kind>]
                              [--urgency <fyi|next-turn|steer|interrupt>] [--json]
                              (send a typed message to the session as the human
                               operator — recorded as a session-message from
                               "human", distinct from a prompt. kind: report
                               (default) | question | blocker | done | notice.)
  agentproto sessions checkpoint <id-or-name> [--note "<text>"] [--json]
                              (write a structured context-continuity checkpoint
                               for the session — goal, changed files, git
                               status, config, recent turns — and print the
                               file's path. The transcript is never touched.)
  agentproto sessions handoff <id-or-name> --to <harness> [--model <id>]
                              [--profile <ref>] [--note "<text>"] [--dry-run]
                              [--json]
                              (checkpoint the session and start a NEW one on
                               another harness (e.g. claude-code → codex) whose
                               first prompt is that checkpoint. The source
                               session is left running and linked via
                               continuedTo. --dry-run first validates the
                               eligibility chain — target harness resolves,
                               the inherited or overridden profile is
                               eligible for its adapter+route and allows the
                               model — and fails with the SAME error the real
                               handoff would give; only then prints the
                               checkpoint that WOULD be handed over: nothing
                               is written, nothing is spawned.)
  agentproto sessions migrate <id-or-name> [--sandbox <provider>] [--model <id>]
                              [--profile <ref>] [--json]
                              (resume a SANDBOX session on a NEW box from its
                               last checkpoint: same work branch, commits stay
                               commits, uncommitted work stays uncommitted, and
                               the transcript carries over. The old box is
                               stopped once the new one is up.)
  agentproto sessions restart <id-or-name> [--attach] [--json] [--no-color]
                              [--prefer-native-terminal]
                              [--model <provider/model>] [--access-profile <ref>]
                              [--auto-compact-at-tokens <n>]
                              (restart an agent through the daemon so its model,
                               billing profile, policy and lineage survive.
                               Supply model + access-profile together when
                               changing providers, e.g. Zen to Go. PTYs use
                               their native resume path. New id. Output
                               buffers are NOT carried over.
                               --prefer-native-terminal opts into the adapter's
                               native-terminal restart path when it has one.
                               --auto-compact-at-tokens <n> sets the ABSOLUTE
                               context threshold (tokens) at which an idle
                               session is compacted automatically (clamped
                               to 600000 max, 0 disables).)
  agentproto sessions mirror <id-or-name> [--no-color]
                              (read-only tail of the session's output — never
                               takes stdin; Ctrl-C exits without touching the
                               session)
  agentproto sessions switch-profile --from <profileRef> --to <profileRef>
                              [--json] [--dry-run] [--include-dead]
                              (move every ALIVE session that bills against the
                               --from auth profile onto the --to one, in one
                               command; --include-dead also restarts the dead
                               ones (the old behaviour). Each session is
                               restarted through the daemon's
                               restart-with-override route, so the
                               conversation is resumed under a new id, the
                               session's posture is kept, and the cron jobs
                               that targeted the old id are re-armed.
                               WARNING: live sessions are restarted too, with
                               no busy check or confirmation — any in-flight
                               turn is interrupted. Run --dry-run first to list
                               the sessions that WOULD move.)

Discovers the daemon in this order — first live candidate wins:
  1. AGENTPROTO_DAEMON_URL env var (token from AGENTPROTO_DAEMON_TOKEN, or
     looked up from a matching runtime.json if that's unset)
  2. ~/.agentproto/runtime.json, only if its pid is still alive
  3. the central registry ~/.agentproto/daemons/<port>.json, for the port
     declared in config.json (falling back to any other live entry)
  4. each configured workspace's own <workspace>/.agentproto/runtime.json
A descriptor whose pid is dead is ignored, never trusted — see this
package's README ("Discovery + token") for the full explanation. The
token from whichever descriptor wins is sent as Bearer on mutating
routes. A 401 here almost always means the few-second window right after
a daemon restart, where the previous process is still alive with a
now-stale token; the error diagnoses that case and names the file it
came from — AGENTPROTO_DAEMON_TOKEN is the manual override.

sessions start flags:
  --auth subscription|api-key   deterministic billing-auth mode for adapters that
                                 declare a subscription login (authSubscription) and/or
                                 an API-key provider in their manifest; any other
                                 adapter fails the spawn (unsupported_auth_mode).
                                 subscription (default) scrubs API-key/gateway env
                                 vars so the child uses its stored OAuth login;
                                 api-key requires the adapter's API key (e.g.
                                 ANTHROPIC_API_KEY) and fails without it.
  --base-url <url>              manifest 'base_url' option (claude-code/claude-sdk) —
                                 injected as ANTHROPIC_BASE_URL, fronts a custom
                                 Anthropic-compatible gateway (proxy, LiteLLM, …).
                                 Shorthand for --options-json '{"base_url":"<url>"}'.
  --auth-token <token>          manifest 'auth_token' option — injected as
                                 ANTHROPIC_AUTH_TOKEN (sent as 'Authorization: Bearer').
                                 Pair with --base-url to authenticate against a gateway
                                 instead of the ambient ANTHROPIC_API_KEY.
  --options-json <json>         object form of any manifest-declared AIP-45 options
                                 (e.g. '{"base_url":"...","effort":"high"}') — merged
                                 with --base-url/--auth-token when both are given
                                 (the discrete flags win on key collision)
  --options-json @<file>        same, read from a file instead of inline JSON
  --orchestrator                shorthand for orchestrator: true
  --orchestrator-json <json>    object form: {"tools":[...],"maxDepth":N,"maxChildren":N}
                                 (wins over --orchestrator when both are given)
  --mcp-servers-json <json>     JSON array of {name, transport, ref?} servers
  --mcp-servers-json @<file>    same, read from a file instead of inline JSON
  --agent <id-or-path>          load an AIP-42 AGENT.md as this spawn's defaults
                                  (prompt/persona/model/skills/tools). An id
                                  resolves to <cwd>/.agents/<id>/AGENT.md; a
                                  value ending in .md or containing a slash is
                                  treated as an explicit AGENT.md path.
--access-profile <ref>        bill this spawn through the named auth profile
                                  (CLI twin of the MCP agent_start access.profileRef
                                  — pin endpoint + credential, never silently the
                                  default). Overrides the daemon's default profile.
                                  --profile <ref> is the short alias of this flag.
  --inference-endpoint <id>     bind this spawn to a local/LAN inference endpoint
                                  (see "agentproto llm endpoints list"), or "<id>@<device>"
                                  for a paired device's own shared endpoint. Omitting
                                  <adapter> when this is set defaults it to "pi".
  --inference-model <id>        a bare model id (with --inference-endpoint), or the
                                  shorthand "<model>@<device|endpoint>" alone.
  --inference-force             skip the fit-check refusal on a clear miss (still
                                  runs the check, still warns).
  --inference-headroom-pct <n>  headroom percentage (0-95) held back from the
                                  endpoint's loaded ctx for the fit check. Default 25.
  --max-cost-usd <n>            HARD spend ceiling in USD for THIS session: the
                                  daemon KILLS the session at the next turn end
                                  once its cost crosses n. This is the kill
                                  switch — a session stopped here is stopped.
                                  (If you want a warning/governance trip rather
                                  than a kill, use --cost-budget instead.)
                                  Mirrors MCP agent_start.maxCostUsd.
  --cost-budget <spec>          windowed spend cap that NEVER kills the session —
                                  crossing it trips a governance policy
                                  (policy:failed on the completion-policy bus)
                                  for a supervisor/policy to act on. THIS IS THE
                                  OTHER THING: do not reach for it expecting the
                                  session to stop at the ceiling.
                                  spec: '<usd>:<window>[:<scope>]' — e.g.
                                  20:5h:profile or 15:7d (scope defaults to
                                  'session'; 'profile' caps the AGGREGATE spend
                                  of every session billed through the spawn's
                                  --access-profile). window is a rolling spec
                                  ('5h', '7d', ISO 'P7D'). A full JSON object —
                                  '{"maxCostUsd":20,"window":"5h","scope":"profile"}'
                                  — is also accepted. Mirrors MCP
                                  agent_start.costBudget.
  --turn-retry <spec>           retry policy for a turn that failed on a
                                  transient provider error: re-send a short
                                  continuation prompt to the same session
                                  after backoff. ON by default for
                                  executor/sandbox spawns, off for
                                  supervisors; "off" disables it (explicit
                                  opt-out). spec: 'all', 'off', or a comma
                                  list of classes
                                  (rate-limit,upstream-5xx,no-output-stall,
                                  and opt-in usage-limit),
                                  or a JSON object '{"on":["rate-limit"],
                                  "maxRetries":3,"baseDelayMs":5000,"factor":2,
                                  "maxDelayMs":60000}'. "action":"migrate"
                                  moves a SANDBOX session to a fresh box (new
                                  IP) instead of re-prompting this one, capped
                                  by "maxMigrations". Never retries an
                                  interrupt, kill, cost stop, 401/402/403, or a
                                  turn that already made a side-effecting tool
                                  call (unless "retryAfterToolCalls":true).
                                  Mirrors MCP agent_start.turnRetry.
  --worktree                    isolate this spawn in its OWN git worktree (auto-
                                 minted slug/branch on origin/main) regardless of
                                 the daemon's worktrees.isolation policy. Mirrors
                                 MCP agent_start.worktree=true.
  --no-worktree                 spawn in cwd directly, overriding an isolation
                                 policy that would otherwise isolate. Mirrors
                                 MCP agent_start.worktree=false.
  --mode <id>                   manifest-declared mode id applied at spawn (e.g.
                                 claude-code 'plan' / codex 'read-only'). Mirrors
                                 MCP agent_start.mode.
  --effort <level>              reasoning effort ('low'|'medium'|'high'|'xhigh'|
                                 'max'|'ultracode'). Calibrated per model. Mirrors
                                 MCP agent_start.effort.
  --sandbox <provider-or-json>  spawn INSIDE an isolated sandbox box instead of on
                                 the host — a provider slug (e.g. 'e2b'/'box', set up
                                 via the MCP \`setup_sandbox_provider\` tool) or an
                                 inline AIP-36 SandboxDefinition JSON object
                                 (optionally carrying \`{"reuse":"<sandboxId>"}\`).
                                 Mirrors MCP agent_start.sandbox.
  --sandbox @<file>              same, read the provider slug or JSON from a file
  --hold-permissions            park each tool-permission request in the inbox
                                 (approve/deny with \`agentproto permissions\`)
                                 instead of auto-answering it
  --browser headless|off         give the agent its own isolated headless Chrome
                                 (per-session chrome-devtools-mcp, closed with the
                                 session). Mirrors MCP agent_start.browser.

sessions terminal flags:
  --access <profile>           bill this named auth profile (e.g.
                                 claude-team) instead of the daemon's
                                 ambient login; also a preset's accessProfile.
                                 Provider TUIs (claude, codex, opencode, …) are
                                 also addressable: a message_send to the
                                 session is typed into the TUI once it is idle.
                                 It is typed like keyboard input, so it can
                                 collide with a prompt someone is composing in
                                 an attached window. Plain shells are not
                                 addressable.
  --preset <name>              use a named 'terminalPresets' entry from
                                 ~/.agentproto/config.json. The preset may define
                                 argv, env, cwd, workspace, name and label.
                                 Explicit CLI flags win over preset values.
                                 Example config:
                                   {
                                     "terminalPresets": {
                                       "local-tui": {
                                         "argv": ["claude"],
                                         "env": { "ANTHROPIC_BASE_URL": "http://localhost:4000" },
                                         "name": "local-tui"
                                       }
                                     }
                                   }

In the watch list (--watch):
  ↑/↓ or j/k   move selection
  Enter         attach selected — opens the PTY directly for terminal
                 sessions (kind terminal / pty), SSE stream otherwise
  s             show the selected session's Story / conversation
  m             read-only mirror
  R             restart · K kill · d forget · r refresh
  q or Ctrl-C   quit

While attached:
  Ctrl-] q   detach (session keeps running on the daemon)
  Ctrl-C     send to the child (PTY mode) / detach (SSE mode)
`

// SessionDescriptor is imported from @agentproto/runtime — its
// canonical shape covers adapterSlug / adapterSessionId / cwd / argv
// / resumeMetadata, which the resume/restart flow below relies on.
// Keeping a local re-declaration here in the past drifted out of
// sync with the runtime, breaking type-check on every field added.

/** Every word `runSessions` routes before the list-view flag parser. */
export const SESSIONS_SUBCOMMANDS: readonly string[] = [
  "list", "start", "prompt", "show", "stop", "kill", "pin", "unpin", "gc",
  "continue-interrupted", "terminal", "export", "story", "find", "recap",
  "report", "mirror", "restart", "switch-profile", "wait", "queue", "inbox",
  "message", "checkpoint", "handoff", "migrate", "board",
]

/** Common synonyms that are too far from the real word for edit distance. */
const SESSIONS_SUBCOMMAND_SYNONYMS: Readonly<Record<string, string>> = {
  ls: "list",
  rm: "stop",
  delete: "stop",
  close: "stop",
  end: "stop",
  terminate: "stop",
  resume: "restart",
  send: "prompt",
  run: "start",
  new: "start",
  create: "start",
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j]! + 1,
        cur[j - 1]! + 1,
        prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    prev = cur
  }
  return prev[b.length]!
}

/** Closest valid subcommand to a mistyped one, or undefined if nothing is near. */
export function suggestSessionsSubcommand(sub: string): string | undefined {
  const word = sub.toLowerCase()
  const synonym = SESSIONS_SUBCOMMAND_SYNONYMS[word]
  if (synonym) return synonym
  let best: string | undefined
  let bestDist = Infinity
  for (const cand of SESSIONS_SUBCOMMANDS) {
    // Transposition ("stpo") costs 2 under plain edit distance; allow up to 2
    // on words of 4+ chars, 1 on shorter ones.
    const d = editDistance(word, cand)
    if (d < bestDist) {
      best = cand
      bestDist = d
    }
  }
  const limit = word.length >= 4 ? 2 : 1
  return bestDist <= limit ? best : undefined
}

export function unknownSessionsSubcommandMessage(sub: string): string {
  const hint = suggestSessionsSubcommand(sub)
  const tail = hint
    ? `did you mean ${hint}?\n`
    : `valid subcommands: ${SESSIONS_SUBCOMMANDS.join(", ")}\n`
  return `agentproto sessions: unknown subcommand ${sub}, ${tail}  Run \`agentproto sessions --help\` for usage.\n`
}

function parseListArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      watch: { type: "boolean" },
      json: { type: "boolean" },
      attach: { type: "string" },
      simple: { type: "boolean" },
      "no-color": { type: "boolean" },
      q: { type: "string" },
      label: { type: "string" },
      cwd: { type: "string" },
      "exclude-noise": { type: "boolean" },
      "exclude-label-prefix": { type: "string", multiple: true },
      "exclude-label": { type: "string", multiple: true },
      "exclude-kind": { type: "string", multiple: true },
      "root-only": { type: "boolean" },
      parent: { type: "string" },
      "updated-since": { type: "string" },
      "started-since": { type: "string" },
      status: { type: "string" },
      alive: { type: "boolean" },
      limit: { type: "string" },
      fields: { type: "string" },
    },
  })
}

export async function runSessions(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(args[0] === "checkpoint" ? CHECKPOINT_USAGE : args[0] === "handoff" ? HANDOFF_USAGE : args[0] === "migrate" ? MIGRATE_USAGE : USAGE)
    return 0
  }

  // Route `start` / `stop` / `terminal` subverbs before the flag
  // parser — they take positionals the flag parser would reject.
  if (args[0] === "list") return runSessions(args.slice(1))
  const sub = args[0]
  if (sub === "start") return runStart(args.slice(1))
  if (sub === "prompt") return runPrompt(args.slice(1))
  if (sub === "show") return runShow(args.slice(1))
  if (sub === "stop" || sub === "kill") return runStop(args.slice(1))
  if (sub === "pin") return runPin(args.slice(1), true)
  if (sub === "unpin") return runPin(args.slice(1), false)
  if (sub === "gc") return runGc(args.slice(1))
  if (sub === "continue-interrupted") return runContinueInterrupted(args.slice(1))
  if (sub === "terminal") return runTerminal(args.slice(1))
  if (sub === "export") return runExport(args.slice(1))
  if (sub === "story") return runStory(args.slice(1))
  if (sub === "find") return runFind(args.slice(1))
  if (sub === "recap") return runRecap(args.slice(1))
  if (sub === "report") return runReport(args.slice(1))
  if (sub === "mirror") return runMirror(args.slice(1))
  if (sub === "restart") return runRestart(args.slice(1))
  if (sub === "switch-profile") return runSwitchProfile(args.slice(1))
  if (sub === "wait") return runWait(args.slice(1))
  if (sub === "queue") return runQueue(args.slice(1))
  if (sub === "inbox") return runInbox(args.slice(1))
  if (sub === "message") return runMessage(args.slice(1))
  if (sub === "checkpoint") return runCheckpoint(args.slice(1))
  if (sub === "handoff") return runHandoff(args.slice(1))
  if (sub === "migrate") return runMigrate(args.slice(1))
  if (sub === "board") {
    const { runBoard } = await import("./sessions-board.js")
    return runBoard(args.slice(1))
  }

  // The list view takes no positionals, so a bare word here is a mistyped
  // subcommand. Say so instead of letting parseArgs throw a stack trace.
  if (sub !== undefined && !sub.startsWith("-")) {
    process.stderr.write(unknownSessionsSubcommandMessage(sub))
    return 2
  }

  let statsMode: StatsMode | undefined
  let listArgs: readonly string[] = args
  try {
    const extracted = extractStatsFlag(args)
    statsMode = extracted.stats
    listArgs = extracted.rest
  } catch (err) {
    if (!(err instanceof StatsFlagError)) throw err
    process.stderr.write(`agentproto sessions: ${err.message}\n`)
    return 2
  }

  let values: ReturnType<typeof parseListArgs>["values"]
  try {
    values = parseListArgs(listArgs).values
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (typeof code !== "string" || !code.startsWith("ERR_PARSE_ARGS")) throw err
    const bare = listArgs.find((a) => !a.startsWith("-"))
    process.stderr.write(
      bare !== undefined
        ? unknownSessionsSubcommandMessage(bare)
        : `agentproto sessions: ${(err as Error).message}\n  Run \`agentproto sessions --help\` for usage.\n`
    )
    return 2
  }
  const listQuery = buildSessionListQuery(values)
  if (listQuery && values.watch) {
    process.stderr.write("agentproto sessions: list filters can't be combined with --watch\n")
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions")
    return 2
  }
  const endpoint = report.found

  if (values.attach) {
    return runAttach({
      endpoint,
      idOrName: values.attach,
      colour: !values["no-color"],
    })
  }

  if (statsMode) {
    if (values.watch) {
      process.stderr.write("agentproto sessions: --stats can't be combined with --watch\n")
      return 2
    }
    return runListStats(endpoint.url, statsMode, {
      json: values.json === true,
      colour: !values["no-color"] && process.stdout.isTTY === true,
      attentionDelaySec: await resolveAttentionDelaySec(),
    })
  }

  if (values.json) {
    const list = await fetchSessions(endpoint.url, listQuery)
    process.stdout.write(JSON.stringify(list, null, 2) + "\n")
    return 0
  }

  if (values.watch) {
    // Grace window for the presence classifier — daemon config could override
    // the 60s default; resolved once here and threaded through every renderer.
    const attentionDelaySec = await resolveAttentionDelaySec()
    return values.simple
      ? runWatchSimple(endpoint, !values["no-color"], attentionDelaySec)
      : runWatch(endpoint, !values["no-color"], attentionDelaySec)
  }

  // One-shot
  const projected = parseFieldList(values.fields)
  const page =
    projected.length > 0
      ? {
          projected: true as const,
          ...(await fetchSessionsPage<Record<string, unknown>>(endpoint.url, listQuery)),
        }
      : {
          projected: false as const,
          ...(await fetchSessionsPage(endpoint.url, listQuery)),
        }
  if (page.projected) {
    printProjectedTable(page.sessions, projected)
  } else {
    printTable(page.sessions, await resolveAttentionDelaySec())
  }
  if (listQuery && page.total !== undefined) {
    process.stdout.write(`\x1b[2m${page.sessions.length} of ${page.total} matching sessions\x1b[0m\n`)
  }
  return 0
}

type SessionListFlags = {
  q?: string | undefined
  label?: string | undefined
  cwd?: string | undefined
  "exclude-noise"?: boolean | undefined
  "exclude-label-prefix"?: string[] | undefined
  "exclude-label"?: string[] | undefined
  "exclude-kind"?: string[] | undefined
  "root-only"?: boolean | undefined
  parent?: string | undefined
  "updated-since"?: string | undefined
  "started-since"?: string | undefined
  status?: string | undefined
  alive?: boolean | undefined
  limit?: string | undefined
  fields?: string | undefined
}

/** `GET /sessions` query string for the list flags, or undefined when none were passed. */
function buildSessionListQuery(v: SessionListFlags): string | undefined {
  const qs = new URLSearchParams()
  const put = (k: string, val: string | undefined): void => {
    if (val !== undefined && val !== "") qs.set(k, val)
  }
  const putAll = (k: string, vals: string[] | undefined): void => {
    for (const val of vals ?? []) qs.append(k, val)
  }
  put("q", v.q)
  put("label", v.label)
  put("cwd", v.cwd)
  putAll("excludeLabelPrefix", v["exclude-label-prefix"])
  putAll("excludeLabels", v["exclude-label"])
  putAll("excludeKinds", v["exclude-kind"])
  if (v["root-only"]) qs.set("rootOnly", "true")
  put("parentSessionId", v.parent)
  put("updatedSince", v["updated-since"])
  put("startedSince", v["started-since"])
  if (v["exclude-noise"]) qs.set("excludeNoise", "true")
  put("status", v.status)
  if (v.alive) qs.set("onlyAlive", "true")
  put("limit", v.limit)
  put("fields", parseFieldList(v.fields).join(","))
  const text = qs.toString()
  return text === "" ? undefined : text
}

/** `agentproto sessions --stats[=full]` - see sessions-stats.ts. */
async function runListStats(
  baseUrl: string,
  mode: StatsMode,
  opts: { json: boolean; colour: boolean; attentionDelaySec: number },
): Promise<number> {
  let report: LabeledProcessStatsReport
  try {
    report = await httpGetJson<LabeledProcessStatsReport>(`${baseUrl}/sessions/stats?detail=${mode}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(
      `agentproto sessions: could not read session stats (${msg})` +
        (/404/.test(msg)
          ? ". A daemon started before this feature has no /sessions/stats route - restart it to pick it up.\n"
          : ".\n"),
    )
    return 1
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n")
    return 0
  }
  const list = await fetchSessions(baseUrl)
  const rows = sortPinnedFirst(list).map(s => ({
    id: s.id,
    label: s.label ?? s.name ?? "",
    kind: terminalKindMark(s) || s.kind,
    status: statusLabel(s, opts.attentionDelaySec),
  }))
  process.stdout.write(renderStatsTable(rows, report, { colour: opts.colour, mode }))
  return 0
}

const TURN_RETRY_ALL_CLASSES = ["rate-limit", "upstream-5xx", "no-output-stall"]
/** `usage-limit` is accepted but opt-in: it is not part of `all`. */
/** `quota-exhausted` is the AIP-46 name of `usage-limit`; the daemon maps it. */
const TURN_RETRY_CLASSES = [...TURN_RETRY_ALL_CLASSES, "usage-limit", "quota-exhausted"]
const TURN_RETRY_ACTIONS = ["retry", "migrate"]

/** Bounds the DAEMON's schema (`turnRetryInputSchema` in
 *  `turn-retry-policy.ts`) enforces. Validated here too: the daemon drops a
 *  policy that fails them whole, so a value this parser accepts but the
 *  daemon rejects would silently disable retries instead of failing loudly. */
const TURN_RETRY_INT_MS_KEYS = ["baseDelayMs", "maxDelayMs"]

/** Parse `--turn-retry`: `all`, a comma list of classes, or a JSON object
 *  (`on` required, numeric knobs optional — the daemon fills defaults).
 *  Returns the body object, or an error message string. */
export function parseTurnRetryFlag(raw: string): Record<string, unknown> | string {
  const trimmed = raw.trim()
  let obj: Record<string, unknown>
  if (trimmed.startsWith("{")) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (err) {
      return `bad JSON: ${err instanceof Error ? err.message : String(err)}`
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "expected a JSON object"
    obj = parsed as Record<string, unknown>
  } else if (trimmed === "all") {
    obj = { on: [...TURN_RETRY_ALL_CLASSES] }
  } else if (trimmed === "off") {
    // An explicit opt-out, the runtime's empty-`on` shape: a disabled policy
    // (empty `on`) and `null` are equivalent at spawn time.
    return { on: [] }
  } else {
    obj = { on: trimmed.split(",").map(s => s.trim()).filter(Boolean) }
  }
  const on = obj.on
  if (!Array.isArray(on) || on.length === 0) return `"on" must list at least one of ${TURN_RETRY_CLASSES.join(", ")}, or use "off"`
  const unknown = on.filter(c => typeof c !== "string" || !TURN_RETRY_CLASSES.includes(c))
  if (unknown.length > 0) {
    return `unknown class(es) ${unknown.map(String).join(", ")} — expected ${TURN_RETRY_CLASSES.join(", ")} or "all"`
  }
  for (const key of TURN_RETRY_INT_MS_KEYS) {
    const v = obj[key]
    if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 0)) {
      return `"${key}" must be a non-negative integer (ms)`
    }
  }
  const maxRetries = obj.maxRetries
  if (maxRetries !== undefined && (typeof maxRetries !== "number" || !Number.isInteger(maxRetries) || maxRetries < 1)) {
    return `"maxRetries" must be a positive integer (at least 1)`
  }
  const action = obj.action
  if (action !== undefined && (typeof action !== "string" || !TURN_RETRY_ACTIONS.includes(action))) {
    return `"action" must be one of ${TURN_RETRY_ACTIONS.join(", ")}`
  }
  const maxMigrations = obj.maxMigrations
  if (
    maxMigrations !== undefined &&
    (typeof maxMigrations !== "number" || !Number.isInteger(maxMigrations) || maxMigrations < 0)
  ) {
    return `"maxMigrations" must be a non-negative integer`
  }
  const factor = obj.factor
  if (factor !== undefined && (typeof factor !== "number" || !Number.isFinite(factor) || factor < 1)) {
    return `"factor" must be a number >= 1`
  }
  if (obj.retryAfterToolCalls !== undefined && typeof obj.retryAfterToolCalls !== "boolean") {
    return `"retryAfterToolCalls" must be a boolean`
  }
  const rotate = obj.rotate
  if (rotate !== undefined) {
    const ok =
      Array.isArray(rotate) &&
      rotate.length <= 16 &&
      rotate.every(
        t =>
          t &&
          typeof t === "object" &&
          typeof (t as { model?: unknown }).model === "string" &&
          (t as { model: string }).model.length > 0 &&
          ((t as { profileRef?: unknown }).profileRef === undefined ||
            typeof (t as { profileRef?: unknown }).profileRef === "string"),
      )
    if (!ok) return `"rotate" must be an array (max 16) of {"model": string, "profileRef"?: string}`
  }
  const rotateOn = obj.rotateOn
  if (rotateOn !== undefined) {
    if (!Array.isArray(rotateOn) || rotateOn.length === 0 || rotateOn.some(c => !TURN_RETRY_CLASSES.includes(c as string))) {
      return `"rotateOn" must list at least one of ${TURN_RETRY_CLASSES.join(", ")}`
    }
  }
  const cooldownMs = obj.cooldownMs
  if (cooldownMs !== undefined && (typeof cooldownMs !== "number" || !Number.isInteger(cooldownMs) || cooldownMs < 1)) {
    return `"cooldownMs" must be a positive integer (ms)`
  }
  return obj
}

/** Validate the JSON-object spelling of --cost-budget. Returns a short error
 *  message, or null when the value is a well-formed CostBudget
 *  `{ maxCostUsd: positive number, window: string, scope: "session"|"profile" }`. */
function costBudgetShapeError(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "expected a JSON object {maxCostUsd, window, scope}"
  }
  const obj = value as Record<string, unknown>
  const usd = obj.maxCostUsd
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) {
    return "maxCostUsd must be a positive number"
  }
  if (typeof obj.window !== "string" || obj.window.length === 0) {
    return 'window must be a rolling-window spec string (e.g. "5h", "7d", "P7D")'
  }
  if (obj.scope !== undefined && obj.scope !== "session" && obj.scope !== "profile") {
    return 'scope must be "session" or "profile"'
  }
  return null
}

async function runStart(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      cwd: { type: "string" },
      workspace: { type: "string" },
      preset: { type: "string" },
      model: { type: "string" },
      auth: { type: "string" },
      "base-url": { type: "string" },
      "auth-token": { type: "string" },
      "options-json": { type: "string" },
      prompt: { type: "string", short: "p" },
      agent: { type: "string" },
      label: { type: "string" },
      title: { type: "string" },
      attach: { type: "boolean" },
      json: { type: "boolean" },
      "no-color": { type: "boolean" },
      orchestrator: { type: "boolean" },
      "orchestrator-json": { type: "string" },
      "mcp-servers-json": { type: "string" },
      "hold-permissions": { type: "boolean" },
      "access-profile": { type: "string" },
      profile: { type: "string" },
      "max-cost-usd": { type: "string" },
      "cost-budget": { type: "string" },
      "turn-retry": { type: "string" },
      worktree: { type: "boolean" },
      "no-worktree": { type: "boolean" },
      mode: { type: "string" },
      effort: { type: "string" },
      sandbox: { type: "string" },
      browser: { type: "string" },
      "inference-endpoint": { type: "string" },
      "inference-model": { type: "string" },
      "inference-force": { type: "boolean" },
      "inference-headroom-pct": { type: "string" },
    },
  })
  const slug = positionals[0]
  // `--inference-endpoint`/`--inference-model` can stand in for the adapter
  // slug too (SESSION-INFERENCE-BINDING item 3) — the daemon defaults it to
  // "pi" when neither a slug nor a preset was given (see http-server.ts's
  // `POST /sessions/agent`).
  const hasInference = Boolean(values["inference-endpoint"] || values["inference-model"])
  if (!slug && !values.preset && !hasInference) {
    process.stderr.write(
      "agentproto sessions start: missing adapter slug or --preset.\n" +
        "  Try: agentproto sessions start claude-code --attach\n" +
        "       agentproto sessions start --preset fast-deepseek --attach\n" +
        "       agentproto sessions start --inference-endpoint lmstudio --attach   " +
        "(defaults to the pi harness)\n"
    )
    return 2
  }
  if (positionals.length > 1) {
    process.stderr.write(
      `agentproto sessions start: unexpected extra positionals: ${positionals
        .slice(1)
        .join(" ")}\n`
    )
    return 2
  }
  // `--profile` is the short alias of `--access-profile` (the flag handoff
  // uses, so one spelling works on every session verb — issue 2026-11-21).
  // Same value twice is fine; conflicting values are a usage error.
  if (
    values.profile !== undefined &&
    values["access-profile"] !== undefined &&
    values.profile !== values["access-profile"]
  ) {
    process.stderr.write(
      "agentproto sessions start: --profile and --access-profile are the same flag; pass only one value.\n",
    )
    return 2
  }

  // Parse --orchestrator-json / --mcp-servers-json client-side, before any
  // network activity, so malformed JSON fails fast with a clear message
  // instead of surfacing as an opaque 400 from the daemon.
  let orchestrator: boolean | Record<string, unknown> | undefined
  if (values["orchestrator-json"] !== undefined) {
    try {
      orchestrator = JSON.parse(values["orchestrator-json"])
    } catch (err) {
      process.stderr.write(
        `agentproto sessions start: invalid --orchestrator-json: ${err instanceof Error ? err.message : String(err)}\n`
      )
      return 2
    }
  } else if (values.orchestrator) {
    orchestrator = true
  }

  let mcpServers: AcpMcpServer[] | undefined
  if (values["mcp-servers-json"] !== undefined) {
    const raw = values["mcp-servers-json"]
    let text: string
    if (raw.startsWith("@")) {
      const filePath = resolve(raw.slice(1))
      try {
        const { readFile } = await import("node:fs/promises")
        text = await readFile(filePath, "utf8")
      } catch (err) {
        process.stderr.write(
          `agentproto sessions start: could not read --mcp-servers-json file "${filePath}": ${err instanceof Error ? err.message : String(err)}\n`
        )
        return 2
      }
    } else {
      text = raw
    }
    try {
      const parsed = JSON.parse(text)
      if (!Array.isArray(parsed)) {
        throw new Error("expected a JSON array of {name, transport, ref?}")
      }
      mcpServers = parsed
    } catch (err) {
      process.stderr.write(
        `agentproto sessions start: invalid --mcp-servers-json: ${err instanceof Error ? err.message : String(err)}\n`
      )
      return 2
    }
  }

  // Parse --options-json client-side (same @file convention as
  // --mcp-servers-json) so malformed JSON fails fast, before any network
  // activity. --base-url / --auth-token are sugar for the same manifest
  // `options` map (claude-code/claude-sdk's `base_url`/`auth_token` — see
  // adapters/claude-code and adapters/claude-sdk); merged in after so the
  // discrete flags win over a colliding key in --options-json.
  let options: Record<string, boolean | number | string> | undefined
  if (values["options-json"] !== undefined) {
    const raw = values["options-json"]
    let text: string
    if (raw.startsWith("@")) {
      const filePath = resolve(raw.slice(1))
      try {
        const { readFile } = await import("node:fs/promises")
        text = await readFile(filePath, "utf8")
      } catch (err) {
        process.stderr.write(
          `agentproto sessions start: could not read --options-json file "${filePath}": ${err instanceof Error ? err.message : String(err)}\n`
        )
        return 2
      }
    } else {
      text = raw
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("expected a JSON object of option id -> value")
      }
      options = parsed as Record<string, boolean | number | string>
    } catch (err) {
      process.stderr.write(
        `agentproto sessions start: invalid --options-json: ${err instanceof Error ? err.message : String(err)}\n`
      )
      return 2
    }
  }
  if (values["base-url"] || values["auth-token"]) {
    options = { ...options }
    if (values["base-url"]) options.base_url = values["base-url"]
    if (values["auth-token"]) options.auth_token = values["auth-token"]
  }

  // Parse --sandbox client-side, before any network activity. A bare
  // provider slug (e.g. "e2b") passes through as a string; anything that
  // parses as JSON (inline AIP-36 SandboxDefinition, optionally with
  // `reuse: "<sandboxId>"`) is sent as an object instead — same @file
  // convention as --mcp-servers-json/--options-json above. The daemon
  // validates the parsed value against `sandboxSpecWithReuseSchema`
  // (http-server.ts's `parseSandboxField`), so malformed shapes still fail
  // there with a clear error; this parse only decides string-vs-object.
  let sandbox: string | Record<string, unknown> | undefined
  if (values.sandbox !== undefined) {
    const raw = values.sandbox
    let text: string
    if (raw.startsWith("@")) {
      const filePath = resolve(raw.slice(1))
      try {
        const { readFile } = await import("node:fs/promises")
        text = await readFile(filePath, "utf8")
      } catch (err) {
        process.stderr.write(
          `agentproto sessions start: could not read --sandbox file "${filePath}": ${err instanceof Error ? err.message : String(err)}\n`
        )
        return 2
      }
    } else {
      text = raw
    }
    const trimmed = text.trim()
    if (trimmed.startsWith("{")) {
      try {
        sandbox = JSON.parse(trimmed) as Record<string, unknown>
      } catch (err) {
        process.stderr.write(
          `agentproto sessions start: invalid --sandbox JSON: ${err instanceof Error ? err.message : String(err)}\n`
        )
        return 2
      }
    } else {
      sandbox = trimmed
    }
  }

  // --worktree and --no-worktree are opposite overrides — both being set is a
  // usage error, rejected before any network activity like the other fast-fail
  // checks above.
  if (values.worktree && values["no-worktree"]) {
    process.stderr.write(
      "agentproto sessions start: --worktree and --no-worktree are mutually exclusive.\n"
    )
    return 2
  }

  // Parse --max-cost-usd client-side, before any network activity: a
  // malformed number should fail here, not as an opaque daemon-side 400.
  let maxCostUsd: number | undefined
  if (values["max-cost-usd"] !== undefined) {
    const n = Number(values["max-cost-usd"])
    if (!Number.isFinite(n) || n <= 0) {
      process.stderr.write(
        `agentproto sessions start: invalid --max-cost-usd "${values["max-cost-usd"]}" — expected a positive USD amount, e.g. --max-cost-usd 5\n`
      )
      return 2
    }
    maxCostUsd = n
  }

  // Parse --cost-budget client-side. Two spellings:
  //   compact   <usd>:<window>[:<scope>]   e.g. 20:5h:profile, 15:7d
  //   JSON      {"maxCostUsd":20,"window":"5h","scope":"profile"}
  // The compact form covers the common case without JSON typing; the JSON
  // form is the honest pass-through when a caller is scripting the full
  // CostBudget shape. `window` specs never contain ':' and a USD amount never
  // does either, so ':' is an unambiguous separator.
  let costBudget: unknown
  if (values["cost-budget"] !== undefined) {
    const raw = values["cost-budget"].trim()
    if (raw.startsWith("{")) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        process.stderr.write(
          `agentproto sessions start: invalid --cost-budget JSON: ${err instanceof Error ? err.message : String(err)}\n`
        )
        return 2
      }
      const err = costBudgetShapeError(parsed)
      if (err) {
        process.stderr.write(`agentproto sessions start: invalid --cost-budget: ${err}\n`)
        return 2
      }
      // The daemon's schema requires `scope`; default it exactly like the
      // compact spelling does.
      costBudget = { scope: "session", ...(parsed as Record<string, unknown>) }
    } else {
      const parts = raw.split(":")
      if (parts.length < 2 || parts.length > 3) {
        process.stderr.write(
          `agentproto sessions start: invalid --cost-budget "${raw}" — expected <usd>:<window>[:<scope>], e.g. 20:5h:profile\n`
        )
        return 2
      }
      const [usdRaw, window, scopeRaw] = parts
      const usd = Number(usdRaw)
      if (!Number.isFinite(usd) || usd <= 0) {
        process.stderr.write(
          `agentproto sessions start: invalid --cost-budget "${raw}" — the USD amount must be a positive number\n`
        )
        return 2
      }
      if (!window) {
        process.stderr.write(
          `agentproto sessions start: invalid --cost-budget "${raw}" — the rolling window is required (e.g. 5h, 7d, P7D)\n`
        )
        return 2
      }
      const scope = scopeRaw ?? "session"
      if (scope !== "session" && scope !== "profile") {
        process.stderr.write(
          `agentproto sessions start: invalid --cost-budget scope "${scope}" — expected "session" or "profile"\n`
        )
        return 2
      }
      costBudget = { maxCostUsd: usd, window, scope }
    }
  }

  let turnRetry: Record<string, unknown> | undefined
  if (values["turn-retry"] !== undefined) {
    const parsed = parseTurnRetryFlag(values["turn-retry"])
    if (typeof parsed === "string") {
      process.stderr.write(`agentproto sessions start: invalid --turn-retry: ${parsed}\n`)
      return 2
    }
    turnRetry = parsed
  }

  let browser: "headless" | false | undefined
  if (values.browser !== undefined) {
    if (values.browser === "headless") browser = "headless"
    else if (["off", "false", "none"].includes(values.browser)) browser = false
    else {
      process.stderr.write(
        `agentproto sessions start: invalid --browser "${values.browser}" (expected headless|off).\n`
      )
      return 2
    }
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions start")
    return 2
  }
  const endpoint = report.found

  if (values.auth !== undefined && values.auth !== "subscription" && values.auth !== "api-key") {
    process.stderr.write(
      `agentproto sessions start: invalid --auth "${values.auth}" (expected subscription|api-key).\n`
    )
    return 2
  }

  const body: Record<string, unknown> = {}
  if (slug) body.harness = slug
  if (values.preset) body.presetId = values.preset
  // Default cwd to the shell directory (like git/npm) when neither --cwd nor
  // --workspace is given, instead of silently using the daemon active
  // workspace. An explicit --workspace still resolves its cwd daemon-side.
  if (values.cwd) body.cwd = resolve(values.cwd)
  else if (!values.workspace) body.cwd = process.cwd()
  if (values.workspace) body.workspaceSlug = values.workspace
  if (values.model) body.model = values.model
  // Mode selection only — no --auth-token/--auth-api-key flag. Passing a
  // secret as a bare CLI arg would land in shell history + process listing
  // (ps); the credential itself must come from
  // ~/.agentproto/config.json's defaults.adapters.<slug>.auth.{token,apiKey}
  // (never inherited from the shell, per the auth-mode design).
  if (values.auth) body.auth = { mode: values.auth }
  // Named billing profile — the CLI twin of the MCP `agent_start` tool's
  // `access.profileRef` field. A bare `--auth subscription|api-key` says the
  // MODE but never names a profile; this pins the exact auth profile (billed
  // endpoint + method/credential) the daemon resolves via
  // `resolveAccessProfileAuth`. Mutation-free: the secret itself is resolved
  // daemon-side, never carried over HTTP/on the command line. `--profile`
  // is the short alias of `--access-profile` (validated up front).
  const accessProfileRef = values.profile ?? values["access-profile"]
  if (accessProfileRef) body.access = { profileRef: accessProfileRef }
  // Bind this spawn to a local/LAN inference endpoint — the CLI twin of the
  // MCP `agent_start` tool's `inference` field.
  if (hasInference) {
    let headroomPct: number | undefined
    if (values["inference-headroom-pct"] !== undefined) {
      const n = Number(values["inference-headroom-pct"])
      if (!Number.isFinite(n) || n < 0 || n > 95) {
        process.stderr.write(
          `agentproto sessions start: invalid --inference-headroom-pct "${values["inference-headroom-pct"]}" (expected a number 0-95).\n`
        )
        return 2
      }
      headroomPct = n
    }
    body.inference = {
      ...(values["inference-endpoint"] ? { endpoint: values["inference-endpoint"] } : {}),
      ...(values["inference-model"] ? { model: values["inference-model"] } : {}),
      ...(values["inference-force"] ? { force: true } : {}),
      ...(headroomPct !== undefined ? { headroomPct } : {}),
    }
  }
  // Spend caps — the CLI twins of the MCP `agent_start` tool's `maxCostUsd`
  // and `costBudget` fields. DIFFERENT things (the help must not blur them):
  //   maxCostUsd  the HARD ceiling — the daemon KILLS the session at the next
  //               turn end once its cost crosses it.
  //   costBudget  a windowed governance cap that NEVER kills the session —
  //               crossing it trips a policy (policy:failed) for a supervisor
  //               to act on. `{ maxCostUsd, window, scope }` as parsed above.
  if (maxCostUsd !== undefined) body.maxCostUsd = maxCostUsd
  if (costBudget !== undefined) body.costBudget = costBudget
  // Opt-in turn retry — the CLI twin of `agent_start.turnRetry`.
  if (turnRetry !== undefined) body.turnRetry = turnRetry
  // Worktree isolation — the CLI twin of the MCP `agent_start` tool's
  // `worktree` field. `--worktree` requests True (auto-mint a slug/branch on
  // `origin/main`); `--no-worktree` forces False even when the daemon's
  // `worktrees.isolation` policy would otherwise isolate. Omitted ⇒ the
  // daemon's policy decides, matching today's behaviour.
  if (values.worktree) body.worktree = true
  if (values["no-worktree"]) body.worktree = false
  // Manifest-declared mode id + reasoning effort — the CLI twins of the MCP
  // `agent_start` `mode`/`effort` fields. Sent verbatim; the daemon validates
  // them against each adapter's declared modes / each model's effort calibration.
  if (values.mode) body.mode = values.mode
  if (values.effort) body.effort = values.effort
  // Sandbox spawn — the CLI twin of the MCP `agent_start` tool's `sandbox`
  // field. A provider slug (string) boots/reconnects via that provider; an
  // inline object is the AIP-36 SandboxDefinition, forwarded verbatim.
  if (sandbox !== undefined) body.sandbox = sandbox
  if (options !== undefined && Object.keys(options).length > 0) body.options = options
  if (values.prompt) body.prompt = values.prompt
  // AIP-42 manifest defaults — `--agent <id-or-path>`. A value that looks like
  // a file path (ends in `.md`, or contains `/` without the `@owner/` id
  // prefix) is an explicit `agentPath`; anything else is a logical `agentId`
  // resolved under the session's `.agents/` root by the daemon.
  if (values.agent) {
    const ref = values.agent
    if (ref.endsWith(".md") || (ref.includes("/") && !ref.startsWith("@"))) body.agentPath = ref
    else body.agentId = ref
  }
  if (values.label) body.label = values.label
  // Explicit title (FIX C): overrides the first-sentence-of-prompt derivation
  // the daemon would otherwise apply. `label` still out-ranks it in the UI.
  if (values.title) body.title = values.title
  if (orchestrator !== undefined) body.orchestrator = orchestrator
  if (mcpServers !== undefined) body.mcpServers = mcpServers
  if (values["hold-permissions"]) body.permissionHold = true
  if (browser !== undefined) body.browser = browser
  // Source label: this spawn came from the agentproto CLI (#575).
  body.origin = "cli"

  type StartResponse = SessionDescriptor & { warnings?: string[] }
  let desc: StartResponse
  try {
    desc = await httpPostJson<StartResponse>(
      `${endpoint.url}/sessions/agent`,
      body,
      endpoint.token,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 401/.test(msg)) {
      process.stderr.write(
        (await explain401(endpoint, "agentproto sessions start")) + "\n",
      )
    } else {
      process.stderr.write(`agentproto sessions start: ${describeSpawnFailure(msg)}\n`)
    }
    return 1
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(desc, null, 2) + "\n")
  } else {
    for (const warning of desc.warnings ?? []) {
      process.stderr.write(`agentproto sessions start: warning: ${warning}\n`)
    }
    process.stdout.write(
      `agentproto sessions start: spawned ${desc.kind} ${desc.id}` +
        ` (${desc.status}) — ${desc.command}` +
        // The worktree this session was provisioned into, when it has one —
        // surfaced in the plain-text success line (not just `--json`) so a
        // caller who asked for `--worktree` can immediately `cd` / verify.
        (desc.worktreePath ? `\n  worktree: ${desc.worktreePath}` : "") +
        `\n`
    )
  }

  if (values.attach) {
    return runAttach({
      endpoint,
      idOrName: desc.id,
      colour: !values["no-color"],
    })
  }
  return 0
}

/**
 * Re-frame a daemon spawn failure (`POST /sessions/agent`) into an
 * actionable CLI message. The daemon returns structured error bodies like
 *
 *   HTTP 400: {"error":"access_profile_ineligible","message":"profile \"x\" ..."}
 *
 * for the named-access-profile path (`session-spawn.ts`'s
 * `resolveAccessProfileAuth`). Raw, that reads as an opaque HTTP status +
 * JSON blob; here we surface the daemon's own `message` (which already names
 * the profile, adapter, route, and billed endpoint) inside a hint that tells
 * the caller the flag they passed (`--access-profile`) is what's being
 * rejected and where to look for eligible profiles. Any other daemon JSON
 * error is rendered by `describeDaemonError` (its `message` first, the codes
 * and status last — e.g. the missing-credential hint); a non-JSON failure is
 * returned unchanged.
 */
export function describeSpawnFailure(msg: string): string {
  const m = /^HTTP \d+:\s*/i.exec(msg)
  const bodyText = m ? msg.slice(m[0].length) : null
  if (!bodyText) return msg
  let body: { error?: string; message?: string } | null = null
  try {
    body = JSON.parse(bodyText) as { error?: string; message?: string }
  } catch {
    return msg
  }
  if (
    body &&
    (body.error === "access_profile_ineligible" ||
      body.error === "access_profile_not_found")
  ) {
    const why = body.message ?? "the named access profile was rejected."
    return (
      `${body.error}: ${why}\n` +
      "  --profile (alias --access-profile) rejected this spawn. ProfileRef and its billed endpoint are shown above; " +
      "re-run with an eligible profileRef (the message above names the stored profiles that would work; " +
      "agentproto auth status and agentproto auth profile list show them too), or drop the flag " +
      "to let the daemon pick its default profile."
    )
  }
  return describeDaemonError(msg)
}

/**
 * Re-frame a daemon RESTART failure that carries the typed restart payload
 * (`{error:{code,reason,action?,message}, message}` — what the daemon's
 * restart surfaces return when a box is gone, its provider is missing, the
 * override was rejected, …).
 *
 * `formatHttpError` keeps a JSON body intact behind its `HTTP <status>: `
 * prefix, so the payload is reachable from the message `httpPostJson`
 * rejects with. When it is, the human `reason` comes FIRST (the line a
 * person reads) and the technical `message` follows on an indented line;
 * anything untyped is returned byte-for-byte unchanged, so every other
 * failure keeps today's output.
 */
export function describeRestartFailure(msg: string): string {
  const m = /^HTTP \d+:\s*/i.exec(msg)
  const bodyText = m ? msg.slice(m[0].length) : msg
  let body: { error?: unknown; message?: unknown }
  try {
    body = JSON.parse(bodyText.trim()) as { error?: unknown; message?: unknown }
  } catch {
    return msg
  }
  const err = body.error
  if (!err || typeof err !== "object") return msg
  const typed = err as { code?: unknown; reason?: unknown; message?: unknown }
  if (typeof typed.code !== "string" || typeof typed.reason !== "string") return msg
  const detail =
    typeof typed.message === "string"
      ? typed.message
      : typeof body.message === "string"
        ? body.message
        : null
  return detail ? `${typed.reason}\n  ${detail}` : typed.reason
}

/**
 * `agentproto sessions prompt <id-or-name> --prompt <text> [--wait] [--interrupt]
 *                              [--force] [--json]`
 *
 * CLI parity for the daemon's `POST /sessions/:id/prompt` — the same route
 * `agent_prompt` (MCP) and the VS Code panel already use to send a follow-up
 * message into a session that's already running, but which had no `sessions`
 * verb of its own. Without it, reaching a live session from the shell meant
 * hand-crafting a `curl -X POST .../sessions/:id/prompt` against daemon
 * internals (endpoint discovery + bearer token) that every other verb here
 * already wraps.
 *
 * Default is fire-and-forget + queued (`?wait=false`, `queue: true`): safe
 * against a busy session (appends to its FIFO instead of the 409 a bare
 * `queue: false` admission would hit) and doesn't block the CLI on however
 * long the session's turn takes. `--wait` switches to the blocking route
 * (`sendPrompt`, no `queue`/`force` — see the HTTP route's own comment for
 * why those are blocking-mode-incompatible) for callers who want the command
 * to return only once the turn this prompt starts has drained.
 */
async function runPrompt(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      prompt: { type: "string", short: "p" },
      wait: { type: "boolean" },
      interrupt: { type: "boolean" },
      force: { type: "boolean" },
      json: { type: "boolean" },
    },
  })
  const id = positionals[0]
  if (!id || !values.prompt) {
    process.stderr.write(
      "agentproto sessions prompt: missing session id or --prompt.\n" +
        "  Try: agentproto sessions prompt <id-or-name> --prompt \"go check X\"\n" +
        "       agentproto sessions prompt <id-or-name> --prompt \"redirect now\" --interrupt\n" +
        "       agentproto sessions prompt <id-or-name> --prompt \"...\" --wait\n",
    )
    return 2
  }
  if (positionals.length > 1) {
    process.stderr.write(
      `agentproto sessions prompt: unexpected extra positionals: ${positionals
        .slice(1)
        .join(" ")}\n`,
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions prompt")
    return 2
  }
  const endpoint = report.found

  const url = values.wait
    ? `${endpoint.url}/sessions/${encodeURIComponent(id)}/prompt`
    : `${endpoint.url}/sessions/${encodeURIComponent(id)}/prompt?wait=false`
  const body: Record<string, unknown> = { prompt: values.prompt }
  if (values.interrupt) body.interrupt = true
  // queue/force are blocking-mode-incompatible server-side (see the route's
  // own comment) — only sent on the fire-and-forget arm.
  if (!values.wait) {
    body.queue = true
    if (values.force) body.force = true
  }

  try {
    const result = await httpPostJson<Record<string, unknown>>(url, body, endpoint.token)
    if (values.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    } else if (values.wait) {
      process.stdout.write(`agentproto sessions prompt: ${id} turn complete\n`)
    } else {
      const pending = result.pending === true
      process.stdout.write(
        pending
          ? `agentproto sessions prompt: queued for ${id}` +
              ` (position ${String(result.queuePosition)})\n`
          : `agentproto sessions prompt: sent to ${id}\n`,
      )
    }
    return 0
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 401/.test(msg)) {
      process.stderr.write(
        (await explain401(endpoint, "agentproto sessions prompt")) + "\n",
      )
      return 1
    }
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(`agentproto sessions prompt: no session "${id}".\n`)
      return 2
    }
    if (/HTTP 409/.test(msg)) {
      process.stderr.write(
        `agentproto sessions prompt: ${id} is not alive or mid-turn` +
          " (retry with --interrupt or --wait, or omit --wait to queue).\n",
      )
      return 1
    }
    process.stderr.write(`agentproto sessions prompt: ${describeDaemonError(msg)}\n`)
    return 1
  }
}

/** Render a session's derived outcome as an indented text block —
 *  `sessions show`'s OUTCOME section. Pure, for tests. */
export function formatOutcomeBlock(outcome: NonNullable<SessionDescriptor["outcome"]>): string {
  const t = outcome.termination
  const term = [t.status, t.reason, t.midTurn ? "mid-turn" : undefined, t.exitCode !== undefined ? `exit ${t.exitCode}` : undefined]
    .filter(Boolean)
    .join(" · ")
  const lines = [`OUTCOME  ${outcome.status}  (ended: ${term})`]
  if (outcome.summary) lines.push(`  summary:  ${outcome.summary}`)
  for (const a of outcome.artifacts ?? []) lines.push(`  ${a.type}:${" ".repeat(Math.max(1, 9 - a.type.length))}${a.ref}${a.title ? `  ${a.title}` : ""}`)
  for (const l of outcome.links ?? []) lines.push(`  ${l.rel}:${" ".repeat(Math.max(1, 9 - l.rel.length))}${l.ref}${l.title ? `  ${l.title}` : ""}`)
  const c = outcome.cost
  if (c) {
    const parts = [
      c.usd !== undefined ? `$${c.usd.toFixed(2)}` : undefined,
      c.tokensIn !== undefined ? `${c.tokensIn} in` : undefined,
      c.tokensOut !== undefined ? `${c.tokensOut} out` : undefined,
      c.durationMs !== undefined ? formatDuration(c.durationMs) : undefined,
    ].filter(Boolean)
    if (parts.length) lines.push(`  cost:     ${parts.join(" · ")}`)
  }
  return lines.join("\n") + "\n"
}

/**
 * `agentproto sessions show <id-or-name> [--json]` — one session's detail
 * (GET /sessions/:id). `--json` prints the full descriptor, `outcome`
 * included; the text form prints a short header plus the OUTCOME block.
 */
async function runShow(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
    },
  })
  const id = positionals[0]
  if (!id || positionals.length > 1) {
    process.stderr.write("usage: agentproto sessions show <id-or-name> [--json]\n")
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions show")
    return 2
  }
  const endpoint = report.found
  let desc: SessionDescriptor
  try {
    desc = await httpGetJson<SessionDescriptor>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}`,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 401/.test(msg)) {
      process.stderr.write((await explain401(endpoint, "agentproto sessions show")) + "\n")
      return 1
    }
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(`agentproto sessions show: no session "${id}".\n`)
      return 2
    }
    process.stderr.write(`agentproto sessions show: ${describeDaemonError(msg)}\n`)
    return 1
  }
  if (values.json) {
    process.stdout.write(JSON.stringify(desc, null, 2) + "\n")
    return 0
  }
  const name = desc.name ?? desc.label ?? desc.title
  const header = [
    `${desc.id}${name ? `  ${name}` : ""}`,
    `  status:   ${desc.status}${desc.endedReason ? ` (${desc.endedReason})` : ""}`,
    `  kind:     ${desc.kind}${(desc.harness ?? desc.adapterSlug) ? ` · ${desc.harness ?? desc.adapterSlug}` : ""}${desc.model ? ` · ${desc.model}` : ""}`,
    ...(desc.provisioning
      ? [`  provision: ${provisioningLabel(desc.provisioning)} (state ${desc.provisioning.state}, phase ${desc.provisioning.phase})`]
      : []),
    ...(desc.cwd ? [`  cwd:      ${desc.cwd}`] : []),
    `  started:  ${desc.startedAt}${desc.endedAt ? `  ended: ${desc.endedAt}` : ""}`,
    ...(desc.lastTurnErroredAt
      ? [
          `  ✗ last turn errored (${desc.lastTurnErroredAt})` +
            (desc.lastTurnErrorMessage ? `: ${desc.lastTurnErrorMessage}` : ""),
        ]
      : []),
  ]
  process.stdout.write(header.join("\n") + "\n")
  if (desc.outcome) process.stdout.write("\n" + formatOutcomeBlock(desc.outcome))
  return 0
}

/**
 * Resolve the sessions/transcript base dir the SAME way the daemon does:
 * config `sessions.eventsDir` > the hardcoded `~/.agentproto/sessions`.
 * `find`/`recap` read the index sidecars directly from here, so they work
 * with no daemon running (the provenance case this feature exists for).
 */
async function resolveSessionsBaseDir(): Promise<string> {
  const cfg = await loadConfig().catch(() => undefined)
  setDefaultSessionsBaseDir(cfg?.sessions?.eventsDir)
  return defaultTranscriptBaseDir()
}

/**
 * `agentproto sessions find <query> [--status <s>] [--limit N] [--json]` —
 * case-insensitive search across id prefix, label, title, cwd and workspace
 * slug, answered from the per-session `index.json` sidecars (never the
 * jsonl), so it is instant even on a store with thousands of sessions.
 */
async function runFind(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
      status: { type: "string" },
      limit: { type: "string" },
    },
  })
  const query = positionals.join(" ").trim()
  let limit = 20
  if (values.limit !== undefined) {
    const n = Number(values.limit)
    if (!Number.isInteger(n) || n < 1) {
      process.stderr.write("agentproto sessions find: --limit must be a positive integer\n")
      return 2
    }
    // Match the MCP surface's ceiling so the two never disagree.
    limit = Math.min(200, n)
  }
  const baseDir = await resolveSessionsBaseDir()
  const entries = readAllSessionIndexes(baseDir)
  const matches = searchSessionIndexes(entries, query, {
    ...(values.status ? { status: values.status } : {}),
    limit,
  })
  if (values.json) {
    process.stdout.write(JSON.stringify(matches, null, 2) + "\n")
    return 0
  }
  if (matches.length === 0) {
    process.stdout.write("No matching sessions.\n")
    return 0
  }
  const nameOf = (e: (typeof matches)[number]): string => e.label ?? e.title ?? ""
  const idWidth = Math.max(...matches.map(e => e.id.length), 4)
  const statusWidth = Math.max(...matches.map(e => e.status.length), 6)
  const nameWidth = Math.max(...matches.map(e => nameOf(e).length), 5)
  for (const e of matches) {
    process.stdout.write(
      `${e.id.padEnd(idWidth)}  ${e.status.padEnd(statusWidth)}  ` +
        `${nameOf(e).padEnd(nameWidth)}  ${e.cwd ?? ""}\n`,
    )
  }
  return 0
}

/**
 * `agentproto sessions recap <id-or-name> [--last N] [--json]` — one-glance
 * "where did we stop": the last K user prompts with timestamps, the final
 * assistant text of the last turn, and the session meta. Backed by the index
 * sidecar plus a bounded tail read of events.jsonl (seek from end, ≤256KB).
 */
async function runRecap(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
      last: { type: "string" },
    },
  })
  const id = positionals[0]
  if (!id || positionals.length > 1) {
    process.stderr.write("usage: agentproto sessions recap <id-or-name> [--last N] [--json]\n")
    return 2
  }
  let last = 8
  if (values.last !== undefined) {
    const n = Number(values.last)
    if (!Number.isInteger(n) || n < 1) {
      process.stderr.write("agentproto sessions recap: --last must be a positive integer\n")
      return 2
    }
    last = n
  }
  const baseDir = await resolveSessionsBaseDir()
  const entry = readSessionIndex(id, baseDir) ?? deriveIndexFromTranscript(id, baseDir)
  if (!entry) {
    process.stderr.write(`agentproto sessions recap: no session "${id}".\n`)
    return 2
  }
  const children = readAllSessionIndexes(baseDir)
    .filter(e => e.parentSessionId === id)
    .map(e => e.id)
  const recap = buildSessionRecap({
    entry,
    eventsPath: sessionEventsPath(id, baseDir),
    last,
    children,
  })
  if (values.json) {
    process.stdout.write(JSON.stringify(recap, null, 2) + "\n")
    return 0
  }
  const lines = [
    `${recap.id}${recap.label ?? recap.title ? `  ${recap.label ?? recap.title}` : ""}`,
    `  status:    ${recap.status}${recap.alive ? " (alive)" : ""}${recap.lastTurnReason ? ` · last turn ${recap.lastTurnReason}` : ""}`,
    `  model:     ${recap.model ?? "—"}${recap.adapter ? `  ·  ${recap.adapter}` : ""}`,
    `  cwd:       ${recap.cwd ?? "—"}`,
    `  parent:    ${recap.parentSessionId ?? "—"}   children: ${recap.children.length > 0 ? recap.children.join(", ") : "—"}`,
    `  started:   ${recap.startedAt}${recap.lastActivityAt ? `  last activity: ${recap.lastActivityAt}` : ""}`,
    `  turns:     ${recap.turnsCompleted ?? 0}${recap.costUsd !== undefined ? `   cost: $${recap.costUsd.toFixed(4)}` : ""}${recap.queuedPrompts !== undefined && recap.queuedPrompts > 0 ? `   queued: ${recap.queuedPrompts}` : ""}`,
  ]
  if (recap.prompts.length > 0) {
    lines.push("", `LAST ${recap.prompts.length} USER PROMPT(S)`)
    for (const p of recap.prompts) {
      lines.push(`  ${p.ts ? `[${p.ts}] ` : ""}${p.text.replace(/\s+/g, " ").trim()}`)
    }
  }
  if (recap.lastOutputText) {
    lines.push("", "LAST OUTPUT", `  ${recap.lastOutputText.replace(/\s+/g, " ").trim()}`)
  }
  process.stdout.write(lines.join("\n") + "\n")
  return 0
}

/**
 * `agentproto sessions report [--since 12h] [--topN 5] [--json]` — fleet-wide
 * session stats over a start-time window: counts by harness/model, status +
 * end-reason breakdown, total/average duration, tokens/cost (subscription vs
 * api-key), PRs opened, top-N costliest/longest sessions, currently-active
 * sessions, and permanent (`keepAlive`) agents. Same report the
 * `sessions_report` MCP tool returns, fetched from `GET /sessions/report`.
 */
async function runReport(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      since: { type: "string" },
      topN: { type: "string" },
      json: { type: "boolean" },
    },
  })
  const since = values.since ?? "12h"
  let topN: number | undefined
  if (values.topN !== undefined) {
    const n = Number(values.topN)
    if (!Number.isInteger(n) || n < 1) {
      process.stderr.write("agentproto sessions report: --topN must be a positive integer\n")
      return 2
    }
    topN = n
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions report")
    return 2
  }
  const endpoint = report.found

  const qs = new URLSearchParams({ since })
  if (topN !== undefined) qs.set("topN", String(topN))
  let sessionReport: SessionReport
  try {
    sessionReport = await httpGetJson<SessionReport>(`${endpoint.url}/sessions/report?${qs.toString()}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(
      `agentproto sessions report: could not read the report (${msg})` +
        (/404/.test(msg)
          ? ". A daemon started before this feature has no /sessions/report route - restart it to pick it up.\n"
          : ".\n"),
    )
    return 1
  }
  if (values.json) {
    process.stdout.write(JSON.stringify(sessionReport, null, 2) + "\n")
    return 0
  }
  process.stdout.write(renderSessionReportText(sessionReport))
  return 0
}

/** `sessions stop` flags → the `/kill` body: `{ reason: "completed" }` for
 *  `--completed`, plus an `outcome` object when any outcome flag is given
 *  (`by` is always `user`: a human typed it). Pure. */
export function buildStopBody(values: {
  completed?: boolean
  outcome?: string
  reason?: string
  "error-kind"?: string
  "next-step"?: string
  question?: string
  note?: string
}): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const verdicts = ["done", "failed", "abandoned", "needs-input"]
  const kinds = ["quota", "upstream", "timeout", "crash", "logic", "none"]
  if (values.outcome !== undefined && !verdicts.includes(values.outcome)) {
    return { ok: false, error: `--outcome must be one of ${verdicts.join(", ")}, got "${values.outcome}"` }
  }
  if (values["error-kind"] !== undefined && !kinds.includes(values["error-kind"])) {
    return { ok: false, error: `--error-kind must be one of ${kinds.join(", ")}, got "${values["error-kind"]}"` }
  }
  if (values.completed && values.outcome !== undefined && values.outcome !== "done") {
    return { ok: false, error: `--completed contradicts --outcome ${values.outcome}` }
  }
  const outcome: Record<string, string> = {}
  if (values.outcome !== undefined) outcome.verdict = values.outcome
  if (values.reason !== undefined) outcome.reason = values.reason
  if (values["error-kind"] !== undefined) outcome.errorKind = values["error-kind"]
  if (values["next-step"] !== undefined) outcome.nextStep = values["next-step"]
  if (values.question !== undefined) outcome.question = values.question
  if (values.note !== undefined) outcome.note = values.note
  const body: Record<string, unknown> = {}
  if (values.completed) body.reason = "completed"
  if (Object.keys(outcome).length > 0) body.outcome = { ...outcome, by: "user" }
  return { ok: true, body }
}

async function runStop(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
      completed: { type: "boolean" },
      outcome: { type: "string" },
      reason: { type: "string" },
      "error-kind": { type: "string" },
      "next-step": { type: "string" },
      question: { type: "string" },
      note: { type: "string" },
    },
  })
  const stopBody = buildStopBody(values)
  if (!stopBody.ok) {
    process.stderr.write(`agentproto sessions stop: ${stopBody.error}\n`)
    return 2
  }
  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto sessions stop: missing session id.\n" +
        "  Try: agentproto sessions stop <id-or-name>  (find ids with `agentproto sessions`)\n" +
        "       agentproto sessions stop <id-or-name> --completed  (tag it done, not cut off)\n"
    )
    return 2
  }
  if (positionals.length > 1) {
    process.stderr.write(
      `agentproto sessions stop: unexpected extra positionals: ${positionals
        .slice(1)
        .join(" ")}\n`
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions stop")
    return 2
  }
  const endpoint = report.found

  try {
    const result = await httpPostJson<{ ok: boolean; sessionId: string }>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}/kill`,
      stopBody.body,
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    } else {
      process.stdout.write(
        result.ok
          ? `agentproto sessions stop: ${
              values.outcome ? `${id} recorded as ${values.outcome}${values.reason ? ` — ${values.reason}` : ""}` : `SIGTERM sent to ${id}`
            }\n`
          : `agentproto sessions stop: ${id} not running\n`
      )
    }
    return result.ok ? 0 : 1
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 401/.test(msg)) {
      process.stderr.write(
        (await explain401(endpoint, "agentproto sessions stop")) + "\n",
      )
      return 1
    }
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(
        `agentproto sessions stop: no session "${id}".\n`
      )
      return 2
    }
    process.stderr.write(`agentproto sessions stop: ${describeDaemonError(msg)}\n`)
    return 1
  }
}

/**
 * `agentproto sessions pin <id-or-name> [--json]` / `sessions unpin` — CLI
 * parity for the `session_set_pinned` MCP verb. Structurally identical to
 * `runStop`: resolve the daemon, POST the mutation, print/return the result.
 * Pure list-visibility toggle — pinned sessions sort to the top of
 * `printTable`'s output with a PIN marker. No effect on keepAlive, the
 * idle-reaper, or notifications.
 */
async function runPin(args: readonly string[], pinned: boolean): Promise<number> {
  const verb = pinned ? "pin" : "unpin"
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
    },
  })
  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      `agentproto sessions ${verb}: missing session id.\n` +
        `  Try: agentproto sessions ${verb} <id-or-name>  (find ids with \`agentproto sessions\`)\n`
    )
    return 2
  }
  if (positionals.length > 1) {
    process.stderr.write(
      `agentproto sessions ${verb}: unexpected extra positionals: ${positionals
        .slice(1)
        .join(" ")}\n`
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, `agentproto sessions ${verb}`)
    return 2
  }
  const endpoint = report.found

  try {
    const result = await httpPostJson<{ ok: boolean; sessionId: string; pinned: boolean }>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}/pin`,
      { pinned },
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    } else {
      process.stdout.write(
        result.ok
          ? `agentproto sessions ${verb}: ${id} ${pinned ? "pinned" : "unpinned"}\n`
          : `agentproto sessions ${verb}: ${id} not found\n`
      )
    }
    return result.ok ? 0 : 1
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 401/.test(msg)) {
      process.stderr.write(
        (await explain401(endpoint, `agentproto sessions ${verb}`)) + "\n",
      )
      return 1
    }
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(
        `agentproto sessions ${verb}: no session "${id}".\n`
      )
      return 2
    }
    process.stderr.write(`agentproto sessions ${verb}: ${describeDaemonError(msg)}\n`)
    return 1
  }
}

/** One per-session row of `POST /sessions/continue-interrupted`
 *  (`ContinueInterruptedOutcome` in the runtime). */
interface ContinueInterruptedRow {
  id: string
  name?: string
  status: "eligible" | "sent" | "skipped" | "failed"
  reason?: string
  error?: string
}

/**
 * `agentproto sessions continue-interrupted [--send] [--id <ref>]...
 * [--prompt <text>] [--json]` — CLI parity for the
 * `session_continue_interrupted` MCP verb. Lists the sessions the LAST daemon
 * restart cut off mid-turn and, with `--send`, sends each a one-shot continue
 * prompt (resuming it in place first if needed). Dry run by default — the
 * same default as the verb. Hits `POST /sessions/continue-interrupted`.
 */
async function runContinueInterrupted(args: readonly string[]): Promise<number> {
  const verb = "agentproto sessions continue-interrupted"
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      send: { type: "boolean" },
      id: { type: "string", multiple: true },
      prompt: { type: "string" },
      json: { type: "boolean" },
    },
  })
  if (positionals.length > 0) {
    process.stderr.write(
      `${verb}: unexpected positional(s): ${positionals.join(" ")}\n` +
        `  Try: ${verb} --id <id-or-name> --send\n`,
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, verb)
    return 2
  }
  const endpoint = report.found

  const body: Record<string, unknown> = { dryRun: values.send !== true }
  if (values.id && values.id.length > 0) body.ids = values.id
  if (values.prompt !== undefined) body.prompt = values.prompt

  try {
    const result = await httpPostJson<{
      dryRun: boolean
      sessions: ContinueInterruptedRow[]
      eligible: number
      sent: number
      skipped: number
      failed: number
    }>(`${endpoint.url}/sessions/continue-interrupted`, body, endpoint.token)
    if (values.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n")
      return result.failed > 0 ? 1 : 0
    }
    if (result.sessions.length === 0) {
      process.stdout.write(`${verb}: no session was interrupted by the last restart.\n`)
      return 0
    }
    for (const row of result.sessions) {
      const who = row.name ? `${row.id} (${row.name})` : row.id
      const detail = row.reason ?? row.error
      process.stdout.write(`  ${row.status.padEnd(8)} ${who}${detail ? ` — ${detail}` : ""}\n`)
    }
    process.stdout.write(
      result.dryRun
        ? `${verb}: ${result.eligible} eligible (dry run — re-run with --send to prompt them).\n`
        : `${verb}: sent ${result.sent}, skipped ${result.skipped}, failed ${result.failed}.\n`,
    )
    return result.failed > 0 ? 1 : 0
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 401/.test(msg)) {
      process.stderr.write((await explain401(endpoint, verb)) + "\n")
      return 1
    }
    process.stderr.write(`${verb}: ${describeDaemonError(msg)}\n`)
    return 1
  }
}

/**
 * `agentproto sessions gc [--older-than-days <n>] [--forget] [--json]` —
 * CLI parity for the `session_gc` MCP verb (which had no CLI surface). Bulk
 * garbage-collects TERMINAL-status sessions (exited/killed/error) so the
 * list stops accumulating dead rows. ARCHIVES by default (reversible —
 * hidden from the default view, still readable + importable); `--forget`
 * instead DROPS each descriptor to reclaim `~/.agentproto/sessions.json`
 * space (the native conversation on disk survives). `--older-than-days`
 * keeps anything more recent. Never touches a live (running/starting)
 * session — the registry guards that. Hits `POST /sessions/gc`.
 */
async function runGc(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      "older-than-days": { type: "string" },
      forget: { type: "boolean" },
      retention: { type: "boolean" },
      "adapter-caches": { type: "boolean" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
  })
  if (positionals.length > 0) {
    process.stderr.write(
      `agentproto sessions gc: unexpected positional(s): ${positionals.join(" ")}\n` +
        "  Try: agentproto sessions gc --older-than-days 7\n" +
        "       agentproto sessions gc --forget\n",
    )
    return 2
  }

  let olderThanDays: number | undefined
  if (values["older-than-days"] !== undefined) {
    const n = Number(values["older-than-days"])
    if (!Number.isFinite(n) || n <= 0) {
      process.stderr.write(
        `agentproto sessions gc: invalid --older-than-days "${values["older-than-days"]}" ` +
          "(expected a positive number of days).\n",
      )
      return 2
    }
    olderThanDays = n
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions gc")
    return 2
  }
  const endpoint = report.found

  const body: Record<string, unknown> = {}
  if (olderThanDays !== undefined) body.olderThanDays = olderThanDays
  if (values.forget) body.forget = true

  if (values["adapter-caches"]) {
    // Adapter-config cache sweep: deletes the cache content of dead
    // lineages' ~/.agentproto/adapter-config/<id> dirs, keeping resume data.
    // Quiet-time threshold from daemon.adapterCacheRetentionDays (1).
    try {
      const result = await httpPostJson<{ count: number; paths: number; scanned: number; dryRun: boolean; errors: number }>(
        `${endpoint.url}/sessions/gc`,
        { adapterCaches: true, ...(values["dry-run"] ? { dryRun: true } : {}) },
        endpoint.token,
      )
      if (values.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n")
      } else {
        process.stdout.write(
          `agentproto sessions gc: ${result.dryRun ? "would prune" : "pruned"} ${result.paths} cache ` +
            `path${result.paths === 1 ? "" : "s"} in ${result.count} adapter-config ` +
            `dir${result.count === 1 ? "" : "s"} (scanned ${result.scanned}` +
            `${result.errors > 0 ? `, ${result.errors} failed` : ""}).\n`,
        )
      }
      return 0
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/HTTP 401/.test(msg)) {
        process.stderr.write((await explain401(endpoint, "agentproto sessions gc")) + "\n")
        return 1
      }
      process.stderr.write(`agentproto sessions gc: ${describeDaemonError(msg)}\n`)
      return 1
    }
  }

  if (values.retention) {
    // On-disk retention pass: deletes old terminal session dirs. Thresholds
    // come from the daemon's config (daemon.reviewSessionRetentionDays /
    // daemon.sessionRetentionDays).
    try {
      const result = await httpPostJson<{ count: number; scanned: number; dryRun: boolean; errors: number }>(
        `${endpoint.url}/sessions/gc`,
        { retention: true, ...(values["dry-run"] ? { dryRun: true } : {}) },
        endpoint.token,
      )
      if (values.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n")
      } else {
        process.stdout.write(
          `agentproto sessions gc: ${result.dryRun ? "would delete" : "deleted"} ${result.count} ` +
            `session dir${result.count === 1 ? "" : "s"} (scanned ${result.scanned}` +
            `${result.errors > 0 ? `, ${result.errors} failed` : ""}).\n`,
        )
      }
      return 0
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/HTTP 401/.test(msg)) {
        process.stderr.write((await explain401(endpoint, "agentproto sessions gc")) + "\n")
        return 1
      }
      process.stderr.write(`agentproto sessions gc: ${describeDaemonError(msg)}\n`)
      return 1
    }
  }

  try {
    const result = await httpPostJson<{ mode: string; ids: string[]; count: number }>(
      `${endpoint.url}/sessions/gc`,
      body,
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    } else {
      const scope = olderThanDays !== undefined ? ` older than ${olderThanDays}d` : ""
      process.stdout.write(
        `agentproto sessions gc: ${result.mode} ${result.count} terminal ` +
          `session${result.count === 1 ? "" : "s"}${scope}.\n`,
      )
    }
    return 0
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 401/.test(msg)) {
      process.stderr.write(
        (await explain401(endpoint, "agentproto sessions gc")) + "\n",
      )
      return 1
    }
    process.stderr.write(`agentproto sessions gc: ${describeDaemonError(msg)}\n`)
    return 1
  }
}

/**
 * `agentproto sessions queue <id-or-name> [--force <n>] [--deliver <n>]
 *                              [--drop <n>] [--json]` — CLI parity for the
 * daemon's queue-surface (`GET /sessions/:id/queue` + the per-item
 * promote/deliver/drop routes, the same ops the `session_queue_*` MCP tools
 * expose). Lists what's sitting in a session's prompt FIFO right now, and
 * optionally acts on one item by 1-indexed position.
 *
 * Positions are 1-INDEXED here (the first queued item is `1`, reading as
 * "next to dispatch") — matching the "position N" message `sessions prompt`
 * already prints at enqueue time, so the two surfaces agree. The daemon's
 * raw `position` field is 0-indexed; this command maps `n` (1-indexed) onto
 * the item at `n - 1` before calling the op, and labels its own output
 * 1-indexed.
 *
 * The three action flags are deliberately DISTINCT (mirroring the daemon's
 * two force ops + drop — never one flag with two meanings):
 *   --force <n>    promote position n to the FRONT (reorder-only; the
 *                  current in-flight turn is untouched, the item just
 *                  becomes next to dispatch when it ends)
 *   --deliver <n>  interrupt whatever's running and dispatch position n NOW
 *                  (the "I need this NOW" op)
 *   --drop <n>     remove position n without ever delivering it
 * After any action the queue is re-listed so the caller sees the result.
 */
async function runQueue(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      force: { type: "string" },
      deliver: { type: "string" },
      drop: { type: "string" },
      json: { type: "boolean" },
    },
  })
  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto sessions queue: missing session id.\n" +
        "  Try: agentproto sessions queue <id-or-name>\n" +
        "       agentproto sessions queue <id-or-name> --force 2\n" +
        "       agentproto sessions queue <id-or-name> --deliver 2\n" +
        "       agentproto sessions queue <id-or-name> --drop 1\n",
    )
    return 2
  }
  if (positionals.length > 1) {
    process.stderr.write(
      `agentproto sessions queue: unexpected extra positionals: ${positionals.slice(1).join(" ")}\n`,
    )
    return 2
  }
  // Exactly one action at a time — force/deliver/drop are mutually exclusive.
  const actions = (["force", "deliver", "drop"] as const).filter(f => values[f] !== undefined)
  if (actions.length > 1) {
    process.stderr.write(
      `agentproto sessions queue: choose one of --force/--deliver/--drop, not multiple.\n`,
    )
    return 2
  }
  const action: "force" | "deliver" | "drop" | undefined = actions[0]

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions queue")
    return 2
  }
  const endpoint = report.found

  // Fetch the current queue to (a) render it and (b) resolve the 1-indexed
  // action position onto a real queued item's id, which the ops address by.
  const listResult = await httpGetJson<{ ok: boolean; queue: QueueViewItem[] }>(
    `${endpoint.url}/sessions/${encodeURIComponent(id)}/queue`,
  )
  if (!listResult || !Array.isArray(listResult.queue)) {
    process.stderr.write(`agentproto sessions queue: no session "${id}".\n`)
    return 2
  }
  const queue = listResult.queue

  if (action) {
    let n: number
    try {
      n = Number.parseInt(values[action]!, 10)
    } catch {
      n = NaN
    }
    if (Number.isNaN(n) || n < 1 || !Number.isInteger(n)) {
      process.stderr.write(
        `agentproto sessions queue: invalid position "${values[action]}" (expected a positive integer).\n`,
      )
      return 2
    }
    const item = queue[n - 1]
    if (!item) {
      process.stderr.write(
        `agentproto sessions queue: position ${n} is out of range (${queue.length} queued) on "${id}".\n`,
      )
      return 2
    }
    let result: Record<string, unknown>
    try {
      if (action === "drop") {
        result = await httpDelete<Record<string, unknown>>(
          `${endpoint.url}/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(item.id)}`,
          endpoint.token,
        )
      } else {
        const verb = action === "force" ? "promote" : "deliver"
        result = await httpPostJson<Record<string, unknown>>(
          `${endpoint.url}/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(item.id)}/${verb}`,
          {},
          endpoint.token,
        )
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/HTTP 404/.test(msg)) {
        process.stderr.write(
          `agentproto sessions queue: position ${n} (item ${item.id}) is no longer queued on "${id}".\n`,
        )
        return 1
      }
      process.stderr.write(`agentproto sessions queue: ${describeDaemonError(msg)}\n`)
      return 1
    }
    if (!values.json) {
      const verbLabel =
        action === "force" ? "promoted to front" : action === "deliver" ? "delivered now" : "dropped"
      process.stdout.write(
        `agentproto sessions queue: position ${n} ${verbLabel} on ${id}.\n`,
      )
    }
    // Re-list so the caller sees the post-action state (drop shifts positions).
    const refreshed = await httpGetJson<{ ok: boolean; queue: QueueViewItem[] }>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}/queue`,
    )
    const newQueue = refreshed?.queue ?? queue
    if (values.json) {
      process.stdout.write(
        JSON.stringify(
          { ok: true, id, action, position: n, result, queue: newQueue },
          null,
          2,
        ) + "\n",
      )
    } else {
      printQueueTable(id, newQueue)
    }
    return 0
  }

  // No action — just list.
  if (values.json) {
    process.stdout.write(JSON.stringify({ ok: true, id, queue }, null, 2) + "\n")
  } else {
    printQueueTable(id, queue)
  }
  return 0
}

const CHECKPOINT_USAGE = `Usage:
  agentproto sessions checkpoint <id-or-name> [--note "<text>"] [--json]

Build and persist a structured context-continuity checkpoint for an agent
session, and print the path of the file it was written to
(~/.agentproto/sessions/<session-id>/checkpoints/<checkpoint-id>.json).
The session itself is not modified and its transcript is preserved.

Options:
  --note "<text>"   operator notes recorded in the checkpoint (decisions,
                    constraints) — they travel with it to the next agent
  --json            print the full daemon response ({checkpointId, path,
                    checkpoint})
`

const HANDOFF_USAGE = `Usage:
  agentproto sessions handoff <id-or-name> --to <harness> [--model <id>]
                              [--profile <ref>] [--note "<text>"] [--dry-run] [--json]

Hand a session's work to another harness without losing state: write a
checkpoint of the source session, then start a NEW session on <harness> whose
first prompt is that checkpoint. The source session is left as-is, linked to
the new one via continuedTo (and the new one carries continuedFrom + handoff).

Options:
  --to <harness>    target harness slug, e.g. codex, opencode, claude-code (required)
  --model <id>      model for the new session (default: carried from the source)
  --profile <ref>   auth profile (billing wallet) for the new session
                    (alias: --access-profile, the flag sessions start uses)
  --note "<text>"   operator notes appended to the checkpoint
  --dry-run         print the checkpoint that would be handed over; nothing is
                    written, nothing is spawned. FIRST validates the same
                    eligibility chain the real handoff enforces — the target
                    harness resolves, and the access profile the new session
                    would use (given via --profile, or inherited from the
                    source) is eligible for the target adapter+route and
                    allows the model — and fails with the same error the real
                    run would give. The content is an approximate extraction
                    from the transcript: the source session is only asked to
                    summarise itself on the real handoff
  --json            print the full daemon response
`

const MIGRATE_USAGE = `Usage:
  agentproto sessions migrate <id-or-name> [--sandbox <provider>] [--model <id>]
                              [--profile <ref>] [--json]

Resume a sandbox session on a NEW box. The daemon takes a final checkpoint of
the old box when it is still alive (else uses the last recorded one), boots a
fresh box from the same workspace remote, restores the work branch plus the
uncommitted snapshot, carries the transcript over via a context checkpoint,
and finally stops the old box. Adapter, model and profile are kept unless
overridden.

Options:
  --sandbox <provider>   provider for the new box (default: same as the old one)
  --model <id>           model for the new session (default: carried over)
  --profile <ref>        auth profile (billing wallet) for the new session
  --json                 print the full daemon response
`

/** Shown when an older daemon's dry-run response carries no `approximateNote`. */
const HANDOFF_DRY_RUN_FALLBACK_NOTE =
  "approximate content: a dry run does not prompt the source session; the real handoff asks it to summarise itself first."

/** Pretty-print a daemon error from a checkpoint/handoff POST. */
function reportHandoffError(verb: string, id: string, err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err)
  if (/HTTP 404/.test(msg) && /no_such_session/.test(msg)) {
    process.stderr.write(`agentproto sessions ${verb}: no session "${id}".\n`)
    return 2
  }
  // The daemon's structured spawn refusals (HTTP 400 access_profile_* on
  // handoff/checkpoint — the dry-run eligibility gate fails with these
  // BEFORE any preview) are reframed with the same actionable hint
  // `sessions start` prints: code first, the daemon's own message (which
  // names the eligible stored profiles), then the flag guidance.
  process.stderr.write(`agentproto sessions ${verb}: ${describeSpawnFailure(msg)}\n`)
  return 1
}

function parseCheckpointArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { note: { type: "string" }, json: { type: "boolean" } },
  })
}

function parseMigrateArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      sandbox: { type: "string" },
      model: { type: "string" },
      profile: { type: "string" },
      json: { type: "boolean" },
    },
  })
}

function parseHandoffArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      to: { type: "string" },
      model: { type: "string" },
      profile: { type: "string" },
      "access-profile": { type: "string" },
      note: { type: "string" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
  })
}

/**
 * `agentproto sessions checkpoint <id-or-name> [--note] [--json]` —
 * `POST /sessions/:id/checkpoint`.
 */
async function runCheckpoint(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseCheckpointArgs>
  try {
    parsed = parseCheckpointArgs(args)
  } catch (err) {
    process.stderr.write(`agentproto sessions checkpoint: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  const { values, positionals } = parsed
  const id = positionals[0]
  if (!id || positionals.length > 1) {
    process.stderr.write(
      "agentproto sessions checkpoint: expected exactly one session id.\n" +
        '  Try: agentproto sessions checkpoint <id-or-name> [--note "<text>"]\n',
    )
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions checkpoint")
    return 2
  }
  const endpoint = report.found
  try {
    const r = await httpPostJson<{ checkpointId: string; path: string }>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}/checkpoint`,
      values.note !== undefined ? { notes: values.note } : {},
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(r, null, 2) + "\n")
    } else {
      process.stdout.write(`agentproto sessions checkpoint: ${r.checkpointId}\n  ${r.path}\n`)
    }
    return 0
  } catch (err) {
    return reportHandoffError("checkpoint", id, err)
  }
}

/**
 * `agentproto sessions handoff <id-or-name> --to <harness> [...]` —
 * `POST /sessions/:id/handoff`.
 */
async function runHandoff(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseHandoffArgs>
  try {
    parsed = parseHandoffArgs(args)
  } catch (err) {
    process.stderr.write(`agentproto sessions handoff: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  const { values, positionals } = parsed
  const id = positionals[0]
  if (!id || positionals.length > 1) {
    process.stderr.write(
      "agentproto sessions handoff: expected exactly one session id.\n" +
        "  Try: agentproto sessions handoff <id-or-name> --to codex [--dry-run]\n",
    )
    return 2
  }
  if (!values.to) {
    process.stderr.write(
      "agentproto sessions handoff: --to <harness> is required.\n" +
        "  Try: agentproto sessions handoff " + id + " --to codex\n",
    )
    return 2
  }
  // `--access-profile` is the long alias of `--profile` — the same flag
  // `sessions start` uses, so one spelling works on every session verb.
  // Same value twice is fine; conflicting values are a usage error.
  if (
    values.profile !== undefined &&
    values["access-profile"] !== undefined &&
    values.profile !== values["access-profile"]
  ) {
    process.stderr.write(
      "agentproto sessions handoff: --profile and --access-profile are the same flag; pass only one value.\n",
    )
    return 2
  }
  const profileRef = values.profile ?? values["access-profile"]
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions handoff")
    return 2
  }
  const endpoint = report.found
  // `--access-profile` is the long alias of `--profile` (validated up front)
  // `sessions start` uses, so one spelling works on every session verb.
  const body = {
    to: values.to,
    ...(values.model ? { model: values.model } : {}),
    ...(profileRef ? { access: { profileRef } } : {}),
    ...(values.note !== undefined ? { notes: values.note } : {}),
    ...(values["dry-run"] ? { dryRun: true } : {}),
  }
  try {
    const r = await httpPostJson<Record<string, unknown>>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}/handoff`,
      body,
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(r, null, 2) + "\n")
      return 0
    }
    if (r.dryRun === true) {
      const ckpt = r.checkpoint as { checkpointId?: string; checkpointPath?: string }
      process.stdout.write(
        `agentproto sessions handoff (dry run): ${id} → ${values.to}\n` +
          `  nothing written, nothing spawned. Would write: ${ckpt.checkpointPath ?? "(unknown)"}\n` +
          `  ${String(r.approximateNote ?? HANDOFF_DRY_RUN_FALLBACK_NOTE)}\n\n` +
          `${String(r.prompt)}\n`,
      )
      return 0
    }
    const handoff = r.handoff as { fromHarness?: string; toHarness?: string } | undefined
    process.stdout.write(
      `agentproto sessions handoff: ${String(r.continuedFrom)} (${handoff?.fromHarness ?? "?"}) → ` +
        `${String(r.continuedTo)} (${handoff?.toHarness ?? values.to})\n` +
        `  checkpoint: ${String(r.path)}\n`,
    )
    return 0
  } catch (err) {
    return reportHandoffError("handoff", id, err)
  }
}

/**
 * `agentproto sessions migrate <id-or-name> [...]` — `POST /sessions/:id/migrate`.
 */
async function runMigrate(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseMigrateArgs>
  try {
    parsed = parseMigrateArgs(args)
  } catch (err) {
    process.stderr.write(`agentproto sessions migrate: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  const { values, positionals } = parsed
  const id = positionals[0]
  if (!id || positionals.length > 1) {
    process.stderr.write(
      "agentproto sessions migrate: expected exactly one session id.\n" +
        "  Try: agentproto sessions migrate <id-or-name> [--sandbox e2b]\n",
    )
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions migrate")
    return 2
  }
  const endpoint = report.found
  const body = {
    ...(values.sandbox ? { sandbox: values.sandbox } : {}),
    ...(values.model ? { model: values.model } : {}),
    ...(values.profile ? { profile: values.profile } : {}),
  }
  try {
    const r = await httpPostJson<Record<string, unknown>>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}/migrate`,
      body,
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(r, null, 2) + "\n")
      return 0
    }
    const restore = r.restore as { source?: string; snapshot?: string } | undefined
    process.stdout.write(
      `agentproto sessions migrate: ${String(r.migratedFrom)} → ${String(r.migratedTo)}\n` +
        `  new box: ${String(r.sandboxProvider ?? "?")} ${String(r.sandboxId ?? "")}\n` +
        `  branch: ${String(r.branch)}  (restored from ${restore?.source ?? "?"} checkpoint, snapshot ${restore?.snapshot ?? "?"})\n` +
        `  old box ${r.oldSessionKilled === true ? "stopped" : "left as-is"}\n`,
    )
    return 0
  } catch (err) {
    return reportHandoffError("migrate", id, err)
  }
}

/** One message in `GET /sessions/:id/inbox` (a `SessionMessage`). */
interface InboxViewItem {
  id: string
  ts: string
  from: { sessionId?: string; label?: string; relation: string }
  kind: string
  urgency: string
  text: string
  delivered?: { via: string }
}

/**
 * `agentproto sessions inbox <id-or-name> [--ack <ids|all>] [--json]` —
 * the typed-message inbox (AIP-46 §Session messages).
 */
async function runInbox(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { ack: { type: "string" }, json: { type: "boolean" } },
  })
  const id = positionals[0]
  if (!id || positionals.length > 1) {
    process.stderr.write(
      "agentproto sessions inbox: expected exactly one session id.\n" +
        "  Try: agentproto sessions inbox <id-or-name> [--ack <msgId,...|all>]\n",
    )
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions inbox")
    return 2
  }
  const endpoint = report.found
  const base = `${endpoint.url}/sessions/${encodeURIComponent(id)}`
  if (values.ack !== undefined) {
    const ids = values.ack === "all" ? "all" : values.ack.split(",").map(x => x.trim()).filter(Boolean)
    try {
      const r = await httpPostJson<{ acked: string[] }>(`${base}/inbox/ack`, { ids }, endpoint.token)
      if (!values.json) process.stdout.write(`agentproto sessions inbox: acked ${r.acked.length} on ${id}.\n`)
    } catch (err) {
      process.stderr.write(`agentproto sessions inbox: ${err instanceof Error ? err.message : String(err)}\n`)
      return 1
    }
  }
  const res = await httpGetJson<{ ok: boolean; inbox: InboxViewItem[] }>(`${base}/inbox`)
  if (!res || !Array.isArray(res.inbox)) {
    process.stderr.write(`agentproto sessions inbox: no session "${id}".\n`)
    return 2
  }
  if (values.json) {
    process.stdout.write(JSON.stringify({ ok: true, id, inbox: res.inbox }, null, 2) + "\n")
    return 0
  }
  if (res.inbox.length === 0) {
    process.stdout.write(`${id}: inbox empty.\n`)
    return 0
  }
  process.stdout.write(`${id}: ${res.inbox.length} message(s)\n`)
  for (const m of res.inbox) {
    const who = m.from.sessionId
      ? `${m.from.relation} ${m.from.label ?? m.from.sessionId}`
      : m.from.relation
    const text = m.text.replace(/\s+/g, " ")
    process.stdout.write(
      `  ${m.id}  ${who}  [${m.kind}/${m.urgency}${m.delivered ? ` · ${m.delivered.via}` : ""}]  ` +
        `${text.length > 80 ? `${text.slice(0, 79)}…` : text}\n`,
    )
  }
  return 0
}

/**
 * `agentproto sessions message <id-or-name> "<text>" [--kind] [--urgency]` —
 * send a typed message as the human operator.
 */
async function runMessage(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { kind: { type: "string" }, urgency: { type: "string" }, json: { type: "boolean" } },
  })
  const [id, text, ...extra] = positionals
  if (!id || !text || extra.length) {
    process.stderr.write(
      "agentproto sessions message: expected <id-or-name> \"<text>\".\n" +
        '  Try: agentproto sessions message <id-or-name> "status?" --kind question\n',
    )
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions message")
    return 2
  }
  const endpoint = report.found
  try {
    const r = await httpPostJson<Record<string, unknown>>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}/messages`,
      {
        text,
        ...(values.kind ? { kind: values.kind } : {}),
        ...(values.urgency ? { urgency: values.urgency } : {}),
      },
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(r, null, 2) + "\n")
    } else {
      const delivered = r.delivered as { via?: string } | null | undefined
      process.stdout.write(
        `agentproto sessions message: ${String(r.messageId)} → ${id} ` +
          `(${delivered?.via ? `delivered via ${delivered.via}` : "queued behind the current turn"}, ` +
          `urgency ${String(r.urgencyApplied)}).\n`,
      )
    }
    return 0
  } catch (err) {
    process.stderr.write(`agentproto sessions message: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}

/** Shape of one item in `GET /sessions/:id/queue` — see `QueuedPromptView`. */
export interface QueueViewItem {
  id: string
  origin: string
  preview: string
  queuedAt: string
  /** 0 = next to dispatch (the daemon's index); display 1-indexed. */
  position: number
}

function printQueueTable(id: string, queue: QueueViewItem[]): void {
  process.stdout.write(`\x1b[2mqueue · ${id}\x1b[0m\n`)
  if (queue.length === 0) {
    process.stdout.write("(nothing queued)\n")
    return
  }
  const widths = {
    position: Math.max(...queue.map(q => String(q.position + 1).length), 3),
    origin: Math.max(...queue.map(q => q.origin.length), 6),
    queuedAt: 12,
  }
  const header =
    pad("#", widths.position) +
    "  " +
    pad("ORIGIN", widths.origin) +
    "  " +
    pad("QUEUED", widths.queuedAt) +
    "  PREVIEW"
  process.stdout.write(`\x1b[2m${header}\x1b[0m\n`)
  for (const q of queue) {
    const ts = q.queuedAt.slice(0, 16).replace("T", " ")
    process.stdout.write(
      pad(String(q.position + 1), widths.position) +
        "  " +
        pad(q.origin, widths.origin) +
        "  " +
        pad(ts, widths.queuedAt) +
        "  " +
        truncate(q.preview, 60) +
        "\n",
    )
  }
}

/**
 * `agentproto sessions wait <id-or-name>...` - scriptable blocking wait.
 *
 * With several session ids it fans out concurrently and returns when all of
 * them match (default) or the first one does (`--any`); a single id keeps
 * the original path byte-identical.
 *
 * Blocks until the session fires a lifecycle event (default: any) or, when
 * `--policy <policyId>` is set, until the named policy resolves
 * (done/blocked/awaiting-ack/cancelled). Then exits with a code the caller
 * can branch on:
 *   0  condition met (session event) / policy `done`
 *   1  reserved for hard/unexpected CLI failures (the top-level catch in
 *      cli.ts) — this command's own code paths never return 1
 *   2  timeout (no resolution within `--timeout`) OR a usage error (bad
 *      arguments) OR policy `blocked`/`cancelled`
 *   3  session/policy not found or daemon unreachable
 *   4  matched turn-end was a silent no-op (`empty: true` — zero assistant
 *      output, zero tool calls) or ended with `reason: "error"` (the
 *      adapter reported a failed turn) — commonly a bad auth/model config.
 *      Distinct from a real timeout/not-found: the daemon DID resolve the
 *      wait, but the turn it resolved on produced nothing a caller should
 *      treat as progress. Mirrors the workflow runner's `waitTurnEnd`
 *      precedent (sessions-registry-agent-host.ts) so a caller can't
 *      mistake a bare "turn-end: success" for one that actually did
 *      something.
 *   5  the session is IDLE right now: at least one turn has completed (or
 *      the session is terminal), no turn is in flight, not awaiting input,
 *      nothing queued to run, for an `--until turn-end` / `awaiting-input`
 *      / `any` wait. A freshly spawned session with `turnsCompleted` still
 *      0 is NOT idle here: its opening turn may start after this pre-flight
 *      read, and that turn is exactly what the caller is waiting for.
 *      Distinct from a timeout: this is a pre-flight read of the session's
 *      current descriptor, decided BEFORE ever blocking, because the
 *      daemon's own already-finished-turn check (`monitorSessionWait`)
 *      requires a `since` cursor a fresh CLI process never has; without
 *      this short-circuit an idle session burns the whole `--timeout` budget
 *      waiting for a turn-end that will never come (nothing new is running)
 *      and then reports a lying "timed out... still running?" message.
 *      Exit 5 tells the caller the truth instead: there's nothing to wait
 *      for.
 *
 * `--since <seq>` passes an EventRing cursor to the daemon. A spawn-then-wait
 * caller that has no cursor of its own can pass `--since 0` so a turn-end
 * that fired between the spawn response and this process starting is replayed
 * instead of being reported as idle. With a cursor present the daemon's own
 * already-finished-turn check is authoritative, so the idle pre-flight is
 * skipped.
 *
 * Timeout used to share exit code 1 with hard CLI failures, so a caller
 * couldn't tell "just needs a bigger --timeout" from "something broke" —
 * it now gets its own code (2) and a message pointing at `--timeout`.
 *
 * Default `--timeout`: an explicit lifecycle wait (`--until <event>`) gets
 * 900000ms/15m, since a real agent turn commonly runs 5-20 minutes; a bare
 * `sessions wait` (no `--until`) keeps the original 60000ms/60s default.
 * An explicit `--timeout` always wins over either default.
 *
 * The daemon-side single-call timeout is capped (~55s, under typical HTTP
 * client timeouts). When the user's `--timeout` exceeds that, the CLI
 * loops, calling the endpoint again with an advancing `since` cursor until
 * the total budget is exhausted or the condition matches.
 */
/**
 * Default `--timeout` (ms) for `sessions wait` when the caller doesn't pass
 * one explicitly. An explicit `--until <event>` is a real lifecycle wait —
 * a single agent turn commonly runs 5-20 minutes — so it defaults to 15
 * minutes; a bare `sessions wait` keeps the original 60s default.
 */
export function resolveWaitDefaultTimeout(hasExplicitUntil: boolean): number {
  return hasExplicitUntil ? 900_000 : 60_000
}

async function runWait(args: readonly string[]): Promise<number> {
  const parsed = (() => {
    try {
      return parseArgs({
        args: [...args],
        allowPositionals: true,
        strict: true,
        options: {
          until: { type: "string" },
          policy: { type: "string" },
          since: { type: "string" },
          timeout: { type: "string" },
          any: { type: "boolean" },
          json: { type: "boolean" },
        },
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`agentproto sessions wait: ${describeDaemonError(msg)}\n`)
      return null
    }
  })()
  if (parsed === null) return 2
  const { values, positionals } = parsed

  const target = positionals[0]
  if (!target && !values.policy) {
    process.stderr.write(
      "agentproto sessions wait: missing session id or policy id.\n" +
        "  Try: agentproto sessions wait <id-or-name>\n" +
        "       agentproto sessions wait <id-or-name> --until turn-end --timeout 30000\n" +
        "       agentproto sessions wait <id1> <id2> [--any]\n" +
        "       agentproto sessions wait --policy <policyId> --timeout 60000\n",
    )
    return 2
  }
  // --policy mode takes no session positionals; a single one is documented
  // as ignored, but more than that is a usage error rather than a silent
  // no-op.
  if (values.policy && positionals.length > 1) {
    process.stderr.write(
      `agentproto sessions wait: unexpected extra positionals: ${positionals
        .slice(1)
        .join(" ")}\n`,
    )
    return 2
  }

  // Validate --until early so a typo fails fast instead of after daemon work.
  const rawUntil = values.until
  const untilEvent =
    rawUntil === "turn-end" ||
    rawUntil === "awaiting-input" ||
    rawUntil === "exited" ||
    rawUntil === "any" ||
    rawUntil === undefined
      ? ((rawUntil ?? "any") as "turn-end" | "awaiting-input" | "exited" | "any")
      : null
  if (untilEvent === null) {
    process.stderr.write(
      `agentproto sessions wait: invalid --until "${rawUntil}". ` +
        `Expected one of: turn-end, awaiting-input, exited, any.\n`,
    )
    return 2
  }

  let since: number | undefined
  if (values.since !== undefined) {
    if (!/^\d+$/.test(values.since)) {
      process.stderr.write(
        `agentproto sessions wait: invalid --since "${values.since}". ` +
          `Expected a non-negative event sequence number (e.g. --since 0).\n`,
      )
      return 2
    }
    since = Number.parseInt(values.since, 10)
  }

  const defaultTimeout = resolveWaitDefaultTimeout(rawUntil !== undefined)
  const totalTimeout = (() => {
    const raw = values.timeout
    if (!raw) return defaultTimeout
    const parsed = parseDuration(raw, "--timeout")
    if (!parsed.ok) {
      process.stderr.write(`agentproto sessions wait: ${parsed.error}\n`)
      return NaN
    }
    return parsed.ms
  })()
  if (Number.isNaN(totalTimeout)) return 2

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions wait")
    return 3
  }
  const endpoint = report.found

  // --policy wins: wait on the policy resolution endpoint instead of the
  // session-event endpoint. The positional (if any) is ignored in that mode.
  if (values.policy) {
    return runWaitPolicy({
      endpoint,
      policyId: values.policy,
      totalTimeout,
      json: values.json === true,
    })
  }

  // Reachable only with `target` set — the guard above already rejected
  // `!target && !values.policy`, and `values.policy` is falsy on this path.
  if (!target) {
    process.stderr.write("agentproto sessions wait: missing session id.\n")
    return 2
  }

  const shared = {
    endpoint,
    untilEvent,
    totalTimeout,
    json: values.json === true,
    ...(since !== undefined ? { since } : {}),
  }
  if (positionals.length === 1) {
    return runWaitSession({ ...shared, idOrName: target })
  }
  return runWaitMany({
    ...shared,
    idOrNames: positionals,
    any: values.any === true,
  })
}

type WaitJsonWriter = (value: Record<string, unknown>) => void
type WaitTextWriter = (text: string) => void

const writeWaitJson: WaitJsonWriter = value => {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n")
}
const writeWaitText: WaitTextWriter = text => {
  process.stdout.write(text)
}

/**
 * Loop GET /sessions/:id/wait with an advancing `since` cursor until the
 * total timeout budget is exhausted or a matching event fires. Mirrors how
 * a client would chain multiple `session_monitor` calls.
 *
 * `deadline` lets a fan-out pass ONE precomputed group deadline down to
 * every sibling, so pre-flight latency is charged against the documented
 * single `--timeout` budget instead of being added on top per session.
 * `jsonWriter`/`textWriter` let a multi-id caller capture per-session
 * output and emit one aggregate document; the defaults write straight to
 * stdout, which is the single-id path.
 */
async function runWaitSession(opts: {
  endpoint: DaemonEndpoint
  idOrName: string
  untilEvent: "turn-end" | "awaiting-input" | "exited" | "any"
  totalTimeout: number
  json: boolean
  since?: number
  signal?: AbortSignal
  deadline?: number
  jsonWriter?: WaitJsonWriter
  textWriter?: WaitTextWriter
}): Promise<number> {
  const { endpoint, idOrName, untilEvent, totalTimeout, json, since, signal } = opts
  const jsonWriter = opts.jsonWriter ?? writeWaitJson
  const textWriter = opts.textWriter ?? writeWaitText

  // Pre-flight: read the session's current descriptor before blocking at
  // all. `monitorSessionWait`'s already-finished-turn check deliberately
  // requires a `since` cursor to fire (see its doc) — a fresh CLI process
  // never has one, so a session that is simply idle (turn already ended,
  // nothing new coming) falls through to the real long-poll, which then has
  // nothing to ever resolve on and burns the entire --timeout budget before
  // reporting a timeout that lies about why. `--until exited` is exempt:
  // the daemon's terminal-status check already fires without `since`, so
  // there's nothing to pre-empt here.
  if (signal?.aborted) return -1
  const getJson = <T,>(url: string): Promise<T> =>
    signal ? httpGetJson<T>(url, { signal }) : httpGetJson<T>(url)
  if (untilEvent !== "exited") {
    let desc: SessionDescriptor
    try {
      desc = await getJson<SessionDescriptor>(
        `${endpoint.url}/sessions/${encodeURIComponent(idOrName)}`,
      )
    } catch (err) {
      if (signal?.aborted) return -1
      const msg = err instanceof Error ? err.message : String(err)
      if (/HTTP 404/.test(msg)) {
        process.stderr.write(`agentproto sessions wait: no session "${idOrName}".\n`)
        return 3
      }
      process.stderr.write(`agentproto sessions wait: ${describeDaemonError(msg)}\n`)
      return 3
    }
    // Nothing this wait could ever resolve on by blocking: no turn in
    // flight, not awaiting input (that would be a real match, not idleness —
    // left to the loop below), nothing queued to run next, not still
    // spinning up.
    //
    // The `turnsCompleted` gate is load-bearing for a prompted spawn of a
    // turn-capable session: the spawn response can land, and this pre-flight
    // read can see the session, before its opening turn has started (busy
    // false, nothing queued, turnsCompleted 0). That snapshot is not "idle
    // with nothing to wait for": the first turn is exactly what the caller is
    // waiting on. Only kinds that can actually run turns get that grace;
    // terminal/external/command/browser sessions that will never emit a
    // turn-end must keep the honest exit 5 short-circuit.
    const terminalStatus =
      desc.status === "exited" || desc.status === "killed" || desc.status === "error"
    const kind = (desc as { kind?: string }).kind
    const turnCapable = kind === undefined ? true : kind === "agent-cli"
    const active =
      desc.busy === true ||
      desc.awaitingInput === true ||
      Boolean(desc.queuedPrompts) ||
      desc.status === "starting"
    // For turn-capable sessions, a snapshot with turnsCompleted==0 and nothing
    // in-flight may be waiting for the first turn (prompted spawn race). For
    // non-turn-capable sessions (terminal/external/...), they never produce
    // turn-end events, so if nothing is active they are idle for --until turn-end.
    const idle =
      !active &&
      (terminalStatus ||
        (turnCapable && (desc.turnsCompleted ?? 0) > 0) ||
        !turnCapable)
    // A caller-supplied cursor moves the "already finished?" decision to the
    // daemon (`monitorSessionWait`), which can distinguish a turn-end after
    // that cursor from stale history — but a terminal/exited session has
    // no turn to replay for `--until turn-end`, so keep that short-circuit
    // cursor-independent (and also avoid skipping terminal short-circuit when
    // --since is passed).
    if (idle && (since === undefined || terminalStatus)) {
      return emitWaitIdle(
        json,
        {
          sessionId: desc.id,
          idOrName,
          status: desc.status,
          busy: desc.busy === true,
          awaitingInput: desc.awaitingInput === true,
          turnsCompleted: desc.turnsCompleted,
          lastTurnReason: desc.lastTurnReason,
          lastTurnErrorMessage: desc.lastTurnErrorMessage,
          lastTurnEmpty: desc.lastTurnEmpty === true,
        },
        jsonWriter,
        textWriter,
      )
    }
  }

  const deadline = opts.deadline ?? Date.now() + totalTimeout
  // Per-call server cap is 55s; pick a slice that leaves headroom.
  const sliceMs = 50_000
  let cursor: number | undefined = since

  // Stated BEFORE blocking, not just on timeout: the incident this whole
  // module exists for was a wrong unit that looked exactly like a stuck
  // session — a caller who reads "waiting up to 3s (3000ms)" catches a
  // 1000x units slip immediately instead of after it's already blocked.
  // Suppressed under --json: a JSON caller gets the same numbers back as
  // fields (see emitWaitTimeout / the matched-result branch below) instead
  // of a stray prose line on stderr.
  if (!json) {
    process.stderr.write(
      `agentproto sessions wait: waiting up to ${formatDuration(totalTimeout)} ` +
        `(${totalTimeout}ms) for ${untilEvent} on ${idOrName}…\n`,
    )
  }

  for (;;) {
    if (signal?.aborted) return -1
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return emitWaitTimeout(json, { idOrName, timeoutMs: totalTimeout }, jsonWriter, textWriter)
    }
    const callTimeout = Math.min(sliceMs, remaining)
    const qs = new URLSearchParams({
      event: untilEvent,
      timeoutMs: String(callTimeout),
    })
    if (cursor !== undefined) qs.set("since", String(cursor))
    const url = `${endpoint.url}/sessions/${encodeURIComponent(idOrName)}/wait?${qs.toString()}`
    let result: Record<string, unknown>
    try {
      result = await getJson<Record<string, unknown>>(url)
    } catch (err) {
      if (signal?.aborted) return -1
      const msg = err instanceof Error ? err.message : String(err)
      if (/HTTP 404/.test(msg)) {
        process.stderr.write(
          `agentproto sessions wait: no session "${idOrName}".\n`,
        )
        return 3
      }
      if (/HTTP 501/.test(msg)) {
        process.stderr.write(
          `agentproto sessions wait: daemon does not expose the wait endpoint (${msg}).\n`,
        )
        return 3
      }
      process.stderr.write(`agentproto sessions wait: ${describeDaemonError(msg)}\n`)
      return 3
    }
    if (signal?.aborted) return -1
    if (result.timedOut === true) {
      // Advance the cursor from the server's response when available so the
      // next call doesn't replay the same window.
      if (typeof result.nextCursor === "number") cursor = result.nextCursor
      continue
    }
    // Matched.
    const sid = typeof result.sessionId === "string" ? result.sessionId : idOrName
    // Fail loud on a silent no-op turn instead of reporting a bare
    // "matched" — same precedent as sessions-registry-agent-host.ts's
    // `waitTurnEnd` (used by the workflow runner against the same bus
    // event). A caller branching only on exit-code-0-vs-nonzero must not
    // read this as success: the wait DID resolve, but the turn it resolved
    // on produced nothing.
    const empty = result.empty === true
    const erroredReason = result.reason === "error"
    if (json) {
      jsonWriter({
        ...result,
        timeoutMs: totalTimeout,
        timeout: formatDuration(totalTimeout),
      })
    } else {
      const ev = typeof result.event === "string" ? result.event : "event"
      const status = typeof result.status === "string" ? result.status : ""
      textWriter(
        `agentproto sessions wait: ${sid} → ${ev}` +
          (status ? ` (${status})` : "") +
          "\n",
      )
    }
    if (empty) {
      process.stderr.write(
        `agentproto sessions wait: session ${sid} produced an empty turn — no assistant ` +
          `output or tool call (commonly an auth failure or an invalid model id).\n`,
      )
      return 4
    }
    if (erroredReason) {
      const errText = typeof result.error === "string" ? result.error : undefined
      process.stderr.write(
        `agentproto sessions wait: session ${sid} ended its turn with reason 'error'` +
          (errText
            ? `: ${errText}\n`
            : ` — the adapter reported a failed turn (commonly an auth failure).\n`),
      )
      return 4
    }
    return 0
  }
}

/**
 * Wait on several sessions at once. Default: resolve when ALL of them
 * reached the target event; `--any`: settle only on a real MATCH (exit 0),
 * aborting the rest only once that match lands. A sibling's non-zero
 * outcome (timeout 2, not-found 3, empty/errored turn 4, idle 5) is
 * remembered, not treated as the win condition: it is surfaced only if
 * every sibling also fails or the shared budget runs out.
 *
 * One group deadline is computed here and passed to every sibling, so the
 * documented single `--timeout` budget is literal across the fan-out.
 *
 * Under `--json`, multi-id waits emit ONE document
 * (`{ results: [...], mode: "all"|"any" }`) with one entry per id instead
 * of concatenated per-session documents. The single-id path still writes
 * its own document byte-for-byte as before.
 */
async function runWaitMany(opts: {
  endpoint: DaemonEndpoint
  idOrNames: string[]
  untilEvent: "turn-end" | "awaiting-input" | "exited" | "any"
  totalTimeout: number
  json: boolean
  since?: number
  any: boolean
}): Promise<number> {
  const { endpoint, idOrNames, untilEvent, totalTimeout, json, since, any } = opts
  const deadline = Date.now() + totalTimeout
  const shared = {
    endpoint,
    untilEvent,
    totalTimeout,
    json,
    deadline,
    ...(since !== undefined ? { since } : {}),
  }
  const mode = any ? "any" : "all"

  if (!any) {
    const entries: Array<Record<string, unknown> | undefined> = new Array(idOrNames.length)
    const codes = await Promise.all(
      idOrNames.map((idOrName, i) =>
        runWaitSession({
          ...shared,
          idOrName,
          ...(json
            ? {
                jsonWriter: (value: Record<string, unknown>) => {
                  entries[i] = { idOrName, ...value }
                },
              }
            : {}),
        }),
      ),
    )
    if (json) {
      writeWaitJson({
        results: idOrNames.map(
          (idOrName, i) => entries[i] ?? { idOrName, exitCode: codes[i] },
        ),
        mode,
      })
    }
    const failure = codes.find(code => code !== 0)
    if (failure === undefined) return 0
    return failure === -1 ? 2 : failure
  }

  const controller = new AbortController()
  const codes: Array<number | undefined> = new Array(idOrNames.length)
  const entries: Array<Record<string, unknown> | undefined> = new Array(idOrNames.length)
  const texts: string[][] = idOrNames.map(() => [])

  return new Promise<number>(resolve => {
    let settled = false
    let remaining = idOrNames.length

    const firstFailure = (): number => {
      const failure = codes.find(code => code !== undefined && code !== 0 && code !== -1)
      return failure ?? 2
    }

    const finish = (code: number) => {
      if (settled) return
      settled = true
      const exitCode = code === -1 ? 2 : code
      if (json) {
        writeWaitJson({
          results: idOrNames.map(
            (idOrName, i) => entries[i] ?? { idOrName, aborted: true },
          ),
          mode,
        })
      } else if (exitCode === 0) {
        // Only the real match is surfaced; a sibling's remembered failure
        // stays silent because it did not decide the group.
        idOrNames.forEach((_, i) => {
          if (codes[i] === 0) process.stdout.write(texts[i]?.join("") ?? "")
        })
      } else {
        // Every sibling failed (or the shared budget ran out): surface
        // their buffered messages together with the failure code.
        idOrNames.forEach((_, i) => process.stdout.write(texts[i]?.join("") ?? ""))
      }
      resolve(exitCode)
    }

    idOrNames.forEach((idOrName, i) => {
      runWaitSession({
        ...shared,
        idOrName,
        signal: controller.signal,
        ...(json
          ? {
              jsonWriter: (value: Record<string, unknown>) => {
                entries[i] = { idOrName, ...value }
              },
            }
          : {}),
        textWriter: text => {
          texts[i]?.push(text)
        },
      }).then(
        code => {
          codes[i] = code
          if (code === 0) {
            // A real match settles the group; only now are siblings aborted.
            controller.abort()
            finish(0)
            return
          }
          if (json && entries[i] === undefined) entries[i] = { idOrName, exitCode: code }
          remaining -= 1
          if (remaining === 0) finish(firstFailure())
        },
        () => {
          codes[i] = 3
          if (json && entries[i] === undefined) entries[i] = { idOrName, exitCode: 3 }
          remaining -= 1
          if (remaining === 0) finish(firstFailure())
        },
      )
    })
  })
}

/**
 * Loop GET /policies/:id/wait until the total timeout budget is exhausted
 * or the policy resolves. Exit codes: 0 done, 2 blocked, 1 timeout, 3 not
 * found / unreachable. Thin wrapper — the loop itself lives in
 * `_policy-wait.ts` so `agentproto policy wait` shares the exact same
 * semantics against the exact same route.
 */
async function runWaitPolicy(opts: {
  endpoint: DaemonEndpoint
  policyId: string
  totalTimeout: number
  json: boolean
}): Promise<number> {
  return waitForPolicy({
    endpoint: opts.endpoint,
    policyId: opts.policyId,
    totalTimeoutMs: opts.totalTimeout,
    json: opts.json,
    verb: "agentproto sessions wait",
  })
}

/**
 * Reports exit code 5 (see `runWait`'s doc) — the session is idle right now
 * (no turn in flight, not awaiting input, nothing queued) so there is
 * nothing for this wait to ever resolve on. Distinct shape from
 * `emitWaitTimeout`: no `timedOut`, and the prose deliberately does NOT
 * suggest a longer `--timeout` — that suggestion is the exact lie this exit
 * code exists to avoid.
 */
function emitWaitIdle(
  json: boolean,
  ctx: {
    sessionId: string
    idOrName: string
    status: string
    busy: boolean
    awaitingInput: boolean
    turnsCompleted?: number
    lastTurnReason?: string
    lastTurnErrorMessage?: string
    lastTurnEmpty?: boolean
  },
  jsonWriter: WaitJsonWriter = writeWaitJson,
  textWriter: WaitTextWriter = writeWaitText,
): number {
  if (json) {
    jsonWriter({
      idle: true,
      sessionId: ctx.sessionId,
      status: ctx.status,
      busy: ctx.busy,
      awaitingInput: ctx.awaitingInput,
      ...(ctx.turnsCompleted !== undefined ? { turnsCompleted: ctx.turnsCompleted } : {}),
      ...(ctx.lastTurnReason !== undefined ? { reason: ctx.lastTurnReason } : {}),
      ...(ctx.lastTurnErrorMessage !== undefined ? { error: ctx.lastTurnErrorMessage } : {}),
      ...(ctx.lastTurnEmpty === true ? { empty: true } : {}),
    })
  } else {
    textWriter(
      `agentproto sessions wait: session "${ctx.idOrName}" is idle right now — no turn is ` +
        `in flight and nothing is queued to run (status: ${ctx.status}). There is nothing to ` +
        `wait for.\n`,
    )
  }
  return 5
}

function emitWaitTimeout(
  json: boolean,
  ctx: { idOrName: string; timeoutMs: number },
  jsonWriter: WaitJsonWriter = writeWaitJson,
  textWriter: WaitTextWriter = writeWaitText,
): number {
  if (json) {
    jsonWriter({
      timedOut: true,
      ...ctx,
      timeout: formatDuration(ctx.timeoutMs),
    })
  } else {
    textWriter(
      `agentproto sessions wait: session "${ctx.idOrName}" timed out after ` +
        `${formatDuration(ctx.timeoutMs)}. Pass a longer --timeout ` +
        `(e.g. --timeout 30s) if the task is still running.\n`,
    )
  }
  return 2
}

/**
 * `agentproto sessions terminal -- <argv...>` — spawn a PTY-backed
 * session via POST /sessions/terminal. The `--` separator is the
 * idiomatic way to pass argv that includes flags the verb's own
 * parser would otherwise eat. Without `--`, the first positional is
 * the binary and the rest are arguments.
 */
async function runTerminal(args: readonly string[]): Promise<number> {
  // Split on `--` so users can pass arbitrary argv (including flags
  // that look like the verb's own). Everything after `--` is argv;
  // anything before is verb flags.
  const sepIdx = args.indexOf("--")
  const verbArgs = sepIdx === -1 ? [...args] : args.slice(0, sepIdx)
  const argvFromSeparator = sepIdx === -1 ? [] : args.slice(sepIdx + 1)

  const { values, positionals } = parseArgs({
    args: verbArgs,
    allowPositionals: true,
    strict: true,
    options: {
      preset: { type: "string" },
      cwd: { type: "string" },
      workspace: { type: "string" },
      name: { type: "string" },
      label: { type: "string" },
      access: { type: "string" },
      cols: { type: "string" },
      rows: { type: "string" },
      attach: { type: "boolean" },
      json: { type: "boolean" },
      "no-color": { type: "boolean" },
    },
  })

  // argv = positionals before `--` (legacy lenient form) OR everything after `--`.
  // Pre-`--` positionals are tolerated for the common case
  //   `agentproto sessions terminal bash --attach`.
  const explicitArgv =
    argvFromSeparator.length > 0 ? argvFromSeparator : [...positionals]

  // Resolve the named preset before daemon discovery so config errors fail
  // fast. CLI values always win over preset values.
  let argv: string[]
  let presetEnv: Record<string, string> | undefined
  let resolvedCwd = values.cwd
  let resolvedWorkspace = values.workspace
  let resolvedName = values.name
  let resolvedLabel = values.label
  let resolvedAccess = values.access

  if (values.preset) {
    const cfg = await loadConfig()
    const cliValues: TerminalPresetCliValues = {
      argv: explicitArgv.length > 0 ? explicitArgv : undefined,
      cwd: values.cwd,
      workspace: values.workspace,
      name: values.name,
      label: values.label,
      accessProfile: values.access,
    }
    const result = resolveTerminalPreset(values.preset, cfg, cliValues)
    if (!result.ok) {
      process.stderr.write(`agentproto sessions terminal: ${result.error}\n`)
      return 2
    }
    const preset = result.preset
    argv = explicitArgv.length > 0 ? explicitArgv : preset.argv ?? []
    if (argv.length === 0) {
      process.stderr.write(
        `agentproto sessions terminal: preset "${values.preset}" does not define argv, ` +
          "and no command was given.\n" +
          `  Try: agentproto sessions terminal --preset ${values.preset} -- claude\n`,
      )
      return 2
    }
    presetEnv = preset.env
    resolvedCwd ??= preset.cwd
    resolvedWorkspace ??= preset.workspace
    resolvedName ??= preset.name
    resolvedLabel ??= preset.label
    resolvedAccess ??= preset.accessProfile
  } else {
    if (explicitArgv.length === 0) {
      process.stderr.write(
        "agentproto sessions terminal: missing argv.\n" +
          "  Try: agentproto sessions terminal -- bash\n" +
          "       agentproto sessions terminal -- claude --resume <id>\n" +
          "       agentproto sessions terminal --preset <name> --attach\n",
      )
      return 2
    }
    argv = explicitArgv
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions terminal")
    return 2
  }
  const endpoint = report.found

  const cols = values.cols ? Number.parseInt(values.cols, 10) : undefined
  const rows = values.rows ? Number.parseInt(values.rows, 10) : undefined
  const body: Record<string, unknown> = {
    argv,
    cols:
      cols && Number.isFinite(cols) && cols > 0
        ? cols
        : process.stdout.columns && process.stdout.columns > 0
          ? process.stdout.columns
          : 80,
    rows:
      rows && Number.isFinite(rows) && rows > 0
        ? rows
        : process.stdout.rows && process.stdout.rows > 0
          ? process.stdout.rows
          : 24,
  }
  if (resolvedCwd) body.cwd = resolve(resolvedCwd)
  if (resolvedWorkspace) body.workspaceSlug = resolvedWorkspace
  if (resolvedName) body.name = resolvedName
  if (resolvedLabel) body.label = resolvedLabel
  if (presetEnv) body.env = presetEnv
  if (resolvedAccess) body.accessProfile = resolvedAccess

  let desc: SessionDescriptor
  try {
    desc = await httpPostJson<SessionDescriptor>(
      `${endpoint.url}/sessions/terminal`,
      body,
      endpoint.token,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 401/.test(msg)) {
      process.stderr.write(
        (await explain401(endpoint, "agentproto sessions terminal")) + "\n",
      )
    } else {
      process.stderr.write(`agentproto sessions terminal: ${describeDaemonError(msg)}\n`)
    }
    return 1
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(desc, null, 2) + "\n")
  } else {
    process.stdout.write(
      `agentproto sessions terminal: spawned ${desc.id}` +
        `${desc.name ? ` (${desc.name})` : ""} — ${desc.command}\n`,
    )
  }

  if (values.attach) {
    return runAttach({
      endpoint,
      idOrName: desc.id,
      colour: !values["no-color"],
    })
  }
  return 0
}

/**
 * `agentproto sessions export <id-or-name> [--json] [-o <file>] [--source auto|native|daemon]`
 *
 * Renders a clean transcript via the daemon's GET /sessions/:id/export route.
 * `--source auto` (default) prefers the adapter's native persistence layer
 * (claude-code JSONL / hermes SQLite) and falls back to agentproto's own
 * events.jsonl capture when there isn't one; `native`/`daemon` force one.
 * Defaults to markdown on stdout; --json switches to the raw JSON
 * representation; -o writes to a file instead of stdout.
 */
async function runExport(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
      output: { type: "string", short: "o" },
      harness: { type: "string" },
      adapter: { type: "string" },
      cwd: { type: "string" },
      source: { type: "string" },
    },
  })
  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto sessions export: missing session id.\n" +
        "  Try: agentproto sessions export <id-or-name>\n" +
        "       agentproto sessions export <id-or-name> --json -o transcript.json\n",
    )
    return 2
  }
  if (positionals.length > 1) {
    process.stderr.write(
      `agentproto sessions export: unexpected extra positionals: ${positionals.slice(1).join(" ")}\n`,
    )
    return 2
  }
  if (values.source && !["auto", "native", "daemon"].includes(values.source)) {
    process.stderr.write(
      `agentproto sessions export: invalid --source "${values.source}" (expected auto|native|daemon).\n`,
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions export")
    return 2
  }
  const endpoint = report.found

  const fmt = values.json ? "json" : "markdown"
  const qs = new URLSearchParams({ format: fmt })
  const harness = harnessFlag(values, "agentproto sessions export")
  if (harness) qs.set("harness", harness)
  if (values.cwd) qs.set("cwd", values.cwd)
  if (values.source) qs.set("source", values.source)

  let result: { content: string; format: string; adapter: string }
  try {
    result = await httpGetJson<{ content: string; format: string; adapter: string }>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}/export?${qs.toString()}`,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(
        `agentproto sessions export: session "${id}" not found or export failed.\n`,
      )
      return 2
    }
    if (/HTTP 422/.test(msg)) {
      process.stderr.write(`agentproto sessions export: ${describeDaemonError(msg)}\n`)
      return 1
    }
    process.stderr.write(`agentproto sessions export: ${describeDaemonError(msg)}\n`)
    return 1
  }

  const outFile = values.output
  if (outFile) {
    const { writeFileSync } = await import("node:fs")
    writeFileSync(outFile, result.content, "utf8")
    process.stderr.write(
      `agentproto sessions export: wrote ${result.content.length} bytes to ${outFile}\n`,
    )
  } else {
    process.stdout.write(result.content)
    if (!result.content.endsWith("\n")) process.stdout.write("\n")
  }
  return 0
}

/**
 * `agentproto sessions story <id-or-name>` — CLI parity for the daemon's
 * `agentproto_session_story` MCP app. That app's panel computes its
 * chapters/steps client-side (a JS port of session-story.ts's heuristics,
 * driven live over a postMessage bridge — see @agentproto/apps's
 * session-story/index.ts).
 * The CLI can't run that HTML/JS, so it reuses the canonical TS source of
 * truth directly: fetch the same transcript `sessions export --json`
 * already exposes over HTTP, then fold it with `buildStory` (the same
 * function the panel's JS is ported from) and render it as text.
 */
async function runStory(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
      harness: { type: "string" },
      adapter: { type: "string" },
      cwd: { type: "string" },
      source: { type: "string" },
      "no-color": { type: "boolean" },
    },
  })
  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto sessions story: missing session id.\n" +
        "  Try: agentproto sessions story <id-or-name>\n" +
        "       agentproto sessions story <id-or-name> --json\n",
    )
    return 2
  }
  if (positionals.length > 1) {
    process.stderr.write(
      `agentproto sessions story: unexpected extra positionals: ${positionals.slice(1).join(" ")}\n`,
    )
    return 2
  }
  if (values.source && !["auto", "native", "daemon"].includes(values.source)) {
    process.stderr.write(
      `agentproto sessions story: invalid --source "${values.source}" (expected auto|native|daemon).\n`,
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions story")
    return 2
  }
  const endpoint = report.found

  const qs = new URLSearchParams({ format: "json" })
  const harness = harnessFlag(values, "agentproto sessions story")
  if (harness) qs.set("harness", harness)
  if (values.cwd) qs.set("cwd", values.cwd)
  if (values.source) qs.set("source", values.source)

  let result: { sessionId: string; adapter: string; format: string; content: string }
  try {
    result = await httpGetJson<{
      sessionId: string
      adapter: string
      format: string
      content: string
    }>(`${endpoint.url}/sessions/${encodeURIComponent(id)}/export?${qs.toString()}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(
        `agentproto sessions story: session "${id}" not found or export failed.\n`,
      )
      return 2
    }
    if (/HTTP 422/.test(msg)) {
      process.stderr.write(`agentproto sessions story: ${describeDaemonError(msg)}\n`)
      return 1
    }
    process.stderr.write(`agentproto sessions story: ${describeDaemonError(msg)}\n`)
    return 1
  }

  let session: ExportedSession
  try {
    session = JSON.parse(result.content) as ExportedSession
  } catch (err) {
    process.stderr.write(
      `agentproto sessions story: failed to parse transcript: ${
        err instanceof Error ? err.message : String(err)
      }\n`,
    )
    return 1
  }

  const story = buildStory(session.messages)

  if (values.json) {
    process.stdout.write(
      JSON.stringify(
        { sessionId: result.sessionId, adapter: result.adapter, ...story },
        null,
        2,
      ) + "\n",
    )
    return 0
  }

  process.stdout.write(
    renderStory(story, result.sessionId, result.adapter, !values["no-color"]),
  )
  return 0
}

const STORY_KIND_LABEL: Record<StoryStepKind, string> = {
  user: "user",
  text: "note",
  edit: "edit",
  bash: "bash",
  read: "read",
}

function storyKindColour(kind: StoryStepKind, c: Record<string, string>): string {
  switch (kind) {
    case "user":
      return c.cyan!
    case "edit":
      return c.green!
    case "bash":
      return c.amber!
    case "read":
      return c.blue!
    default:
      return c.dim!
  }
}

/** Terminal rendering of a Story — the CLI-appropriate counterpart to the
 *  MCP panel's HTML/JS view over the same `buildStory` output. */
export function renderStory(
  story: Story,
  sessionLabel: string,
  adapter: string,
  colour: boolean,
): string {
  const c = colour
    ? {
        reset: "\x1b[0m",
        dim: "\x1b[2m",
        bold: "\x1b[1m",
        green: "\x1b[32m",
        amber: "\x1b[33m",
        cyan: "\x1b[36m",
        blue: "\x1b[34m",
      }
    : {
        reset: "",
        dim: "",
        bold: "",
        green: "",
        amber: "",
        cyan: "",
        blue: "",
      }

  const out: string[] = []
  out.push(`${c.bold}STORY${c.reset} ${c.dim}${sessionLabel} · ${adapter}${c.reset}`)
  out.push("")

  if (story.chapters.length === 0) {
    out.push(`${c.dim}(no steps — empty transcript)${c.reset}`)
    return out.join("\n") + "\n"
  }

  out.push(
    story.chapters
      .map(ch => {
        const marker = ch.status === "cur" ? `${c.cyan}▸${c.reset}` : `${c.green}✓${c.reset}`
        return `${marker} ${ch.title}`
      })
      .join(`  ${c.dim}→${c.reset}  `),
  )
  out.push("")

  let lastChap: string | undefined
  for (const step of story.steps) {
    if (step.chap !== lastChap) {
      const chapter = story.chapters.find(ch => ch.id === step.chap)
      out.push(`${c.dim}── ${chapter?.title ?? step.chap} ──${c.reset}`)
      lastChap = step.chap
    }
    const tone = storyKindColour(step.kind, c)
    const badge = `${tone}[${STORY_KIND_LABEL[step.kind]}]${c.reset}`
    const ts = step.ts ? `${c.dim}${step.ts}${c.reset} ` : ""
    const countSuffix = step.count > 1 ? ` ${c.dim}×${step.count}${c.reset}` : ""
    out.push(`  ${ts}${badge} ${step.sum}${countSuffix}`)
    for (const fact of step.facts) {
      out.push(`      ${c.dim}${fact}${c.reset}`)
    }
  }
  out.push("")
  return out.join("\n") + "\n"
}

async function resolveDaemon(): Promise<DaemonEndpoint | null> {
  const report = await discoverDaemon()
  return report.found
}

/** @deprecated Kept for callers that only need the URL. */
async function resolveDaemonUrl(): Promise<string | null> {
  const ep = await resolveDaemon()
  return ep ? ep.url : null
}

async function readRuntimeJson(workspacePath: string): Promise<DaemonEndpoint | null> {
  const out = await readRuntimeJsonWithStatus(workspacePath)
  return out.endpoint
}

async function fetchSessionsPage<T = SessionDescriptor>(
  baseUrl: string,
  query?: string,
): Promise<{ sessions: T[]; total?: number }> {
  const body = await httpGetJson(`${baseUrl}/sessions${query ? `?${query}` : ""}`)
  if (!body || !Array.isArray((body as { sessions?: unknown }).sessions)) {
    return { sessions: [] }
  }
  const { sessions, total } = body as { sessions: T[]; total?: unknown }
  return typeof total === "number" ? { sessions, total } : { sessions }
}

async function fetchSessions(baseUrl: string, query?: string): Promise<SessionDescriptor[]> {
  return (await fetchSessionsPage(baseUrl, query)).sessions
}

/** Wide enough for a realistic branch-shaped worktree name
 *  (`session-worktree-identity`, 25) without letting one outlier push COMMAND
 *  off the terminal. The column sizes to its widest row, so this is only a
 *  ceiling, not the usual width. */
const WORKTREE_COL_MAX = 32

/** A session's worktree as a table cell: the leaf directory name, which is
 *  what identifies a worktree to a human (`session-worktree-identity`) —
 *  the full path and the generation id are in the DETAIL pane and `--json`.
 *  See `SessionDescriptor.worktreePath`. */
function worktreeCell(s: SessionDescriptor): string {
  return s.worktreePath ? truncate(basename(s.worktreePath), WORKTREE_COL_MAX) : "—"
}

/** QUEUED column cell — "N queued", or blank when nothing is waiting. */
function queuedCell(s: SessionDescriptor): string {
  const n = s.queuedPrompts ?? 0
  return n > 0 ? `${n} queued` : ""
}

/** Ceiling for the LAUNCHED BY cell: long parent ids and labels must not
 *  push COMMAND off the terminal. */
const LAUNCHED_BY_COL_MAX = 40

/** LAUNCHED BY column text: the derived "who launched this" text, with a
 *  parent's label resolved from the SAME list (only when that row is present
 *  and its label is non-empty). Empty when no provenance field is set. */
function launchedByCell(s: SessionDescriptor, rows: readonly SessionDescriptor[]): string {
  return launchedByText(launchedByOf(s), id => {
    const match = rows.find(r => r.id === id)
    return match?.label !== undefined && match.label !== "" ? match.label : undefined
  })
}

/** Pinned sessions first; within the pinned group, the daemon's stored
 *  `pinnedOrder` asc (missing `pinnedOrder` last — legacy rows keep their
 *  incoming relative order); the non-pinned group is untouched. A stable
 *  sort on these keys (`Array.prototype.sort` is guaranteed stable since
 *  ES2019). Exported for direct unit coverage. */
export function sortPinnedFirst(rows: readonly SessionDescriptor[]): SessionDescriptor[] {
  return rows
    .slice()
    .sort((a, b) => {
      const ap = a.pinned === true
      const bp = b.pinned === true
      if (ap !== bp) return ap ? -1 : 1
      if (!ap) return 0
      const ao = a.pinnedOrder ?? Number.POSITIVE_INFINITY
      const bo = b.pinnedOrder ?? Number.POSITIVE_INFINITY
      return ao - bo
    })
}

/** `--fields a,b,c` → ["a","b","c"]; blanks dropped, repeats collapsed. */
function parseFieldList(raw: string | undefined): string[] {
  const names = (raw ?? "")
    .split(",")
    .map(s => s.trim())
    .filter(s => s.length > 0)
  return [...new Set(names)]
}

function projectedCell(value: unknown): string {
  if (value === undefined || value === null) return "-"
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

/** Plain table for rows the daemon projected with `?fields=`: exactly the
 *  requested columns in the requested order. Projected rows are not full
 *  `SessionDescriptor`s, so `printTable` can't render them. */
function printProjectedTable(rows: readonly Record<string, unknown>[], fields: readonly string[]): void {
  if (rows.length === 0) {
    process.stdout.write("No sessions.\n")
    return
  }
  const cells = rows.map(r => fields.map(f => projectedCell(r[f])))
  const widths = fields.map((f, i) => Math.max(f.length, ...cells.map(c => c[i]!.length)))
  const line = (parts: readonly string[]): string =>
    parts
      .map((p, i) => pad(p, widths[i]!))
      .join("  ")
      .trimEnd()
  process.stdout.write(`\x1b[2m${line(fields.map(f => f.toUpperCase()))}\x1b[0m\n`)
  for (const c of cells) process.stdout.write(line(c) + "\n")
}

function printTable(rows: SessionDescriptor[], attentionDelaySec?: number): void {
  if (rows.length === 0) {
    process.stdout.write("No sessions.\n")
    return
  }
  // Pinned sessions surface at the top of the table — see sortPinnedFirst.
  const sorted = sortPinnedFirst(rows)
  // The WORKTREE column earns its width only when something is actually in a
  // worktree — a column of em-dashes is noise for the (common) case of a
  // daemon whose sessions all run in plain checkouts.
  const showWorktree = sorted.some(r => r.worktreePath !== undefined)
  // A session is only "N queued"-worthy once something actually sits in its
  // prompt FIFO — a column of dashes is noise for the common no-queue case.
  const showQueued = sorted.some(r => (r.queuedPrompts ?? 0) > 0)
  // LAUNCHED BY earns its width only when some row actually names a launcher
  // (parent, caller, operator or origin): otherwise the table stays exactly
  // what it was before the column existed.
  const launchedByTexts = sorted.map(r => launchedByCell(r, sorted))
  const showLaunchedBy = launchedByTexts.some(t => t !== "")
  const widths = {
    pin: 3,
    id: Math.max(...sorted.map(r => r.id.length), 4),
    kind: Math.max(...sorted.map(r => r.kind.length), 4),
    workspace: Math.max(...sorted.map(r => r.workspaceSlug.length), 9),
    worktree: Math.max(...sorted.map(r => worktreeCell(r).length), 8),
    queued: showQueued ? Math.max(...sorted.map(r => queuedCell(r).length), 6) : 0,
    status: Math.max(...sorted.map(r => statusLabel(r, attentionDelaySec).length), 8),
    age: 8,
    launchedBy: showLaunchedBy
      ? Math.max(
          "LAUNCHED BY".length,
          ...launchedByTexts.map(t => (t !== "" ? truncate(t, LAUNCHED_BY_COL_MAX) : "-").length),
        )
      : 0,
  }
  const header =
    pad("PIN", widths.pin) +
    "  " +
    pad("ID", widths.id) +
    "  " +
    pad("KIND", widths.kind) +
    "  " +
    pad("WORKSPACE", widths.workspace) +
    "  " +
    (showWorktree ? pad("WORKTREE", widths.worktree) + "  " : "") +
    (showQueued ? pad("QUEUED", widths.queued) + "  " : "") +
    pad("STATUS", widths.status) +
    "  " +
    pad("AGE", widths.age) +
    "  " +
    (showLaunchedBy ? pad("LAUNCHED BY", widths.launchedBy) + "  " : "") +
    "COMMAND"
  process.stdout.write(`\x1b[2m${header}\x1b[0m\n`)
  const now = Date.now()
  for (const [i, r] of sorted.entries()) {
    const age = humaniseDelta(now - new Date(r.startedAt).getTime())
    const tone = statusColour(r, attentionDelaySec)
    const launchedBy = launchedByTexts[i]!
    process.stdout.write(
      pad(r.pinned === true ? "●" : "", widths.pin) +
        "  " +
        pad(r.id, widths.id) +
        "  " +
        pad(terminalKindMark(r) || r.kind, widths.kind) +
        "  " +
        pad(r.workspaceSlug, widths.workspace) +
        "  " +
        (showWorktree ? pad(worktreeCell(r), widths.worktree) + "  " : "") +
        (showQueued ? `\x1b[33m${pad(queuedCell(r), widths.queued)}\x1b[0m  ` : "") +
        `${tone}${pad(statusLabel(r, attentionDelaySec), widths.status)}\x1b[0m` +
        "  " +
        pad(age, widths.age) +
        "  " +
        (showLaunchedBy
          ? pad(launchedBy !== "" ? truncate(launchedBy, LAUNCHED_BY_COL_MAX) : "-", widths.launchedBy) + "  "
          : "") +
        truncate(r.command, 60) +
        "\n"
    )
  }
}

/** True when the descriptor claims `status: "running"` but the underlying
 *  OS process is confirmed gone (`processAlive` computed fresh from the pid
 *  at read time — see `stampProcessAlive` in runtime/sessions.ts). Happens
 *  when a daemon restart reaps the child without the registry catching up;
 *  surfaced distinctly everywhere status is rendered so it never reads as a
 *  healthy session. */
export function isStaleRunning(
  s: { status?: string; processAlive?: boolean },
): boolean {
  return s.status === "running" && s.processAlive === false
}

/** Single-character badge for the session's presence state, driven by the
 *  shared dashboard classifier (`presenceFor` in @agentproto/runtime/session-
 *  presence) — the SAME source the VS Code tree/panel render from, so the two
 *  can no longer drift. Busy/just-finished → ● (running), active children or
 *  background tasks pending → ◐ (tending), something waiting on the human →
 *  ?/! / ✗ (attention), nothing → ○ (quiet). Plus the stale-running ⚠ which
 *  is purely a dead-pid lifecycle flag the classifier doesn't know about.
 *
 *  Empty string for a terminal (non-running) session — the STATUS column shows
 *  the raw `status` word for those instead.
 */
export type PresenceRenderSession = {
  status?: string
  processAlive?: boolean
  busy?: boolean
  awaitingInput?: boolean
  awaitingPermission?: boolean
  childrenBusy?: number
  pendingBgTasks?: number
  lastActivityAt?: string
  lastOutputAt?: string
  lastTurnErroredAt?: string
  exitCode?: number
  /** Worktree-provisioning progress of a `starting` row (daemon-wide
   *  provisioning queue) — see `SessionDescriptor.provisioning`. */
  provisioning?: {
    state: "queued" | "running"
    position?: number
    phase?: string
    startedAt?: string
  }
}

/** Short provisioning suffix for a `starting` row: `queued #2` while waiting
 *  for a heavy-phase slot, else the phase it is executing (`deps`). Empty when
 *  the row carries no provisioning info. */
export function provisioningLabel(p: PresenceRenderSession["provisioning"]): string {
  if (!p) return ""
  if (p.state === "queued") return p.position !== undefined ? `queued #${p.position}` : "queued"
  return p.phase ?? "provisioning"
}

export function statusBadge(
  s: PresenceRenderSession,
  attentionDelaySec?: number,
): string {
  if (isStaleRunning(s)) return "⚠" // ⚠ — running, but the pid is dead
  if (s.status !== "running" && s.status !== "starting") return ""
  const presence = presenceFor(s, { attentionDelaySec })
  switch (presence) {
    case "running":
      return "●" // ● — turning, or just finished (inside the grace window)
    case "tending":
      return "◐" // ◐ — idle but busy through children / background tasks
    case "attention":
      if (s.awaitingPermission) return "!" // ! — held permission awaiting decide
      if (s.awaitingInput) return "?" // ? — blocked on the user
      if (s.lastTurnErroredAt) return "✗" // ✗ — last turn failed in-band
      return "!" // terminal-error fold-in — colour carries the warning
    case "quiet":
      return "○" // ○ — parked, nothing new
    default:
      return ""
  }
}

/** STATUS column/field text — presence badge for a live session, else the
 *  raw lifecycle `status` word for a terminal one. */
export function statusLabel(
  s: PresenceRenderSession,
  attentionDelaySec?: number,
): string {
  if (s.status !== "running" && s.status !== "starting") return s.status ?? ""
  if (s.status === "starting" && s.provisioning) {
    return `starting ${provisioningLabel(s.provisioning)}`
  }
  const badge = statusBadge(s, attentionDelaySec)
  return badge ? `${s.status} ${badge}` : s.status ?? ""
}

export function statusColour(
  s: PresenceRenderSession,
  attentionDelaySec?: number,
): string {
  if (isStaleRunning(s)) return "\x1b[33m" // amber — "running" contradicted by a dead pid
  if (s.status !== "running") {
    switch (s.status) {
      case "starting":
        return "\x1b[33m" // yellow
      case "exited":
        return "\x1b[2m" // dim
      case "killed":
      case "error":
        return "\x1b[31m" // red
      default:
        return ""
    }
  }
  // Live agent-cli session (status stays "running" across turns) — colour by
  // the presence axis, so a parked session reads grey, not healthy-green.
  switch (presenceFor(s, { attentionDelaySec })) {
    case "running":
    case "tending":
      return "\x1b[32m" // green — in motion, leave alone
    case "attention":
      return "\x1b[33m" // amber — needs a look
    case "quiet":
      return "\x1b[2m" // dim — parked, nothing new
    default:
      return ""
  }
}

/** True when a session carries a real PTY — the `kind: "terminal"`,
 *  `pty: true` case that must surface in the list as an attachable
 *  interactive terminal rather than a bare row. `pty` is the stronger
 *  signal (it's what actually selects the WS pty transport), so either
 *  flag marks it. */
export function isTerminalSession(
  s: Pick<SessionDescriptor, "kind" | "pty">,
): boolean {
  return s.kind === "terminal" || s.pty === true
}

/** Row label for the interactive lists: a human-given `name` outranks
 *  everything; a terminal session with no name is labelled by the
 *  command it actually ran (`claude --resume …`) instead of its opaque
 *  id — which is what makes supervisors launched via `claude --resume`
 *  recognisable at a glance. Anything else falls back to the id. */
export function sessionRowLabel(
  s: Pick<SessionDescriptor, "kind" | "pty" | "name" | "command" | "id">,
): string {
  if (s.name) return s.name
  if (isTerminalSession(s) && s.command) return s.command
  return s.id
}

/** Simplest possible rendering of the "Terminal"/"PTY" identification
 *  for the flat tables — a short, sharply visible marker for terminal
 *  sessions, empty for the agent-cli rows that show a KIND column
 *  already. Returns plain ASCII (no colour) so it composes with the
 *  caller's own wrapping. */
export function terminalKindMark(
  s: Pick<SessionDescriptor, "kind" | "pty">,
): string {
  if (isTerminalSession(s)) return s.pty ? "PTY" : "TERM"
  return ""
}

/** Which attach transport a session needs. Enter routes to the same
 *  `runAttach` for every kind; this is the pure decision that makes a
 *  `kind: "terminal", pty: true` session land on the interactive PTY
 *  attach (WS /sessions/:id/pty) instead of the line-based SSE stream.
 *  Exported so the "Enter on terminal attaches the PTY" behaviour is
 *  unit-testable without driving a terminal. */
export function attachMode(
  s: Pick<SessionDescriptor, "pty">,
): "pty" | "sse" {
  return s.pty === true ? "pty" : "sse"
}

/** Normalised action decoded from a single watch-list keypress. Both
 *  watch loops (the 3-pane `--watch` and the flat `--simple`) share it
 *  so the touch→action mapping (Enter = attach, `s` = story, …) is one
 *  tested source of truth instead of two hand-rolled if-chains.
 *
 *  Enter is decoded to `{ kind: "attach" }` unconditionally — the
 *  terminal-vs-agent-cli split happens downstream in `attachMode`/
 *  `runAttach`, which is what makes Enter on a `kind: "terminal"`
 *  session open the PTY directly.
 */
export type WatchKeyAction =
  | { kind: "up" }
  | { kind: "down" }
  | { kind: "attach" }
  | { kind: "story" }
  | { kind: "mirror" }
  | { kind: "restart" }
  | { kind: "kill" }
  | { kind: "forget" }
  | { kind: "refresh" }
  | { kind: "quit" }
  | null

/** Decode a single-char (or single arrow-sequence) keypress into a
 *  `WatchKeyAction`. Returns null for anything unrecognised — callers
 *  silently discard it. Ctrl-C (`\x03`) and `q` both quit. */
export function decodeWatchKey(key: string): WatchKeyAction {
  switch (key) {
    case "\x1b[A":
    case "k":
      return { kind: "up" }
    case "\x1b[B":
    case "j":
      return { kind: "down" }
    case "\r":
    case "\n":
      return { kind: "attach" }
    case "s":
      return { kind: "story" }
    case "m":
      return { kind: "mirror" }
    case "R":
      return { kind: "restart" }
    case "K":
      return { kind: "kill" }
    case "d":
      return { kind: "forget" }
    case "r":
      return { kind: "refresh" }
    case "q":
    case "\x03":
      return { kind: "quit" }
    default:
      return null
  }
}

function pad(s: string, n: number): string {
  if (s.length >= n) return s
  return s + " ".repeat(n - s.length)
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s
  return s.slice(0, n - 1) + "…"
}

/**
 * `agentproto sessions --watch` — interactive TUI picker over the
 * daemon's session list. Auto-refreshes every 2 s; key bindings:
 *
 *   ↑/↓ or j/k   move selection
 *   Enter         attach to selected (PTY-aware via runAttach — opens
 *                 the interactive PTY directly for a terminal session)
 *   s             show the selected session's Story / conversation
 *   K             kill selected (POST /sessions/:id/kill)
 *   d             forget selected (DELETE /sessions/:id; exited only)
 *   r             refresh now
 *   q or Ctrl-C   quit
 *
 * Non-TTY stdin degrades to a one-shot dump (no live keys, no
 * picker), matching the old behaviour for `agentproto sessions`
 * piped into a pager.
 */
/**
 * `--watch --simple` — the original flat-table picker. Kept for
 * piping into a pager / external tool. The new default is the
 * 3-pane dashboard `runWatch`.
 */
async function runWatchSimple(
  endpoint: DaemonEndpoint,
  colour: boolean,
  attentionDelaySec?: number,
): Promise<number> {
  const tty = process.stdin.isTTY === true
  if (!tty) {
    const list = await fetchSessions(endpoint.url)
    printTable(list, attentionDelaySec)
    return 0
  }

  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding("utf8")

  let stop = false
  let action: "attach" | "story" | null = null
  let attachTargetId: string | null = null
  let cursor = 0
  let rows: SessionDescriptor[] = []
  let statusMsg = ""

  const repaint = (): void => {
    process.stdout.write("\x1bc")
    process.stdout.write(
      `\x1b[2magentproto sessions · ${endpoint.url} · ↑/↓ move · Enter attach · s story · K kill · d forget · r refresh · q quit\x1b[0m\n\n`,
    )
    if (statusMsg) {
      process.stdout.write(`\x1b[33m${statusMsg}\x1b[0m\n\n`)
    }
    printPickerTable(rows, cursor, attentionDelaySec)
  }

  const refresh = async (): Promise<void> => {
    try {
      rows = await fetchSessions(endpoint.url)
    } catch (err) {
      statusMsg = `fetch error: ${err instanceof Error ? err.message : String(err)}`
      rows = []
    }
    if (cursor >= rows.length) cursor = Math.max(0, rows.length - 1)
  }

  const onKey = (key: string): void => {
    switch (decodeWatchKey(key)?.kind) {
      case "up":
        if (cursor > 0) cursor--
        repaint()
        return
      case "down":
        if (cursor < rows.length - 1) cursor++
        repaint()
        return
      case "attach": {
        const target = rows[cursor]
        if (target) {
          action = "attach"
          attachTargetId = target.id
          stop = true
        }
        return
      }
      case "story": {
        const target = rows[cursor]
        if (target) {
          action = "story"
          attachTargetId = target.id
          stop = true
        }
        return
      }
      case "kill": {
        const target = rows[cursor]
        if (!target) return
        void httpPostJson<{ ok: boolean }>(
          `${endpoint.url}/sessions/${encodeURIComponent(target.id)}/kill`,
          {},
          endpoint.token,
        )
          .then(r => {
            statusMsg = r.ok
              ? `sent SIGTERM to ${target.id}`
              : `${target.id} not running`
            return refresh()
          })
          .catch(err => {
            statusMsg = `kill error: ${err instanceof Error ? err.message : String(err)}`
          })
          .finally(() => repaint())
        return
      }
      case "forget": {
        const target = rows[cursor]
        if (!target) return
        if (
          target.status !== "exited" &&
          target.status !== "killed" &&
          target.status !== "error"
        ) {
          statusMsg = `d: ${target.id} still ${target.status} — use K first`
          repaint()
          return
        }
        void httpDelete(
          `${endpoint.url}/sessions/${encodeURIComponent(target.id)}`,
          endpoint.token,
        )
          .then(() => {
            statusMsg = `forgot ${target.id}`
            return refresh()
          })
          .catch(err => {
            statusMsg = `forget error: ${err instanceof Error ? err.message : String(err)}`
          })
          .finally(() => repaint())
        return
      }
      case "refresh":
        statusMsg = ""
        void refresh().finally(() => repaint())
        return
      case "quit":
        stop = true
        return
      default:
        void colour // silence unused-var; reserved for future colour toggle
        return
    }
  }

  process.stdin.on("data", onKey)
  const sigintHandler = (): void => {
    stop = true
  }
  process.once("SIGINT", sigintHandler)

  try {
    await refresh()
    repaint()
    while (!stop) {
      await new Promise<void>(res => setTimeout(res, 2_000))
      if (stop) break
      await refresh()
      repaint()
    }
  } finally {
    process.stdin.off("data", onKey)
    process.off("SIGINT", sigintHandler)
    process.stdin.setRawMode(false)
    process.stdin.pause()
    process.stdout.write("\n")
  }

  if (action === "attach" && attachTargetId) {
    return runAttach({
      endpoint,
      idOrName: attachTargetId,
      colour,
    })
  }
  if (action === "story" && attachTargetId) {
    return runStory([attachTargetId])
  }
  return 0
}

/**
 * Same shape as printTable but highlights the cursor row. Lives next
 * to printTable rather than gating it on a flag — the watch picker
 * needs distinct visual treatment that would otherwise add yet more
 * conditionals to the read-only printer.
 */
function printPickerTable(rows: SessionDescriptor[], cursor: number, attentionDelaySec?: number): void {
  if (rows.length === 0) {
    process.stdout.write("No sessions.\n")
    return
  }
  const widths = {
    id: Math.max(...rows.map(r => r.id.length), 4),
    kind: Math.max(...rows.map(r => r.kind.length), 4),
    workspace: Math.max(...rows.map(r => r.workspaceSlug.length), 9),
    status: Math.max(...rows.map(r => statusLabel(r, attentionDelaySec).length), 8),
    age: 8,
  }
  const header =
    "  " +
    pad("ID", widths.id) +
    "  " +
    pad("KIND", widths.kind) +
    "  " +
    pad("WORKSPACE", widths.workspace) +
    "  " +
    pad("STATUS", widths.status) +
    "  " +
    pad("AGE", widths.age) +
    "  COMMAND"
  process.stdout.write(`\x1b[2m${header}\x1b[0m\n`)
  const now = Date.now()
  rows.forEach((r, i) => {
    const age = humaniseDelta(now - new Date(r.startedAt).getTime())
    const tone = statusColour(r, attentionDelaySec)
    const marker = i === cursor ? "\x1b[7m▸" : " "
    const reset = i === cursor ? "\x1b[0m" : ""
    process.stdout.write(
      `${marker} ` +
        pad(r.id, widths.id) +
        "  " +
        pad(terminalKindMark(r) || r.kind, widths.kind) +
        "  " +
        pad(r.workspaceSlug, widths.workspace) +
        "  " +
        `${tone}${pad(statusLabel(r, attentionDelaySec), widths.status)}\x1b[0m` +
        "  " +
        pad(age, widths.age) +
        "  " +
        truncate(r.command, 60) +
        reset +
        "\n",
    )
  })
}

/**
 * `agentproto sessions --watch` — 3-pane dashboard:
 *
 *   ┌─ header (gateway · workspace · pty · origins · mode) ────────────┐
 *   │ SESSIONS                       │ DETAIL                          │
 *   │ ▸ name  pty status age         │ id / name / kind / status / …   │
 *   │   …                            │                                 │
 *   │                                │   Enter to attach · s story      │
 *   ├─ events strip (last 3 from /events SSE) ───────────────────────── │
 *   └─ keys footer ────────────────────────────────────────────────────┘
 *
 * Alt-screen mode so scrollback isn't trashed. Polls /sessions every
 * 2 s; subscribes to /events for the live ticker. Non-TTY stdin →
 * one-shot dump (no live keys), matching --simple.
 */
async function runWatch(
  endpoint: DaemonEndpoint,
  colour: boolean,
  attentionDelaySec?: number,
): Promise<number> {
  const tty = process.stdin.isTTY === true && process.stdout.isTTY === true
  if (!tty) {
    const list = await fetchSessions(endpoint.url)
    printTable(list, attentionDelaySec)
    return 0
  }
  // Non-colour pass-through: callers can still pipe via --no-color
  // (mostly relevant when tee-ing to a file from a real terminal).
  void colour

  // ─── state ─────────────────────────────────────────────────────
  let stop = false
  let action: "attach" | "mirror" | "story" | null = null
  let attachTargetId: string | null = null
  let cursor = 0
  let sessions: SessionDescriptor[] = []
  let recentEvents: { at: string; line: string }[] = []
  let health: {
    workspace?: string
    uptimeMs?: number
  } | null = null
  let statusMsg = ""
  let statusMsgUntil = 0
  // Per-session preview cache (last N lines from /sessions/:id/preview).
  // Populated on selection change + on each refresh tick so the panel
  // updates as new output lands. Capped to selected + last 5 to bound
  // memory on dashboards left open across many sessions.
  const previewCache = new Map<string, string[]>()
  let lastPreviewFetch = 0

  // ─── terminal setup ────────────────────────────────────────────
  const enterAlt = "\x1b[?1049h"
  const exitAlt = "\x1b[?1049l"
  const hideCur = "\x1b[?25l"
  const showCur = "\x1b[?25h"
  process.stdout.write(enterAlt + hideCur)
  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding("utf8")

  const restore = (): void => {
    process.stdout.write(showCur + exitAlt)
    try {
      process.stdin.setRawMode(false)
    } catch {
      /* ignore */
    }
    process.stdin.pause()
  }

  // ─── data fetchers ─────────────────────────────────────────────
  const refresh = async (): Promise<void> => {
    try {
      sessions = await fetchSessions(endpoint.url)
      if (cursor >= sessions.length) cursor = Math.max(0, sessions.length - 1)
    } catch (err) {
      flash(
        `fetch error: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  const refreshHealth = async (): Promise<void> => {
    try {
      const body = (await httpGetJson<{
        workspace?: string
        uptimeMs?: number
      }>(`${endpoint.url}/health`))
      health = body
    } catch {
      health = null
    }
  }

  /**
   * Fetch the last N lines of the selected session's ring buffer so
   * the detail pane shows what it was doing. Background — call site
   * doesn't await; render() reads from the cache. Throttled because
   * the dashboard tick already polls every second; we only re-fetch
   * the preview on selection change or every ~3 ticks.
   */
  const refreshPreview = async (id: string): Promise<void> => {
    try {
      const body = await httpGetJson<{
        lines?: string[]
        bytes?: string | null
      }>(`${endpoint.url}/sessions/${encodeURIComponent(id)}/preview?lines=10`)
      const lines: string[] = []
      if (Array.isArray(body.lines) && body.lines.length > 0) {
        lines.push(...body.lines)
      } else if (typeof body.bytes === "string" && body.bytes.length > 0) {
        // PTY session — split the base64-decoded tail into displayable
        // lines. Strip ANSI escapes; the dashboard's table layout
        // would otherwise show garbled cursor moves / colours.
        try {
          const buf = Buffer.from(body.bytes, "base64").toString("utf8")
          const stripped = buf.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
          const split = stripped.split("\n").filter(l => l.length > 0)
          lines.push(...split.slice(-10))
        } catch {
          // ignore decode errors
        }
      }
      previewCache.set(id, lines)
      // Bound cache: keep only entries for currently-visible sessions
      // plus a handful of recent ones.
      if (previewCache.size > 12) {
        const stale = [...previewCache.keys()].slice(0, previewCache.size - 12)
        for (const k of stale) previewCache.delete(k)
      }
    } catch {
      // best-effort; leave whatever was cached
    }
  }

  // ─── events SSE ────────────────────────────────────────────────
  const eventsUrl = new URL(`${endpoint.url}/events`)
  const lib = eventsUrl.protocol === "https:" ? https : http
  const eventsReq = lib.get(
    eventsUrl,
    { headers: { accept: "text/event-stream" } },
    res => {
      let buf = ""
      res.setEncoding("utf8")
      res.on("data", chunk => {
        buf += chunk
        let idx = buf.indexOf("\n\n")
        while (idx !== -1) {
          const event = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          for (const line of event.split("\n")) {
            if (!line.startsWith("data:")) continue
            try {
              const payload = JSON.parse(line.slice(5).trim()) as {
                type?: string
                at?: string
                [k: string]: unknown
              }
              const summary = summariseEvent(payload)
              if (summary) {
                recentEvents.push({
                  at: shortTime(payload.at ?? new Date().toISOString()),
                  line: summary,
                })
                if (recentEvents.length > 5) recentEvents.shift()
                render()
              }
            } catch {
              /* ignore malformed frames */
            }
          }
          idx = buf.indexOf("\n\n")
        }
      })
      res.on("end", () => void 0)
    },
  )
  eventsReq.on("error", () => void 0)

  // ─── key handling ──────────────────────────────────────────────
  let keyBuf = ""
  const onKey = (raw: Buffer | string): void => {
    keyBuf += typeof raw === "string" ? raw : raw.toString("utf8")
    while (keyBuf.length > 0) {
      // Try to consume a recognised sequence.
      if (keyBuf.startsWith("\x1b[A")) {
        keyBuf = keyBuf.slice(3)
        if (cursor > 0) cursor--
        const t = sessions[cursor]
        if (t && !previewCache.has(t.id)) void refreshPreview(t.id).then(render)
        render()
        continue
      }
      if (keyBuf.startsWith("\x1b[B")) {
        keyBuf = keyBuf.slice(3)
        if (cursor < sessions.length - 1) cursor++
        const t = sessions[cursor]
        if (t && !previewCache.has(t.id)) void refreshPreview(t.id).then(render)
        render()
        continue
      }
      const hit = decodeWatchKey(keyBuf.charAt(0))
      keyBuf = keyBuf.slice(1)
      switch (hit?.kind) {
        case "down": {
          if (cursor < sessions.length - 1) cursor++
          const t = sessions[cursor]
          if (t && !previewCache.has(t.id)) void refreshPreview(t.id).then(render)
          render()
          break
        }
        case "up": {
          if (cursor > 0) cursor--
          const t = sessions[cursor]
          if (t && !previewCache.has(t.id)) void refreshPreview(t.id).then(render)
          render()
          break
        }
        case "quit":
          stop = true
          return
        case "refresh":
          flash("refreshing…")
          void Promise.all([refresh(), refreshHealth()]).finally(render)
          break
        case "attach": {
          const t = sessions[cursor]
          if (t) {
            action = "attach"
            attachTargetId = t.id
            stop = true
            return
          }
          break
        }
        case "story": {
          const t = sessions[cursor]
          if (t) {
            action = "story"
            attachTargetId = t.id
            stop = true
            return
          }
          break
        }
        case "mirror": {
          // Read-only mirror — safer than full attach because Ctrl-C
          // cleanly exits without needing the Ctrl-] q chord some
          // terminal emulators swallow.
          const t = sessions[cursor]
          if (t) {
            action = "mirror"
            attachTargetId = t.id
            stop = true
            return
          }
          break
        }
        case "restart": {
          // Restart: respawn from history without leaving the dashboard.
          // Inline httpPostJson (like K kill) so failures flash inline
          // and a successful restart shows up in the next refresh —
          // never tears down the watch loop or the parent daemon.
          const t = sessions[cursor]
          if (!t) continue
          void restartSessionInline(endpoint, t)
            .then(msg => flash(msg))
            .catch(err =>
              flash(
                `restart error: ${describeRestartFailure(err instanceof Error ? err.message : String(err))}`,
              ),
            )
            .finally(() => void refresh().then(render))
          break
        }
        case "kill": {
          const t = sessions[cursor]
          if (!t) continue
          void httpPostJson<{ ok: boolean }>(
            `${endpoint.url}/sessions/${encodeURIComponent(t.id)}/kill`,
            {},
            endpoint.token,
          )
            .then(out =>
              flash(out.ok ? `SIGTERM sent to ${t.id}` : `${t.id} not running`),
            )
            .catch(err =>
              flash(
                `kill error: ${err instanceof Error ? err.message : String(err)}`,
              ),
            )
            .finally(() => void refresh().then(render))
          break
        }
        case "forget": {
          const t = sessions[cursor]
          if (!t) continue
          if (
            t.status !== "exited" &&
            t.status !== "killed" &&
            t.status !== "error"
          ) {
            flash(`d: ${t.id} still ${t.status} — use K first`)
            render()
            continue
          }
          void httpDelete(
            `${endpoint.url}/sessions/${encodeURIComponent(t.id)}`,
            endpoint.token,
          )
            .then(() => {
              flash(`forgot ${t.id}`)
              return refresh()
            })
            .catch(err =>
              flash(
                `forget error: ${err instanceof Error ? err.message : String(err)}`,
              ),
            )
            .finally(() => render())
          break
        }
        default:
          break
      }
      // Unknown chars silently discarded — TUI stays calm.
    }
  }

  const flash = (msg: string): void => {
    statusMsg = msg
    statusMsgUntil = Date.now() + 3_000
  }

  // ─── render ────────────────────────────────────────────────────
  const c = colour
    ? {
        reset: "\x1b[0m",
        dim: "\x1b[2m",
        bold: "\x1b[1m",
        reverse: "\x1b[7m",
        green: "\x1b[32m",
        amber: "\x1b[33m",
        cyan: "\x1b[36m",
        red: "\x1b[31m",
      }
    : {
        reset: "",
        dim: "",
        bold: "",
        reverse: "",
        green: "",
        amber: "",
        cyan: "",
        red: "",
      }
  const statusTone = (
    s: PresenceRenderSession,
  ): string => {
    if (isStaleRunning(s)) return c.amber
    if (s.status !== "running") {
      return s.status === "starting"
        ? c.amber
        : s.status === "killed" || s.status === "error"
          ? c.red
          : c.dim
    }
    // Live agent-cli session — colour by the same presence axis as the table,
    // so a parked session reads dim, not healthy green.
    switch (presenceFor(s, { attentionDelaySec })) {
      case "running":
      case "tending":
        return c.green
      case "attention":
        return c.amber
      case "quiet":
        return c.dim
      default:
        return c.dim
    }
  }

  const render = (): void => {
    const cols = process.stdout.columns || 100
    const rows = process.stdout.rows || 30
    // Layout: 1 header, 1 separator, body (rows-5), 1 separator, 1 events, 1 footer.
    const bodyRows = Math.max(5, rows - 5)
    const sidebarWidth = Math.min(48, Math.max(34, Math.floor(cols * 0.4)))
    const detailWidth = cols - sidebarWidth - 1
    const sep = c.dim + "│" + c.reset
    const out: string[] = []

    // Row 1: header. Truncate to fit `cols` so it doesn't wrap and
    // push the rest of the screen down by a row (which manifested as
    // the title appearing to be missing in narrow terminals).
    const home = process.env.HOME ?? ""
    const ws =
      health?.workspace && home && health.workspace.startsWith(home)
        ? "~" + health.workspace.slice(home.length)
        : health?.workspace ?? "?"
    const headerLeft = `${c.bold}agentproto monitor${c.reset} ${c.dim}·${c.reset} ${c.cyan}${endpoint.url}${c.reset}`
    const headerRight = `${c.dim}workspace${c.reset} ${ws} ${c.dim}·${c.reset} ${c.dim}uptime${c.reset} ${humaniseDelta(health?.uptimeMs ?? 0)}`
    out.push(fitRow(headerLeft, headerRight, cols))
    out.push(c.dim + "─".repeat(cols) + c.reset)

    // Sidebar + detail (bodyRows lines). padEndVisible counts ANSI
    // escapes as zero-width so the column separator lands at the
    // sidebarWidth-th visible column, not the sidebarWidth-th
    // string-index (which over-pads when colors are on).
    const sidebarLines = renderSidebar(
      sessions,
      cursor,
      sidebarWidth,
      bodyRows,
      c,
      statusTone,
      attentionDelaySec,
    )
    const selected = sessions[cursor]
    const preview = selected ? previewCache.get(selected.id) : undefined
    const detailLines = renderDetail(selected, detailWidth, bodyRows, c, preview)
    for (let i = 0; i < bodyRows; i++) {
      out.push(
        padEndVisible(sidebarLines[i] ?? "", sidebarWidth) +
          sep +
          (detailLines[i] ?? ""),
      )
    }
    out.push(c.dim + "─".repeat(cols) + c.reset)

    // Events strip
    const evLine = recentEvents.length === 0
      ? `${c.dim}events  ·  (no events yet)${c.reset}`
      : `${c.dim}events${c.reset}  ` +
        recentEvents
          .map(e => `${c.dim}${e.at}${c.reset} ${e.line}`)
          .join(`  ${c.dim}·${c.reset}  `)
    out.push(truncateAnsi(evLine, cols))

    // Footer
    const showFlash =
      statusMsg && Date.now() < statusMsgUntil
    const selectedDesc = sessions[cursor]
    const isDead =
      selectedDesc &&
      (selectedDesc.status === "exited" ||
        selectedDesc.status === "killed" ||
        selectedDesc.status === "error")
    const footer = showFlash
      ? `${c.amber}${statusMsg}${c.reset}`
      : isDead
        ? `${c.dim}↑/↓ select · s story · ${c.reset}${c.bold}R restart${c.reset}${c.dim} · m mirror · d forget · r refresh · q quit${c.reset}`
        : `${c.dim}↑/↓ select · Enter attach · s story · R restart · m mirror · K kill · d forget · r refresh · q quit${c.reset}`
    out.push(truncateAnsi(footer, cols))

    // Paint: clear + home + write.
    process.stdout.write("\x1b[H\x1b[2J" + out.join("\n"))
  }

  // ─── signals + cleanup ─────────────────────────────────────────
  const onResize = (): void => render()
  process.stdin.on("data", onKey)
  process.stdout.on("resize", onResize)
  const sigintHandler = (): void => {
    stop = true
  }
  process.once("SIGINT", sigintHandler)

  try {
    await Promise.all([refresh(), refreshHealth()])
    // Initial preview for the first session.
    if (sessions[cursor]) void refreshPreview(sessions[cursor]!.id)
    render()
    let ticks = 0
    while (!stop) {
      await new Promise<void>(res => setTimeout(res, 1_000))
      if (stop) break
      ticks++
      // Sessions every 2 s, health every 10 s — health rarely
      // changes after boot, no point hammering it.
      if (ticks % 2 === 0) await refresh()
      if (ticks % 10 === 0) await refreshHealth()
      // Preview every 3 s for the currently-selected session — keep
      // the panel feeling alive without hammering the daemon.
      if (ticks - lastPreviewFetch >= 3) {
        const t = sessions[cursor]
        if (t) void refreshPreview(t.id)
        lastPreviewFetch = ticks
      }
      render()
    }
  } finally {
    eventsReq.destroy()
    process.stdin.off("data", onKey)
    process.stdout.off("resize", onResize)
    process.off("SIGINT", sigintHandler)
    restore()
  }

  if (action === "attach" && attachTargetId) {
    // Run the attach, then re-enter the watch loop so the dashboard
    // doesn't disappear after a detach. The user gets the natural
    // workflow: peek at a session, drive it, detach, see the list
    // again, pick another one — until they hit q.
    const code = await runAttach({
      endpoint,
      idOrName: attachTargetId,
      colour,
    })
    void code
    return runWatch(endpoint, colour)
  }
  if (action === "mirror" && attachTargetId) {
    const code = await runMirror([attachTargetId])
    void code
    return runWatch(endpoint, colour)
  }
  if (action === "story" && attachTargetId) {
    // Render the story on the normal terminal, then re-enter the
    // watch loop — same "peek, then return to the list" flow as
    // attach/mirror. Leave the alt screen + raw mode first so the
    // transcript isn't painted over the dashboard buffer.
    restore()
    const code = await runStory([attachTargetId])
    void code
    return runWatch(endpoint, colour)
  }
  return 0
}

/**
 * Restart a session without exiting the watch loop. Mirrors what
 * `runRestart` does — looks up the descriptor, picks the right
 * route, sends the body — but returns a short status string for
 * the dashboard's flash banner instead of writing to stderr / exit
 * code. Errors propagate so the caller can format the message.
 *
 * For agent-cli sessions we attempt to resume the conversation via
 * the prior adapter session id. Adapters (claude-code, hermes)
 * persist that id only AFTER the first turn — a session killed
 * before it had any conversation reports "Resource not found" on
 * resume. In that case we automatically retry the same shape WITHOUT
 * resumeSessionId so the user at least gets their command back; the
 * banner makes the fallback explicit so they know history was lost.
 */
async function restartSessionInline(
  endpoint: DaemonEndpoint,
  prev: SessionDescriptor,
): Promise<string> {
  const augmented = await augmentWithFsResume(prev)
  const built = buildRestartBody(augmented)
  return executeRestartWithFallback(endpoint, augmented, built)
}

interface RestartBody {
  url: string
  body: Record<string, unknown>
}

/**
 * Translate the shared `decideRestartStrategy` decision into a
 * `{url, body}` REST call — the CLI-specific half (cols/rows come from
 * the attached terminal). The daemon's `session_restart` MCP tool runs
 * the same decision in-process instead of shaping an HTTP body.
 *
 * `preferNativeTerminal` mirrors `session_restart`'s own opt-in (session-
 * tools.ts): an agent-cli/ACP-origin session defaults to ACP-level resume,
 * never a surprise provider-native terminal (its isolated config dir was
 * never TUI-onboarded — see `decideRestartStrategy`'s doc). Omitted here ⇒
 * false, same default.
 */
function buildRestartBody(
  prev: SessionDescriptor,
  preferNativeTerminal = false,
  autoCompactAtTokens?: number,
): RestartBody {
  const strategy = decideRestartStrategy(prev, { preferNativeTerminal })
  if (strategy.kind === "unsupported") {
    throw new Error(`${prev.id} is a ${strategy.reason}`)
  }
  if (strategy.kind === "agent") {
    // Carry the context-continuity policy across the restart (a restarted
    // session must not silently lose its autocompact threshold), and let
    // `--auto-compact-at-tokens` override just that one field.
    const prevContinuity = prev.contextContinuity as Record<string, unknown> | undefined
    const continuity =
      prevContinuity || autoCompactAtTokens !== undefined
        ? {
            ...(prevContinuity ?? {}),
            ...(autoCompactAtTokens !== undefined ? { autoCompactAtTokens } : {}),
          }
        : undefined
    return {
      url: "__agent__",
      body: {
        adapter: prev.adapterSlug,
        cwd: prev.cwd ?? undefined,
        workspaceSlug: prev.workspaceSlug,
        ...(strategy.resumeSessionId
          ? { resumeSessionId: strategy.resumeSessionId }
          : {}),
        ...(prev.label ? { label: prev.label } : {}),
        ...(continuity ? { contextContinuity: continuity } : {}),
      },
    }
  }
  const argv =
    strategy.kind === "pty-native"
      ? strategy.argv
      : Array.isArray(prev.argv)
        ? prev.argv
        : tokenizeCommand(prev.command)
  return {
    url: "__pty__",
    body: {
      argv,
      cwd: prev.cwd ?? undefined,
      workspaceSlug: prev.workspaceSlug,
      cols: process.stdout.columns ?? 80,
      rows: process.stdout.rows ?? 24,
      // Carry the addressable handle across the restart (`slug ?? name`); a
      // post-slug row never writes `name`, so forwarding only `name` would
      // lose the `--name <handle>` on every restart.
      ...((prev.slug ?? prev.name) ? { slug: prev.slug ?? prev.name } : {}),
      ...(prev.label ? { label: prev.label } : {}),
    },
  }
}

async function executeRestartWithFallback(
  endpoint: DaemonEndpoint,
  prev: SessionDescriptor,
  built: RestartBody,
): Promise<string> {
  const url =
    built.url === "__pty__"
      ? `${endpoint.url}/sessions/terminal`
      : `${endpoint.url}/sessions/agent`
  try {
    const next = await httpPostJson<SessionDescriptor>(
      url,
      built.body,
      endpoint.token,
    )
    const path = describeResumePath(prev)
    return `restarted ${prev.id} → ${next.id}${
      next.name ? ` (${next.name})` : ""
    }${path ? ` (${path})` : ""}`
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Adapter doesn't recognize the resume id — typically means the
    // session never got past the spawn (no turn happened) — or it took its
    // transport down mid-resume. Either way the stored conversation can't be
    // rehydrated; retry without resume so the user at least gets the command
    // back. Same pair of triggers as `restartAgentSession`'s own fallback.
    if (
      built.body.resumeSessionId &&
      (RESUME_ID_REJECTED_RE.test(msg) || RESUME_CONNECTION_LOST_RE.test(msg))
    ) {
      const { resumeSessionId, ...rest } = built.body
      void resumeSessionId
      const next = await httpPostJson<SessionDescriptor>(
        url,
        rest,
        endpoint.token,
      )
      return `restarted ${prev.id} → ${next.id}${
        next.name ? ` (${next.name})` : ""
      } (fresh — resume not available)`
    }
    throw err
  }
}

function renderSidebar(
  rows: SessionDescriptor[],
  cursor: number,
  width: number,
  height: number,
  c: Record<string, string>,
  statusTone: (s: PresenceRenderSession) => string,
  attentionDelaySec?: number,
): string[] {
  const out: string[] = []
  out.push(`${c.bold}SESSIONS${c.reset} ${c.dim}(${rows.length})${c.reset}`)
  out.push("")
  if (rows.length === 0) {
    out.push(`${c.dim}  (none — spawn one)${c.reset}`)
  } else {
    const now = Date.now()
    for (let i = 0; i < rows.length && out.length < height; i++) {
      const r = rows[i]!
      const selected = i === cursor
      const marker = selected ? `${c.cyan}▸${c.reset}` : " "
      const ptyBadge = r.pty
        ? `${c.green}PTY${c.reset}`
        : `${c.dim}   ${c.reset}`
      const label = sessionRowLabel(r)
      const tone = statusTone(r)
      const age = humaniseDelta(now - new Date(r.startedAt).getTime())
      const labelTrunc = truncate(label, 18)
      const line =
        `${marker} ${ptyBadge} ${labelTrunc.padEnd(18)} ${tone}${statusLabel(r, attentionDelaySec).padEnd(7)}${c.reset} ${c.dim}${age.padStart(4)}${c.reset}`
      out.push(selected ? line : line)
    }
  }
  while (out.length < height) out.push("")
  void width
  return out.slice(0, height)
}

export function renderDetail(
  s: SessionDescriptor | undefined,
  width: number,
  height: number,
  c: Record<string, string>,
  preview: string[] | undefined,
): string[] {
  const out: string[] = []
  if (!s) {
    out.push(`${c.bold}DETAIL${c.reset}`)
    out.push("")
    out.push(`${c.dim}  no session selected${c.reset}`)
  } else {
    const now = Date.now()
    out.push(`${c.bold}DETAIL${c.reset}`)
    out.push("")
    const kw = (k: string): string => `${c.dim}${k.padEnd(10)}${c.reset}`
    out.push(`  ${kw("id")} ${s.id}`)
    if (s.name) out.push(`  ${kw("name")} ${c.bold}${s.name}${c.reset}`)
    out.push(`  ${kw("kind")} ${s.kind}${s.pty ? ` ${c.green}(pty)${c.reset}` : ""}`)
    const stale = isStaleRunning(s)
    out.push(
      `  ${kw("status")} ${stale ? c.amber : ""}${s.status}${
        stale ? ` ⚠ dead pid${c.reset}` : ""
      }`,
    )
    const turnsDone = s.turnsCompleted ?? 0
    out.push(
      `  ${kw("activity")} ${
        s.awaitingPermission
          ? `${c.amber}! permission held${c.reset}`
          : s.busy
          ? `${c.green}● busy${c.reset}`
          : s.awaitingInput
            ? `${c.amber}? awaiting input${c.reset}`
            : turnsDone > 0
              ? `${c.dim}○ idle (${turnsDone} turn${turnsDone === 1 ? "" : "s"} done)${c.reset}`
              : `${c.dim}idle${c.reset}`
      }`,
    )
    // Usage line — same cost/token/context data MCP's session_usage and
    // agent_sessions_list already expose over JSON, surfaced here so the
    // interactive dashboard doesn't force a drop to --json for it.
    // Omitted entirely (not zeroed) when the adapter hasn't reported any
    // usage yet — see SessionDescriptor.costUsd's doc comment.
    const usageParts: string[] = []
    if (s.costUsd !== undefined) usageParts.push(`$${s.costUsd.toFixed(4)}`)
    if (s.tokensIn !== undefined || s.tokensOut !== undefined) {
      usageParts.push(`${s.tokensIn ?? 0} in / ${s.tokensOut ?? 0} out tok`)
    }
    if (s.contextUsed !== undefined && s.contextSize !== undefined && s.contextSize > 0) {
      usageParts.push(
        `ctx ${Math.round((s.contextUsed / s.contextSize) * 100)}%`,
      )
    }
    if (usageParts.length > 0) {
      out.push(`  ${kw("usage")} ${c.dim}${usageParts.join(" · ")}${c.reset}`)
    }
    out.push(`  ${kw("workspace")} ${s.workspaceSlug}`)
    if (s.cwd) out.push(`  ${kw("cwd")} ${c.dim}${truncate(s.cwd, width - 14)}${c.reset}`)
    // Which worktree the agent is in — the edge recorded at spawn (see
    // SessionDescriptor.worktreePath), not re-derived from `cwd` here: the
    // worktree may already be gone. The id pins the generation and is absent
    // for a worktree made by a bare `git worktree add`; `cwd` above carries
    // the exact directory when it's a subdir of the root shown here.
    if (s.worktreePath) {
      out.push(
        `  ${kw("worktree")} ${truncate(basename(s.worktreePath), width - 14)}` +
          (s.worktreeId ? ` ${c.dim}${s.worktreeId}${c.reset}` : ""),
      )
    }
    out.push(`  ${kw("command")} ${c.dim}${truncate(s.command, width - 14)}${c.reset}`)
    out.push(`  ${kw("pid")} ${s.pid ?? "—"}`)
    out.push(`  ${kw("started")} ${humaniseDelta(now - new Date(s.startedAt).getTime())} ago`)
    if (s.lastOutputAt)
      out.push(
        `  ${kw("last out")} ${humaniseDelta(now - new Date(s.lastOutputAt).getTime())} ago`,
      )
    if (s.exitCode !== undefined)
      out.push(`  ${kw("exit code")} ${s.exitCode}`)

    // Resume info — captured ids so the user can verify the
    // continuity machinery actually saw what it needed. claudeResumeId
    // is the most-useful one (provider-native resume); ACP id is the
    // fallback. Both displayed when present.
    if (s.adapterSlug) {
      out.push(`  ${kw("adapter")} ${s.adapterSlug}`)
    }
    // Verifiability: the resolved billing-auth mode + a non-secret
    // credential fingerprint (never the raw secret) — see
    // `credentialFingerprint` in @agentproto/runtime's spawn-defaults.ts.
    // Absent for adapters that don't resolve an explicit credential.
    if (s.auth) {
      out.push(`  ${kw("auth")} ${c.dim}${s.auth.fingerprint}${c.reset}`)
    }
    if (s.adapterSessionId) {
      out.push(
        `  ${kw("acp id")} ${c.dim}${truncate(s.adapterSessionId, width - 14)}${c.reset}`,
      )
    }
    if (s.resumeMetadata) {
      for (const [k, v] of Object.entries(s.resumeMetadata)) {
        out.push(
          `  ${kw(shortKey(k))} ${c.green}${truncate(String(v), width - 14)}${c.reset}`,
        )
      }
    }

    out.push("")
    if (s.status === "running" || s.status === "starting") {
      const isTerm = isTerminalSession(s)
      out.push(
        `  ${c.dim}Enter to attach${isTerm ? ` (PTY)` : ""} · s story${c.reset}`,
      )
    } else if (
      s.status === "exited" ||
      s.status === "killed" ||
      s.status === "error"
    ) {
      out.push(`  ${c.dim}R to restart${c.reset}`)
    }

    // Preview: last N lines from the session's ring buffer, fetched
    // by the dashboard in the background. Helps the user see what
    // the session was doing without committing to an attach.
    if (preview && preview.length > 0) {
      out.push("")
      out.push(`  ${c.dim}── recent output ──${c.reset}`)
      for (const line of preview) {
        out.push(`  ${c.dim}${truncate(line, width - 4)}${c.reset}`)
      }
    }
  }
  while (out.length < height) out.push("")
  return out.slice(0, height)
}

/** Compact display label for resumeMetadata keys. */
function shortKey(k: string): string {
  // claudeResumeId → "claude id", hermesResumeId → "hermes id", …
  const m = k.match(/^([a-z]+)ResumeId$/i)
  return m ? `${m[1]!.toLowerCase()} id` : k
}

/**
 * Reduce a RuntimeEvent to a one-liner for the events strip. Returns
 * null for events we don't want to surface (heartbeat-error spam,
 * etc).
 */
function summariseEvent(ev: Record<string, unknown>): string | null {
  const type = typeof ev.type === "string" ? ev.type : "?"
  switch (type) {
    case "boot":
      return `boot · ${(ev.workspace as string | undefined)?.split("/").pop() ?? "?"}`
    case "remote-log":
      return `tunnel: ${truncate(String(ev.line ?? ""), 60)}`
    case "session-spawn":
      return `spawn ${ev.id ?? "?"}`
    case "session-exit":
      return `exit ${ev.id ?? "?"} (${ev.exitCode ?? "?"})`
    case "heartbeat-error":
      return `heartbeat error ${truncate(String(ev.error ?? ""), 40)}`
    default:
      return `${type}`
  }
}

function shortTime(iso: string): string {
  try {
    const d = new Date(iso)
    return `${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}:${d.getSeconds().toString().padStart(2, "0")}`
  } catch {
    return "??:??:??"
  }
}

/**
 * Build a left/right justified row that NEVER overflows `cols`. When
 * left + right would exceed the width, the right side is dropped
 * first (it's metadata — keep the title). When even the left side
 * is too wide, truncate with `…`. Without this, the row wraps and
 * pushes the rest of the screen down by a line.
 */
function fitRow(left: string, right: string, cols: number): string {
  const leftLen = stripAnsi(left).length
  const rightLen = stripAnsi(right).length
  if (leftLen + 1 + rightLen <= cols) {
    return left + " ".repeat(cols - leftLen - rightLen) + right
  }
  if (leftLen <= cols) {
    return left + " ".repeat(Math.max(0, cols - leftLen))
  }
  return truncateAnsi(left, cols)
}

/**
 * Right-pad a possibly-ANSI-containing string to a target VISIBLE
 * width. Plain `String.prototype.padEnd` counts ANSI escape bytes
 * as visible characters, which pushes the next column right of its
 * intended position by however many bytes of color codes are in the
 * string. This helper counts visible chars only.
 */
function padEndVisible(s: string, width: number): string {
  const visible = stripAnsi(s).length
  if (visible >= width) return s
  return s + " ".repeat(width - visible)
}

function truncateAnsi(s: string, max: number): string {
  // ANSI escapes are zero-width so truncation should account for them.
  // Simple approach: strip, count visible, slice raw to roughly the
  // same prefix. Good enough for header / footer fixed strings.
  const visible = stripAnsi(s).length
  if (visible <= max) return s
  // Pessimistic: just cut to `max` chars; rare case anyway.
  return s.slice(0, max - 1) + "…"
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "")
}

interface AttachOpts {
  endpoint: DaemonEndpoint
  /** id or name. We fetch the descriptor first and switch transport
   *  (SSE vs PTY WS) based on `desc.pty`. */
  idOrName: string
  colour: boolean
}

/**
 * `agentproto sessions mirror <id-or-name>` — read-only tail of a
 * PTY session. Unlike `--attach`, this NEVER takes stdin: Ctrl-C
 * exits the mirror process cleanly without affecting the underlying
 * session. Great for peeking at what an agent or a long-running TUI
 * is doing without committing to a full duplex attach (and the
 * Ctrl-] q detach chord some terminals swallow).
 *
 * For non-PTY sessions, falls back to the existing line-based SSE
 * stream (also already read-only).
 */
/**
 * `agentproto sessions restart <id-or-name>` — respawn a session
 * from history. Looks up the descriptor (alive or historical),
 * clones its kind/argv/cwd/workspace/name/label, and starts a fresh
 * instance via the matching route (/sessions/terminal for PTY,
 * /sessions/agent for ACP agents).
 *
 * The new session gets a new id but reuses the original `name`
 * (which the daemon freed when the old session became
 * killed/exited). Output buffers are NOT carried over — we only
 * persist descriptor metadata, not byte streams.
 */

/**
 * `--auto-compact-at-tokens <n>` sets the ABSOLUTE context threshold
 * (tokens) at which an idle session is compacted automatically. Non-numeric input is
 * refused here rather than silently becoming the default.
 */
function parseAutoCompactTokens(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`--auto-compact-at-tokens must be a number >= 0, got "${raw}"`)
  }
  return Math.round(n)
}

async function runRestart(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      attach: { type: "boolean" },
      json: { type: "boolean" },
      "no-color": { type: "boolean" },
      "prefer-native-terminal": { type: "boolean" },
      model: { type: "string" },
      "access-profile": { type: "string" },
      "auto-compact-at-tokens": { type: "string" },
    },
  })
  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto sessions restart: missing session id or name.\n" +
        "  Try: agentproto sessions restart claude-tui\n",
    )
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions restart")
    return 2
  }
  const endpoint = report.found

  // Fetch the (possibly historical) descriptor.
  let prev: SessionDescriptor
  try {
    prev = await httpGetJson<SessionDescriptor>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}`,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(
        `agentproto sessions restart: no session "${id}" found in registry or history.\n`,
      )
      return 2
    }
    process.stderr.write(`agentproto sessions restart: ${describeDaemonError(msg)}\n`)
    return 1
  }

  let autoCompactAtTokens: number | undefined
  try {
    autoCompactAtTokens = parseAutoCompactTokens(values["auto-compact-at-tokens"])
  } catch (err) {
    process.stderr.write(
      `agentproto sessions restart: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 2
  }
  const daemonRestart = prev.kind === "agent-cli" && values["prefer-native-terminal"] !== true
  if (!daemonRestart && (values.model || values["access-profile"])) {
    process.stderr.write("agentproto sessions restart: model and access-profile overrides require an agent-cli restart.\n")
    return 2
  }
  // The old /sessions/agent respawn dropped the model, wallet, model policy,
  // parent and other immutable spawn fields. The daemon's restart endpoint
  // carries and validates them as one operation. Keep the native-terminal path
  // only for explicit opt-in and original PTY sessions.
  let built: RestartBody
  try {
    built = daemonRestart
      ? {
          url: `${endpoint.url}/sessions/${encodeURIComponent(prev.id)}/restart`,
          body: {
            ...(values.model ? { model: values.model } : {}),
            ...(values["access-profile"] ? { access: { profileRef: values["access-profile"] } } : {}),
            ...(prev.contextContinuity || autoCompactAtTokens !== undefined
              ? { contextContinuity: {
                  ...prev.contextContinuity,
                  ...(autoCompactAtTokens !== undefined ? { autoCompactAtTokens } : {}),
                } }
              : {}),
          },
        }
      : buildRestartBody(
          await augmentWithFsResume(prev),
          values["prefer-native-terminal"] === true,
          autoCompactAtTokens,
        )
  } catch (err) {
    process.stderr.write(
      `agentproto sessions restart: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 2
  }
  const body = built.body
  const url = built.url.startsWith("http")
    ? built.url
    : built.url === "__pty__"
      ? `${endpoint.url}/sessions/terminal`
      : `${endpoint.url}/sessions/agent`

  let next: SessionDescriptor
  let resumeFallback = false
  try {
    next = await httpPostJson<SessionDescriptor>(url, body, endpoint.token)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 401/.test(msg)) {
      process.stderr.write(
        (await explain401(endpoint, "agentproto sessions restart")) + "\n",
      )
      return 1
    }
    // Adapter doesn't know the resume id, or died mid-resume — retry
    // without it (see `RESUME_CONNECTION_LOST_RE`'s doc).
    if (
      body.resumeSessionId &&
      (RESUME_ID_REJECTED_RE.test(msg) || RESUME_CONNECTION_LOST_RE.test(msg))
    ) {
      try {
        const { resumeSessionId: _, ...rest } = body
        void _
        next = await httpPostJson<SessionDescriptor>(
          url,
          rest,
          endpoint.token,
        )
        resumeFallback = true
      } catch (err2) {
        process.stderr.write(
          `agentproto sessions restart: ${describeRestartFailure(err2 instanceof Error ? err2.message : String(err2))}\n`,
        )
        return 1
      }
    } else {
      process.stderr.write(`agentproto sessions restart: ${describeRestartFailure(msg)}\n`)
      return 1
    }
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(next, null, 2) + "\n")
  } else {
    const lineage = resumeFallback
      ? "fresh — resume not available"
      : next.resumeVia || describeResumePath(prev, {
          preferNativeTerminal: values["prefer-native-terminal"] === true,
        }) || "fresh shape"
    process.stdout.write(
      `agentproto sessions restart: spawned ${next.id}` +
        `${next.name ? ` (${next.name})` : ""} — ${next.command}\n` +
        `  (${lineage} from ${prev.id})\n`,
    )
  }

  if (values.attach) {
    return runAttach({
      endpoint,
      idOrName: next.id,
      colour: !values["no-color"],
    })
  }
  return 0
}

/**
 * A session a profile switch would move: it bills against the `from`
 * profile and can carry a billing axis at all (an agent-cli session).
 */
export interface ProfileSwitchTarget {
  id: string
  /** Human label for the row (name/label, never key material). */
  label: string
  /** Why the session was NOT selected: present on the skipped rows. */
  reason?: string
}

/**
 * Which sessions a `--from` → `--to` profile switch moves.
 *
 * Only the sessions that actually bill against the `from` profile move
 * (a session's `accessProfile.profileRef` is the wallet it is attached
 * to). A session with no billing axis (a PTY/command session) can never
 * carry a profile, so it is reported as skipped rather than restarted (the
 * daemon would refuse it anyway).
 *
 * Only ALIVE sessions (running / starting) move by default: restarting a dead
 * session revives it, which a wallet switch must never do behind the
 * operator's back (a 2026-11-12 dry-run would have relaunched ~70 dead
 * sessions). `includeDead: true` (`--include-dead`) restores the old
 * every-status behaviour.
 */
export function planProfileSwitch(
  sessions: readonly SessionDescriptor[],
  from: string,
  opts: { includeDead?: boolean } = {},
): { targets: ProfileSwitchTarget[]; skipped: ProfileSwitchTarget[] } {
  const targets: ProfileSwitchTarget[] = []
  const skipped: ProfileSwitchTarget[] = []
  for (const session of sessions) {
    const profileRef = session.accessProfile?.profileRef
    if (!profileRef || profileRef !== from) continue
    const alive = session.status === "running" || session.status === "starting"
    if (!alive && opts.includeDead !== true) continue
    const label = session.name || session.label || session.id
    if (session.kind !== "agent-cli") {
      skipped.push({ id: session.id, label, reason: "not an agent session (no billing axis)" })
      continue
    }
    targets.push({ id: session.id, label })
  }
  return { targets, skipped }
}

/**
 * `agentproto sessions switch-profile --from <profileRef> --to <profileRef>`
 * Move EVERY session that bills against one named auth profile onto
 * another, in one command (the fleet-wide twin of the VS Code extension's
 * per-session profile picker).
 *
 * Each session is moved through the daemon's restart-with-override route
 * (`POST /sessions/:id/restart` with `access.profileRef`): the
 * conversation is resumed under a NEW session id, the session's posture is
 * carried forward untouched, and the daemon re-arms the cron jobs that
 * targeted the old id.
 */
async function runSwitchProfile(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      from: { type: "string" },
      to: { type: "string" },
      json: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "include-dead": { type: "boolean" },
      "no-color": { type: "boolean" },
    },
  })
  const from = values.from?.trim()
  const to = values.to?.trim()
  if (!from || !to) {
    process.stderr.write(
      "agentproto sessions switch-profile: both --from and --to are required.\n" +
        "  Try: agentproto sessions switch-profile --from claude-personal --to claude-team\n",
    )
    return 2
  }
  if (from === to) {
    process.stderr.write(
      `agentproto sessions switch-profile: --from and --to are the same profile ("${from}").\n`,
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions switch-profile")
    return 2
  }
  const endpoint = report.found

  let sessions: SessionDescriptor[]
  try {
    sessions = await fetchSessions(endpoint.url)
  } catch (err) {
    process.stderr.write(
      `agentproto sessions switch-profile: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  const includeDead = values["include-dead"] === true
  const { targets, skipped } = planProfileSwitch(sessions, from, { includeDead })

  if (targets.length === 0) {
    if (values.json) {
      process.stdout.write(JSON.stringify({ from, to, moved: [], skipped }, null, 2) + "\n")
    } else {
      process.stdout.write(
        `agentproto sessions switch-profile: no ${includeDead ? "" : "alive "}session bills against "${from}": nothing to move.` +
          (includeDead ? "\n" : " (dead sessions are left alone; --include-dead moves them too)\n"),
      )
      for (const row of skipped) {
        process.stdout.write(`  skipped ${row.id} (${row.label}): ${row.reason}\n`)
      }
    }
    return 0
  }

  if (values["dry-run"]) {
    if (values.json) {
      process.stdout.write(
        JSON.stringify({ from, to, dryRun: true, wouldMove: targets, skipped }, null, 2) + "\n",
      )
    } else {
      process.stdout.write(
        `agentproto sessions switch-profile: ${targets.length} session(s) on "${from}" would move to "${to}":\n`,
      )
      for (const row of targets) {
        process.stdout.write(`  ${row.id} (${row.label})\n`)
      }
      for (const row of skipped) {
        process.stdout.write(`  skipped ${row.id} (${row.label}): ${row.reason}\n`)
      }
    }
    return 0
  }

  // `from` / `to` are the OLD and SUCCESSOR session ids (a restart mints a
  // fresh id), so a consumer can map old → new directly.
  const moved: Array<{ from: string; to: string; rearmedCrons?: string[] }> = []
  const failed: Array<{ id: string; error: string }> = []
  for (const target of targets) {
    try {
      const next = await httpPostJson<{
        id: string
        rearmedCrons?: string[]
      }>(
        `${endpoint.url}/sessions/${encodeURIComponent(target.id)}/restart`,
        { access: { profileRef: to } },
        endpoint.token,
      )
      moved.push({
        from: target.id,
        to: next?.id ?? target.id,
        ...(next?.rearmedCrons && next.rearmedCrons.length > 0
          ? { rearmedCrons: next.rearmedCrons }
          : {}),
      })
    } catch (err) {
      failed.push({
        id: target.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (values.json) {
    process.stdout.write(JSON.stringify({ from, to, moved, failed, skipped }, null, 2) + "\n")
  } else {
    for (const row of moved) {
      process.stdout.write(
        `agentproto sessions switch-profile: ${row.from} → ${row.to} (now on "${to}")\n`,
      )
      for (const jobId of row.rearmedCrons ?? []) {
        process.stdout.write(`  re-armed cron job ${jobId}\n`)
      }
    }
    for (const row of skipped) {
      process.stdout.write(`  skipped ${row.id} (${row.label}): ${row.reason}\n`)
    }
    for (const row of failed) {
      process.stderr.write(`agentproto sessions switch-profile: ${row.id} failed: ${row.error}\n`)
    }
    process.stdout.write(
      `agentproto sessions switch-profile: ${moved.length} session(s) moved from "${from}" to "${to}"` +
        (failed.length > 0 ? `, ${failed.length} failed\n` : "\n"),
    )
  }
  return failed.length > 0 ? 1 : 0
}

async function runMirror(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { "no-color": { type: "boolean" } },
  })
  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto sessions mirror: missing session id or name.\n" +
        "  Try: agentproto sessions mirror claude-tui\n",
    )
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions mirror")
    return 2
  }
  const endpoint = report.found
  let desc: SessionDescriptor
  try {
    desc = await httpGetJson<SessionDescriptor>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}`,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(
        `agentproto sessions mirror: no session "${id}".\n`,
      )
      return 2
    }
    process.stderr.write(`agentproto sessions mirror: ${describeDaemonError(msg)}\n`)
    return 1
  }
  // Pre-attach status check — the underlying PTY process is gone for
  // exited/killed/error sessions; the WS upgrade would only return a
  // confusing close 1011 mid-stream. Tell the user what happened and
  // point at restart.
  if (
    desc.pty === true &&
    (desc.status === "exited" ||
      desc.status === "killed" ||
      desc.status === "error")
  ) {
    printDeadSessionHint("agentproto sessions mirror", desc)
    return 2
  }
  if (desc.pty === true) {
    return runPtyMirror(endpoint, desc)
  }
  // SSE stream is already read-only — same shape as --attach for
  // non-PTY sessions. Reuse it directly so `mirror` is symmetric.
  return runSseAttach(endpoint, desc, !values["no-color"])
}

/**
 * Read-only WS attach to a PTY session. Bytes flow ONLY from daemon
 * → stdout. stdin stays in the user's normal shell state — Ctrl-C
 * triggers SIGINT to this Node process, which exits cleanly without
 * touching the underlying PTY (the daemon-side handle.detach() runs
 * on WS close, leaving the session alive for other attachers).
 */
async function runPtyMirror(
  endpoint: DaemonEndpoint,
  desc: SessionDescriptor,
): Promise<number> {
  return new Promise(done => {
    const initialCols = process.stdout.columns ?? 80
    const initialRows = process.stdout.rows ?? 24
    // Read-only: stdin is never forwarded, so this client cannot answer
    // the child's terminal queries (`answers=0`, see attachPty).
    const wsUrl = `${endpoint.url.replace(/^http/, "ws")}/sessions/${desc.id}/pty?cols=${initialCols}&rows=${initialRows}&answers=0`
    const ws = new WebSocket(wsUrl, {
      headers: endpoint.token
        ? { authorization: `Bearer ${endpoint.token}` }
        : {},
    })

    process.stderr.write(
      `\x1b[2m─ mirroring ${desc.id}${desc.name ? ` (${desc.name})` : ""} · read-only · Ctrl-C to exit ·\x1b[0m\n`,
    )

    let closed = false
    const close = (code: number): void => {
      if (closed) return
      closed = true
      try {
        ws.close(1000, "client mirror end")
      } catch {
        // ignore
      }
      done(code)
    }

    ws.on("message", raw => {
      let frame: unknown
      try {
        frame = JSON.parse(raw.toString("utf8"))
      } catch {
        return
      }
      if (!frame || typeof frame !== "object") return
      const f = frame as Record<string, unknown>
      if (f.kind === "data" && typeof f.b64 === "string") {
        try {
          process.stdout.write(Buffer.from(f.b64, "base64"))
        } catch {
          /* ignore */
        }
      } else if (f.kind === "exit") {
        const code = typeof f.exitCode === "number" ? f.exitCode : 0
        process.stderr.write(
          `\n\x1b[2m─ session ${desc.id} exited (code ${code}) ·\x1b[0m\n`,
        )
        close(code)
      }
    })
    ws.on("error", err => {
      process.stderr.write(`agentproto sessions mirror: ${err.message}\n`)
      close(1)
    })
    ws.on("close", () => close(0))
    process.on("SIGINT", () => {
      process.stderr.write(
        `\n\x1b[2m─ mirror ended · session still running on daemon ·\x1b[0m\n`,
      )
      close(0)
    })
  })
}

async function runAttach(opts: AttachOpts): Promise<number> {
  // Fetch the descriptor first. The daemon's GET handler resolves
  // id-or-name (see findByIdOrName in sessions.ts), so a typo
  // surfaces as a clean 404 here rather than mid-stream silence.
  let desc: SessionDescriptor
  try {
    desc = await httpGetJson<SessionDescriptor>(
      `${opts.endpoint.url}/sessions/${encodeURIComponent(opts.idOrName)}`,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(
        `agentproto sessions --attach: no session "${opts.idOrName}".\n`,
      )
      return 2
    }
    process.stderr.write(`agentproto sessions --attach: ${describeDaemonError(msg)}\n`)
    return 1
  }
  if (
    desc.status === "exited" ||
    desc.status === "killed" ||
    desc.status === "error"
  ) {
    printDeadSessionHint("agentproto sessions --attach", desc)
    return 2
  }
  if (attachMode(desc) === "pty") {
    return runPtyAttach(opts.endpoint, desc, opts.colour)
  }
  return runSseAttach(opts.endpoint, desc, opts.colour)
}

/**
 * Pretty error for attach attempts against a dead session. Surfaces
 * the status + age + the exact restart command. Saves the user from
 * the cryptic "close 1011 — session not attachable" they'd otherwise
 * see when the WS upgrade fails mid-flight.
 */
function printDeadSessionHint(
  verb: string,
  desc: SessionDescriptor,
): void {
  const handle = desc.name ?? desc.id
  const exitInfo =
    typeof desc.exitCode === "number" ? ` exit ${desc.exitCode}` : ""
  const age = desc.endedAt
    ? humaniseDelta(Date.now() - new Date(desc.endedAt).getTime()) + " ago"
    : "previously"
  process.stderr.write(
    `${verb}: session ${desc.id}${desc.name ? ` (${desc.name})` : ""} ` +
      `is \x1b[31m${desc.status}\x1b[0m (${age}${exitInfo}).\n` +
      `  Spawn a fresh instance with the same shape:\n` +
      `    agentproto sessions restart ${handle}\n` +
      `  Or look at its descriptor only:\n` +
      `    agentproto sessions   # see all\n`,
  )
}

async function runSseAttach(
  endpoint: DaemonEndpoint,
  desc: SessionDescriptor,
  colour: boolean,
): Promise<number> {
  return new Promise(done => {
    const url = new URL(`${endpoint.url}/sessions/${desc.id}/stream`)
    const lib = url.protocol === "https:" ? https : http
    const headers: Record<string, string> = { accept: "text/event-stream" }
    if (endpoint.token) headers.authorization = `Bearer ${endpoint.token}`
    process.stderr.write(
      `\x1b[2m─ attached to ${desc.id}${desc.name ? ` (${desc.name})` : ""} · Ctrl-C to detach ·\x1b[0m\n`,
    )
    const req = lib.get(url, { headers }, res => {
      if (res.statusCode === 404) {
        process.stderr.write(
          `agentproto sessions --attach: no session "${desc.id}".\n`,
        )
        done(2)
        return
      }
      if (res.statusCode !== 200) {
        process.stderr.write(
          `agentproto sessions --attach: HTTP ${res.statusCode}\n`,
        )
        done(1)
        return
      }
      let buf = ""
      res.setEncoding("utf8")
      res.on("data", chunk => {
        buf += chunk
        let idx = buf.indexOf("\n\n")
        while (idx !== -1) {
          const event = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          for (const line of event.split("\n")) {
            if (line.startsWith("data:")) {
              const payload = line.slice(5).trim()
              try {
                const json = JSON.parse(payload) as {
                  line?: string
                  stream?: "stdout" | "stderr"
                }
                if (typeof json.line !== "string") continue
                if (colour && json.stream === "stderr") {
                  process.stdout.write(`\x1b[31m${json.line}\x1b[0m\n`)
                } else {
                  process.stdout.write(json.line + "\n")
                }
              } catch {
                // Ignore ill-formed frames silently — daemon may have
                // sent a comment / heartbeat the parser doesn't model.
              }
            }
          }
          idx = buf.indexOf("\n\n")
        }
      })
      res.on("end", () => done(0))
    })
    req.on("error", err => {
      process.stderr.write(`agentproto sessions --attach: ${err.message}\n`)
      done(1)
    })
    process.on("SIGINT", () => {
      req.destroy()
      done(0)
    })
  })
}

/**
 * PTY attach via the daemon's `/sessions/:id/pty` WebSocket. Sets the
 * caller's stdin to raw mode so every keystroke flows to the child
 * verbatim (including Ctrl-C → SIGINT in the PTY). Detach chord:
 *   Ctrl-]  q   close the WS, restore terminal modes, exit code 0
 * Without the chord the session stays alive on the daemon when the
 * process exits / closes. Resize is bridged via SIGWINCH.
 */
async function runPtyAttach(
  endpoint: DaemonEndpoint,
  desc: SessionDescriptor,
  _colour: boolean,
): Promise<number> {
  return new Promise(done => {
    const stdoutTty = process.stdout.isTTY === true
    const stdinTty = process.stdin.isTTY === true
    const initialCols =
      stdoutTty && process.stdout.columns ? process.stdout.columns : 80
    const initialRows =
      stdoutTty && process.stdout.rows ? process.stdout.rows : 24
    // No `answers=0` here, unlike `sessions mirror`: the real terminal answers the child's queries through the forwarded stdin.
    const wsUrl = `${endpoint.url.replace(/^http/, "ws")}/sessions/${desc.id}/pty?cols=${initialCols}&rows=${initialRows}`

    // Reconnect policy. close 1006 ("abnormal closure" — the daemon
    // process vanished mid-WS) triggers up to 5 retries with
    // 1s/2s/4s/4s/4s backoff. close 1000 (clean), 4xxx (app-level),
    // and 410/etc on initial handshake all exit immediately. The user
    // gets "── reconnecting (n/5)…" while we try; on success the
    // daemon replays its ring buffer so they see what they missed.
    const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 4_000, 4_000]
    let attempt = 0
    // The active WebSocket — re-pointed on each reconnect so the
    // stdin handler (registered once below) always sends to the
    // current connection.
    let ws: WebSocket = new WebSocket(wsUrl, {
      headers: endpoint.token
        ? { authorization: `Bearer ${endpoint.token}` }
        : {},
    })

    let armed = false
    // Triple-Ctrl-C detach: AZERTY-friendly alternative to Ctrl-] q
    // that doesn't conflict with Claude's own "press Ctrl-C again to
    // exit" UX. Claude exits on the 2nd Ctrl-C → child gone → WS
    // closes naturally. For non-Claude TUIs (bash, vim, htop, …)
    // three Ctrl-Cs in 1s is a deliberate signal we use to detach
    // without taking the child down; the extras forwarded to the
    // child are no-ops in those shells.
    const TRIPLE_CTRLC_WINDOW_MS = 1_000
    const ctrlCTimestamps: number[] = []
    let exitCode = 0
    let restored = false
    const restore = (): void => {
      if (restored) return
      restored = true
      if (stdinTty) {
        try {
          process.stdin.setRawMode(false)
        } catch {
          // ignore
        }
        process.stdin.pause()
      }
      process.stdin.off("data", onStdin)
      process.stdout.off("resize", onResize)
      process.off("SIGWINCH", onResize)
    }

    const onStdin = (raw: Buffer | string): void => {
      if (ws.readyState !== WebSocket.OPEN) return
      // stdin's encoding mode may have been left in "utf8" by a prior
      // helper (printPickerTable, runWatch, …). Coerce to Buffer at
      // the boundary so byte-comparisons in the detach-chord scan are
      // reliable AND multi-byte chars survive base64 round-trip
      // (sending each byte as its own frame would split a 2-byte é).
      const chunk = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw

      // Triple-Ctrl-C detach. Track the last few Ctrl-C timestamps;
      // when three of them fall inside TRIPLE_CTRLC_WINDOW_MS we
      // detach. Each individual Ctrl-C is ALSO forwarded to the
      // child so the user's normal interrupt UX is preserved —
      // Claude's "press Ctrl-C again to exit" still works (it
      // happens on the 2nd press; the 3rd never fires because the
      // child is already gone, no detach is triggered there).
      if (chunk.length === 1 && chunk[0] === 0x03) {
        const now = Date.now()
        ctrlCTimestamps.push(now)
        // Keep only timestamps inside the window.
        while (
          ctrlCTimestamps.length > 0 &&
          now - ctrlCTimestamps[0]! > TRIPLE_CTRLC_WINDOW_MS
        ) {
          ctrlCTimestamps.shift()
        }
        if (ctrlCTimestamps.length >= 3) {
          ctrlCTimestamps.length = 0
          try {
            ws.close(1000, "client detach (triple-ctrlc)")
          } catch {
            // ignore
          }
          return
        }
        // Fall through to forward this Ctrl-C to the child.
      }

      // Detach chord scan: Ctrl-] (0x1d) then q/Q. Either part of the
      // chord may straddle two stdin chunks, so we keep `armed` across
      // invocations.
      let scan = chunk
      if (armed) {
        // Previous chunk ended with 0x1d. If THIS chunk starts with
        // q/Q, detach; otherwise emit the held 0x1d and the new bytes.
        const first = scan[0]
        if (first === 0x71 || first === 0x51) {
          armed = false
          try {
            ws.close(1000, "client detach")
          } catch {
            // ignore
          }
          return
        }
        // Not the chord — flush the held 0x1d as a leading byte by
        // prepending it before further processing.
        scan = Buffer.concat([Buffer.from([0x1d]), scan])
        armed = false
      }

      // Look for an in-chunk 0x1d. If found at the LAST position, hold
      // it for the next stdin event (it might pair with q/Q). If found
      // mid-chunk, check the very next byte — q/Q → detach, else let
      // both through.
      const idx = scan.indexOf(0x1d)
      if (idx === -1) {
        ws.send(JSON.stringify({ kind: "input", b64: scan.toString("base64") }))
        return
      }
      if (idx === scan.length - 1) {
        // Trailing 0x1d — defer.
        armed = true
        const head = scan.subarray(0, idx)
        if (head.length > 0) {
          ws.send(JSON.stringify({ kind: "input", b64: head.toString("base64") }))
        }
        return
      }
      const next = scan[idx + 1]
      if (next === 0x71 || next === 0x51) {
        // Detach mid-chunk. Send the head (bytes before 0x1d), drop
        // both chord bytes, then close. Anything after the chord is
        // discarded — typing past the detach chord is a user error.
        const head = scan.subarray(0, idx)
        if (head.length > 0) {
          ws.send(JSON.stringify({ kind: "input", b64: head.toString("base64") }))
        }
        try {
          ws.close(1000, "client detach")
        } catch {
          // ignore
        }
        return
      }
      // 0x1d followed by something other than q/Q — emit the whole
      // chunk as-is (the 0x1d may legitimately be Ctrl-] -> some app
      // command, e.g. less's prefix). The remote pty figures it out.
      ws.send(JSON.stringify({ kind: "input", b64: scan.toString("base64") }))
    }

    const onResize = (): void => {
      if (ws.readyState !== WebSocket.OPEN) return
      const cols =
        stdoutTty && process.stdout.columns ? process.stdout.columns : 80
      const rows = stdoutTty && process.stdout.rows ? process.stdout.rows : 24
      ws.send(JSON.stringify({ kind: "resize", cols, rows }))
    }

    let inputWired = false
    let sessionExited = false

    const wireWs = (sock: WebSocket): void => {
      sock.on("open", () => {
        if (attempt === 0) {
          process.stderr.write(
            `\x1b[2m─\x1b[0m attached to \x1b[1m${desc.id}${desc.name ? ` (${desc.name})` : ""}\x1b[0m · ` +
              `\x1b[7m triple Ctrl-C \x1b[0m or \x1b[7m Ctrl-] then q \x1b[0m to detach · ` +
              `Ctrl-C reaches the child (works with Claude's exit)\n`,
          )
        } else {
          process.stderr.write(
            `\x1b[32m─ reconnected to ${desc.id} (attempt ${attempt + 1})\x1b[0m\n`,
          )
        }
        attempt = 0
        if (!inputWired) {
          if (stdinTty) {
            try {
              process.stdin.setRawMode(true)
            } catch {
              // ignore
            }
            process.stdin.resume()
          }
          process.stdin.on("data", onStdin)
          process.stdout.on("resize", onResize)
          process.on("SIGWINCH", onResize)
          inputWired = true
        }
        onResize()
      })

      sock.on("message", raw => {
        let frame: unknown
        try {
          frame = JSON.parse(raw.toString("utf8"))
        } catch {
          return
        }
        if (!frame || typeof frame !== "object") return
        const f = frame as Record<string, unknown>
        switch (f.kind) {
          case "data": {
            if (typeof f.b64 === "string") {
              try {
                process.stdout.write(Buffer.from(f.b64, "base64"))
              } catch {
                // ignore
              }
            }
            break
          }
          case "exit": {
            const code = typeof f.exitCode === "number" ? f.exitCode : 0
            process.stderr.write(
              `\n\x1b[2m─ session ${desc.id} exited (code ${code}) ·\x1b[0m\n`,
            )
            exitCode = code
            sessionExited = true
            break
          }
          // pong / unknown — ignore
        }
      })

      sock.on("close", (code: number, reason: Buffer) => {
        // 1000 = clean: either we initiated (detach) or daemon shut
        // us down cleanly. Either way we're done.
        // 1006 = abnormal: daemon process vanished without a close
        // frame. Worth retrying — they may be coming back up.
        // 4xxx / 410 / 401 / etc. = app-level rejection (session
        // exited, auth, etc.) — surfaced before WS upgrade. Done.
        if (sessionExited || code === 1000) {
          restore()
          done(exitCode)
          return
        }
        if (code === 1006 && attempt < RECONNECT_DELAYS_MS.length) {
          const delay = RECONNECT_DELAYS_MS[attempt] ?? 4_000
          attempt++
          process.stderr.write(
            `\x1b[33m─ disconnected (close ${code}) · reconnecting in ${Math.round(delay / 1000)}s (${attempt}/${RECONNECT_DELAYS_MS.length})…\x1b[0m\n`,
          )
          setTimeout(() => {
            ws = new WebSocket(wsUrl, {
              headers: endpoint.token
                ? { authorization: `Bearer ${endpoint.token}` }
                : {},
            })
            wireWs(ws)
          }, delay)
          return
        }
        // Out of retries or unknown close — surface clearly.
        const reasonText = reason && reason.length > 0 ? ` — ${reason.toString("utf8")}` : ""
        process.stderr.write(
          `\n\x1b[31m─ disconnected (close ${code}${reasonText})\x1b[0m\n` +
            `  daemon may be down. Restart it (\`agentproto serve\`) then re-attach:\n` +
            `    agentproto sessions --attach ${desc.name ?? desc.id}\n`,
        )
        restore()
        done(1)
      })

      sock.on("error", () => {
        // Don't write a noisy error line — 'close' will fire next
        // with the actual reason. WS errors during reconnect attempts
        // are expected and we don't want to spam the terminal.
      })
    }

    wireWs(ws)

    process.on("SIGINT", () => {
      // In PTY mode, Ctrl-C SHOULD go to the child. The terminal
      // emulator forwards \x03 directly through stdin. SIGINT here
      // only fires when stdin isn't a TTY — in which case we detach.
      try {
        ws.close(1000, "sigint")
      } catch {
        // ignore
      }
    })
  })
}

/**
 * Probe `<base>/health` to determine whether the daemon at this URL
 * is reachable. Used to disambiguate "no daemon listening" vs
 * "daemon listening but rejected my token" when a mutating call
 * 401s. Times out after 500ms so a hung process doesn't stall the
 * CLI error path.
 */
async function probeDaemonHealth(baseUrl: string): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    try {
      const u = new URL(`${baseUrl}/health`)
      const lib = u.protocol === "https:" ? https : http
      const req = lib.get(u, { timeout: 500 }, res => {
        resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300)
        res.resume()
      })
      req.on("error", () => resolve(false))
      req.on("timeout", () => {
        req.destroy()
        resolve(false)
      })
    } catch {
      resolve(false)
    }
  })
}

/**
 * Build a clear error message for a sessions_unauthorized response.
 * The 401 from the daemon is almost always one of three things:
 *   1. The token in this runtime.json is stale (daemon restarted).
 *   2. The CLI's Origin doesn't match the daemon's allowlist
 *      (irrelevant from CLI — there's no Origin header — but kept
 *      in the daemon side for browser callers).
 *   3. AGENTPROTO_DAEMON_TOKEN env var is set to a wrong value.
 *
 * We do NOT have the daemon's true token, so we can't auto-recover.
 * Instead we tell the user exactly which file the token came from
 * + how to get the right one.
 */
async function explain401(
  endpoint: DaemonEndpoint,
  verb: string,
): Promise<string> {
  const alive = await probeDaemonHealth(endpoint.url)
  const lines: string[] = [
    `${verb}: 401 sessions_unauthorized from ${endpoint.url}`,
  ]
  if (!alive) {
    lines.push(
      `  the daemon at ${endpoint.url} is NOT reachable (no /health response).`,
      `  the runtime.json may point at a stopped port — try \`agentproto serve\`.`,
    )
    return lines.join("\n")
  }
  // Daemon is alive — definitely a token mismatch.
  if (process.env.AGENTPROTO_DAEMON_TOKEN) {
    lines.push(
      `  daemon /health is reachable. AGENTPROTO_DAEMON_TOKEN is set in your env —`,
      `  it may be from a previous daemon boot. Clear it: \`unset AGENTPROTO_DAEMON_TOKEN\`,`,
      `  or set it to the live token: \`export AGENTPROTO_DAEMON_TOKEN=$(jq -r .token <runtime.json>)\`.`,
    )
  } else if (endpoint.sourcePath) {
    lines.push(
      `  daemon /health is reachable — token mismatch is the cause.`,
      `  this CLI used the token from:`,
      `    ${endpoint.sourcePath}`,
      `  if you have multiple daemons or restarted the daemon since this file was written,`,
      `  that file's token is stale. Restart the live daemon (\`agentproto serve\`) which`,
      `  rewrites its own runtime.json, then re-run.`,
    )
  } else {
    lines.push(
      `  daemon /health is reachable — token mismatch is the cause.`,
      `  no runtime.json was read for this call (the token came from the environment, or none was found).`,
      `  the daemon's token lives in <workspace>/.agentproto/runtime.json (field "token").`,
      `  this CLI reads it on its own; to override, set AGENTPROTO_DAEMON_TOKEN to that value.`,
      `  a plain HTTP client must send it as: Authorization: Bearer <token>.`,
    )
  }
  return lines.join("\n")
}
