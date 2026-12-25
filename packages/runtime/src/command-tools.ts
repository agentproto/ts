/**
 * Shell-execution MCP tools for the runtime.
 *
 * The runtime is a remote shell as far as cloud agents are concerned —
 * the workspace lives on the user's machine, so the only place a
 * `claude -p`, `gh pr view`, `pnpm test` etc. can actually run *is*
 * the user's machine. This module exposes one MCP tool,
 * `command_execute`, that any MCP client (cloud Acme Blake,
 * Claude Code as a sub-agent, …) can call to spawn a subprocess.
 *
 * ## Allowlist
 *
 * Default-deny. The runtime reads
 * `<workspace>/.agentproto/allowed-commands.json` on every call (cheap
 * stat; cached for 1s) for the list of allowed commands. Missing / empty
 * file ⇒ no commands run. The error message points the user at the file
 * path so they know exactly where to opt in.
 *
 * Allowlist file shape — each entry in `commands` is either a plain
 * basename string (unconstrained args, today's behavior) or an object
 * constraining the argv prefix:
 *   {
 *     "version": 1,
 *     "commands": [
 *       "claude",
 *       "node",
 *       { "command": "git", "args": ["status"] },
 *       { "command": "git", "args": ["log"] }
 *     ]
 *   }
 *
 * Match is by command BASENAME (`/usr/local/bin/claude` → `claude`) to
 * keep the allowlist short and not break when users have multiple
 * binaries on their PATH. A plain string entry allows that basename with
 * ANY args — same as before. An object entry with `args` only allows
 * invocations whose argv starts with exactly that token sequence (a
 * prefix match, so `{ "command": "git", "args": ["status"] }` also
 * allows `git status --short`), letting an operator express "allow `git
 * status`, block `git push`" without allowing the whole binary. When a
 * basename has BOTH a plain entry and constrained entries, the plain
 * entry wins (any args allowed) — constraints only bite when every entry
 * for that basename is constrained.
 *
 * ## Safety notes
 *
 * - We use `spawn()` with `shell: false` so arguments are passed
 *   verbatim — no shell interpolation surprises.
 * - `cwd` is anchored to the workspace root via the same path-escape
 *   guard used by `fs-tools.ts`. Callers can't run a subprocess in
 *   `/etc` unless they also bind-mounted it inside the workspace.
 * - Every spawn has a `timeoutMs` cap (default 60s, max 600s). Hung
 *   subprocesses can't pin the runtime forever.
 *
 * ## Interpreter caveat (allowlist footgun)
 *
 * The allowlist is by BASENAME and the cwd anchor only bounds the
 * subprocess's *working directory* — not what it may open. So allowlisting
 * an interpreter (`bash`, `node`, `python3`, …) effectively grants arbitrary
 * host code execution and unrestricted filesystem read: `python3 -c 'open(
 * "~/.ssh/id_rsa")'` runs despite the workspace anchor. Prefer allowlisting
 * specific tools (`gh`, `pnpm test`-style flows via a wrapper) over raw
 * interpreters. When one IS allowlisted, `command_execute` surfaces a
 * one-time warning (log + a `warning` field on the result). OS-level
 * confinement (Seatbelt/Linux bubblewrap) is the real fix and is built —
 * see `command-sandbox.ts` — opt in per workspace via
 * `.agentproto/command-sandbox.json` (`{"mode":"workspace"}`) or
 * `AGENTPROTO_COMMAND_SANDBOX_MODE=workspace`. It defaults to `off` (real,
 * currently-relied-on `gh`/`pnpm` flows through this tool break under
 * `workspace` mode's home-dir denial — see command-sandbox.ts for the
 * empirical evidence), so every call runs unconfined by default and now
 * warns loudly about it every time; opting in makes a missing backend on
 * the host FAIL the call closed rather than run it unconfined.
 */

import { devNull } from "node:os"
import { currentDetachContext } from "./tool-jobs/detach-context.js"
import { spawn, type ChildProcess } from "node:child_process"
import {
  basename,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { SESSION_ID_ENV, WORKSPACE_SLUG_ENV, mintSessionId, type SessionsRegistry } from "./sessions/contract.js"
import { archivedInclusiveRegistry, sessionRefSchema, resolveSessionRef } from "./sessions/ref.js"
import { stampPrProvenance } from "./git/provenance-stamp.js"
import { checkPrOpenScope, openPrForSession, resolvePrOpenWorkspace } from "./git/open.js"
import type { GhRunner } from "./git/provenance-stamp.js"
import { loadFooterSkipRepos } from "./git/provenance-skip.js"
import { commandGuardCallerEnv, withCommandGuardEnv } from "./command-guard-shim.js"
import { loadWorkspacesConfig, type WorkspacesConfig } from "./config/workspaces-config.js"
import { type AppBoundary, boundaryToSandboxZones, resolveBoundaryPath } from "./apps/boundary.js"
import { cameThroughDoor, closedForDoor } from "./apps/door/allowed.js"
import { isClosedSession } from "./apps/door/closed-session.js"
import type { ToolCallRecord } from "./tools/tool-call-record.js"
import {
  COMMAND_SANDBOX_MODE_ENV,
  loadSandboxConfig,
  appProcessEnv,
  resolveCommandSandbox,
} from "@agentproto/command-sandbox"
import {
  ALLOWLIST_REL,
  INTERPRETER_BASENAMES,
  interpreterExecWarning,
  isCommandAllowed,
  isInterpreterBasename,
  loadAllowlistEntries,
  type AllowlistEntry,
} from "./command-allowlist.js"

export {
  ALLOWLIST_REL,
  DEFAULT_TERMINAL_GATE,
  INTERPRETER_BASENAMES,
  TERMINAL_GATE_ENV,
  interpreterExecWarning,
  isCommandAllowed,
  isInterpreterBasename,
  loadAllowlist,
  loadAllowlistEntries,
  loadTerminalGateMode,
  type AllowlistEntry,
  type TerminalGateMode,
} from "./command-allowlist.js"

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 600_000

/** Dedup set so the interpreter warning is logged at most once per basename
 *  per daemon process — high signal, no per-call spam. */
const warnedInterpreters = new Set<string>()

export interface RegisterCommandToolsOptions {
  workspace: string
  /** Registry used to mint a `kind:"command"` session for every
   *  `command_execute` call (see `SessionsRegistry.recordCommand`) so
   *  invocations show up in `command_list`/`session_list` and their full
   *  result is durably persisted, not just returned to the caller. */
  registry: SessionsRegistry
  /** Slug recorded on the minted command session's descriptor. Defaults
   *  to "default", matching the fallback cron-scheduler.ts already uses
   *  for its own agent-action spawns. */
  workspaceSlug?: string
  /** Session id of the MCP caller that invoked this specific `/mcp`
   *  registration, when known — recorded on every `command_execute` call's
   *  minted command session as `callerSessionId` (PR 7 / Gap 7 provenance).
   *  `registerCommandTools` still mounts once per `/mcp` POST (not a
   *  persistent per-caller server), so this is per-REQUEST: the daemon
   *  resolves it from that request's `?callerSessionId=` query param (see
   *  `index.ts`'s `mcpServerFactory` / `http-server.ts`'s `handleMcp`) —
   *  present only when the caller is an agent session spawned with the
   *  daemon's own self-ref `mcpServers` entry (`session-spawn.ts`). Absent
   *  for the plain daemon-wide `/mcp` mount with no such query param —
   *  fabricating one there would be worse than leaving it absent. */
  callerSessionId?: string
  /**
   * The caller's app boundary (app-spawned session), resolved per request
   * from `callerSessionId`. When set: `cwd` defaults to the app dir and must
   * sit inside a readable zone, and the command is ALWAYS run under the
   * zoned OS sandbox (app source read-only, run workspace + data dir
   * writable) regardless of the workspace's `command-sandbox.json` mode.
   * With `enforce: "required"` and no sandbox backend the call fails closed;
   * best-effort runs unconfined with an explicit `warning` on the result.
   */
  boundary?: AppBoundary
  /** The `gh` runner of the provenance lane, `pr_open`'s `gh pr create`
   *  and the `command_execute` stamp's `gh pr view`/`gh pr edit` (tests
   *  inject a fake). Defaults to the real subprocess. */
  ghRunner?: GhRunner
  /** `pr_open` only: the registered workspaces, used to find the TARGET
   *  session's host checkout. Defaults to the workspaces config file. */
  loadWorkspaces?: () => Promise<WorkspacesConfig | undefined>
  /** The daemon's GLOBAL checkpoint ref namespace
   *  (`defaults.sandbox.checkpoint.refPrefix`). The provenance stamp reads
   *  the checkpoint branch under this namespace, unless the stamped session
   *  carries its own per-spawn override, which wins (that is the namespace
   *  its delivery actually pushed to). */
  checkpointRefPrefix?: string
  /** Resolve `defaults.prProvenance.footer.skipRepos` per call for both
   *  provenance lanes (`command_execute`'s stamp and `pr_open`). Defaults to
   *  {@link loadFooterSkipRepos} (reads config); tests inject a stub. */
  resolveFooterSkipRepos?: () => Promise<readonly string[]> | readonly string[]
}

export function makeCwdAnchor(workspace: string): (input: string | undefined) => string {
  const root = resolve(workspace)
  return (input?: string) => {
    if (!input || input.length === 0) return root
    const candidate = isAbsolute(input)
      ? normalize(input)
      : normalize(join(root, input))
    const rel = relative(root, candidate)
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(
        `cwd escapes the workspace: '${input}' (workspace=${root})`,
      )
    }
    return candidate
  }
}

export interface ExecuteResult {
  exitCode: number
  signal: string | null
  stdout: string
  stderr: string
  truncated?: boolean
  /**
   * `true` iff the run was killed by the `timeoutMs` cap (as opposed to
   * exiting on its own, or dying to some other signal). A machine-readable
   * companion to the human note appended to `stderr` and the legacy
   * `signal:"SIGTERM-timeout"` marker — a caller shouldn't have to string-
   * match a signal to tell a timeout apart from any other SIGTERM.
   */
  timedOut?: boolean
  durationMs: number
}

/**
 * Register `command_execute` on the given MCP server. The tool returns
 * a JSON-encoded `ExecuteResult` as a single text content item — that
 * matches the response shape `@modelcontextprotocol/server-filesystem`
 * uses for `file_read` and friends, so the existing
 * `parseReadFileResponse`-style parsers in workspace-providers can
 * decode it without bespoke logic.
 */
export function registerCommandTools(
  server: McpServer,
  opts: RegisterCommandToolsOptions,
): void {
  const anchorCwd = makeCwdAnchor(opts.workspace)
  // Shared by both provenance lanes. Resolved per stamp, not captured at
  // registration, so a config edit takes effect without a restart.
  const resolveFooterSkipRepos = opts.resolveFooterSkipRepos ?? loadFooterSkipRepos

  server.tool(
    "command_execute",
    "Run a shell command on the host running the runtime. The command basename must be in `<workspace>/.agentproto/allowed-commands.json`; default-deny otherwise. Captures stdout / stderr / exit code and returns them as JSON. Use this to drive local CLIs (Claude Code, gh, pnpm, …) from a remote agent. This is for SHORT synchronous commands: until it detaches, the subprocess is bound to this RPC, and it is hard-killed at the `timeoutMs` cap either way. For an agent session, a call still running after about 15 s may detach: it returns a tool job id and the command keeps running, still subject to `timeoutMs` (read it with tool_job_get; a report prompts you when it ends). Long-running work (a build, a test gate, a `claude -p` run) belongs in a persistent session that outlives the call: the terminal_start / agent_start MCP tools, or `agentproto sessions start` on the CLI.",
    {
      command: z
        .string()
        .min(1)
        .describe(
          "Executable name or absolute path. Must be allowlisted by basename in the workspace's allowed-commands.json.",
        ),
      args: z
        .array(z.string())
        .optional()
        .describe(
          "Argv array. Passed verbatim — no shell expansion (we spawn with shell:false so quoting doesn't bite).",
        ),
      cwd: z
        .string()
        .optional()
        .describe(
          "Working directory, workspace-relative or an absolute path inside the workspace. Defaults to the workspace root.",
        ),
      stdin: z
        .string()
        .optional()
        .describe("Optional input piped to the process's stdin."),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(MAX_TIMEOUT_MS)
        .optional()
        .describe(
          `Hard kill after this many ms. Defaults to ${DEFAULT_TIMEOUT_MS}; capped at ${MAX_TIMEOUT_MS}.`,
        ),
      origin: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Source label for this run — the calling channel/harness " +
            "(codex, cowork, vscode, cron, …). Descriptor-only: groups the " +
            "minted command session under a source node in the tree, same " +
            "semantics as agent_start's `origin`. Defaults to " +
            "\"command_execute\" when omitted, so every command session is " +
            "still labeled.",
        ),
    },
    async ({ command, args, cwd, stdin, timeoutMs, origin }) => {
      const allowlistEntries = await loadAllowlistEntries(opts.workspace)
      const baseName = basename(command)
      if (!isCommandAllowed(allowlistEntries, baseName, args ?? [])) {
        const allowedBasenames =
          [...new Set(allowlistEntries.map(e => e.command))].sort().join(", ") ||
          "(empty)"
        const basenameKnown = allowlistEntries.some(e => e.command === baseName)
        throw new Error(
          basenameKnown
            ? `command '${baseName}' is allowlisted but its argv doesn't match ` +
              `any allowed pattern for it. Check the "args" constraints for ` +
              `'${baseName}' in ${join(opts.workspace, ALLOWLIST_REL)}.`
            : `command '${baseName}' is not in the allowlist. ` +
              `Add it to ${join(opts.workspace, ALLOWLIST_REL)} ` +
              `under "commands": [...]. Currently allowed: ${allowedBasenames}.`,
        )
      }
      // Interpreter footgun: allowlisting bash/node/python/… grants arbitrary
      // host code execution + unrestricted FS read (the cwd anchor bounds the
      // working dir, not what the interpreter opens). Surface a one-time log
      // warning + an additive `warning` on the result so it's visible, without
      // blocking (blocking would break legit interpreter-driven flows).
      const interpreterWarning = isInterpreterBasename(baseName)
        ? interpreterExecWarning(baseName)
        : undefined
      if (interpreterWarning && !warnedInterpreters.has(baseName)) {
        warnedInterpreters.add(baseName)
        console.error(`[command_execute] ⚠ ${interpreterWarning}`)
      }
      const boundary = opts.boundary
      const resolvedCwd = boundary
        ? resolveBoundaryPath(boundary, cwd && cwd.length > 0 ? cwd : ".", "read")
        : anchorCwd(cwd)
      const limit = Math.min(timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)
      let boundaryWarning: string | undefined
      // OS-level confinement — opt-in via `.agentproto/command-sandbox.json`
      // (or forced by `AGENTPROTO_COMMAND_SANDBOX_MODE`). Default mode "off"
      // ⇒ argv unchanged (today's behavior; see command-sandbox.ts for why
      // the default isn't `workspace` — `gh`/`pnpm` empirically break under
      // it). When a non-"off" mode IS configured and a backend exists for
      // this platform, wrap so even an allowlisted interpreter can't read
      // outside the workspace / (strict) reach the network. The original
      // `command`/`args` are still what's recorded and provenance-stamped
      // below; only the SPAWNED argv is wrapped.
      let execCommand = command
      let execArgs = args ?? []
      const sandboxCfg = await loadSandboxConfig(opts.workspace)
      if (boundary) {
        const backend = resolveCommandSandbox()
        if (backend) {
          const wrapped = backend.wrap([command, ...(args ?? [])], {
            workspace: boundary.root,
            extraReadPaths: [],
            zones: closedForDoor(boundaryToSandboxZones(boundary)),
            network: sandboxCfg.network,
          })
          execCommand = wrapped[0] ?? command
          execArgs = wrapped.slice(1)
        } else if (cameThroughDoor()) {
          throw new Error(`no OS sandbox backend on ${process.platform}: a command of app '${boundary.appId}' cannot run confined, which \`apps.door\` asks for`)
        } else if (boundary.enforce === "required") {
          throw new Error(
            `app '${boundary.appId}' declares boundaries.enforce "required" but no OS sandbox ` +
              `backend is available on ${process.platform}; refusing to run '${command}' unconfined.`,
          )
        } else {
          boundaryWarning =
            `app boundary for '${boundary.appId}' NOT enforced on this command: no OS sandbox ` +
            `backend on ${process.platform}. The command ran unconfined.`
          console.error(`[command_execute] ⚠ ${boundaryWarning}`)
        }
      } else if (sandboxCfg.mode !== "off") {
        const backend = resolveCommandSandbox()
        if (backend) {
          const wrapped = backend.wrap([command, ...(args ?? [])], {
            workspace: opts.workspace,
            extraReadPaths: sandboxCfg.extraReadPaths,
            network: sandboxCfg.network,
          })
          execCommand = wrapped[0] ?? command
          execArgs = wrapped.slice(1)
        } else {
          // FAIL CLOSED: the operator explicitly opted into confinement
          // (mode !== "off" is a security-relevant intent), but this
          // platform has no backend to honor it. Silently degrading to
          // unconfined execution would be worse than no sandbox at all —
          // the operator would believe they're confined and aren't. Refuse
          // the run instead; `mode:"off"` (or the env override) is the
          // explicit way to accept unconfined execution.
          throw new Error(
            `command-sandbox mode="${sandboxCfg.mode}" is configured ` +
              `(${join(opts.workspace, ".agentproto/command-sandbox.json")} or ` +
              `${COMMAND_SANDBOX_MODE_ENV}) but no sandbox backend is available ` +
              `on ${process.platform} (macOS needs sandbox-exec, Linux needs ` +
              `bwrap installed). Refusing to run '${command}' unconfined — set ` +
              `mode:"off" (or ${COMMAND_SANDBOX_MODE_ENV}=off) to explicitly ` +
              `accept unconfined execution, or install the missing backend.`,
          )
        }
      } else {
        // Confinement is OFF — this call runs UNCONFINED: an allowlisted
        // interpreter (see INTERPRETER_BASENAMES) can read/write anything the
        // daemon's host user can. Warned on EVERY call (not deduped) so the
        // gap can't fade into background noise — see command-sandbox.ts for
        // why `off` is still the default and how to opt into `workspace`.
        console.error(
          `[command_execute] ⚠ running '${baseName}' UNCONFINED — no OS-level ` +
            `sandbox is active (command-sandbox mode is "off"). Enable ` +
            `confinement via ${join(opts.workspace, ".agentproto/command-sandbox.json")} ` +
            `({"mode":"workspace"}) or ${COMMAND_SANDBOX_MODE_ENV}=workspace.`,
        )
      }
      // Minted BEFORE the spawn (not left to `recordCommand`'s own default)
      // so it can be injected as AGENTPROTO_SESSION_ID into the command's
      // own env — the same id `recordCommand` below then stamps onto the
      // session it records, rather than a second, different one.
      const commandSessionId = mintSessionId()
      const commandWorkspaceSlug = opts.workspaceSlug ?? "default"
      const result = await runCommand({
        command: execCommand,
        args: execArgs,
        cwd: resolvedCwd,
        stdin,
        timeoutMs: limit,
        ...(boundary ? { forApp: true } : {}),
        // Only a call running inside the detach wrapper is killed by an abort (tool_job_cancel, session
        // kill, an aborted request before it detached). A synchronous call is never bound to the
        // request's abort signal: a dropped client must not kill a long `git push`.
        ...(currentDetachContext()?.signal ? { signal: currentDetachContext()!.signal } : {}),
        env: {
          [SESSION_ID_ENV]: commandSessionId,
          [WORKSPACE_SLUG_ENV]: commandWorkspaceSlug,
        },
      })
      // Mint a kind:"command" session for this completed run — synchronous,
      // so the id is available immediately. The JSONL body write is
      // fire-and-forget internally (recordCommand never delays or fails
      // the caller's actual result).
      // Lineage attribution: the trusted parent signal here is the
      // per-request `callerSessionId` (see `RegisterCommandToolsOptions`).
      // When it resolves to a registered session, nest this command
      // session under it at the parent's depth + 1; when the parent can't
      // be resolved, pass no depth and let `recordCommand`'s `?? 0`
      // default apply — never fabricate one.
      const parentDesc = opts.callerSessionId
        ? opts.registry.findByIdOrName(opts.callerSessionId)
        : undefined
      const desc = opts.registry.recordCommand({
        id: commandSessionId,
        workspaceSlug: commandWorkspaceSlug,
        cwd: resolvedCwd,
        command,
        args: args ?? [],
        exitCode: result.exitCode,
        signal: result.signal,
        durationMs: result.durationMs,
        stdout: result.stdout,
        stderr: result.stderr,
        ...(result.truncated ? { truncated: true } : {}),
        ...(result.timedOut ? { timedOut: true } : {}),
        // Never leave a bare call unlabeled — default to the tool's own
        // name when the caller didn't pass one.
        origin: origin ?? "command_execute",
        // Per-request caller identity (PR 7 / Gap 7) — see this option's
        // doc on `RegisterCommandToolsOptions`. Absent unless the caller
        // was an agent session spawned with the daemon's own self-ref
        // `mcpServers` entry, same as before this field existed.
        ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
        ...(opts.callerSessionId ? { parentSessionId: opts.callerSessionId } : {}),
        ...(parentDesc ? { depth: (parentDesc.depth ?? 0) + 1 } : {}),
      })
      // Daemon-lane PR provenance: when this run was a successful `gh pr
      // create` issued by an executor session, stamp the `@agentproto-bot`
      // footer onto the new PR and record it. Strictly best-effort — the
      // stamper swallows every failure into its outcome and never throws, so
      // a missing/un-authed `gh` can't turn this command_execute red.
      const stamp = isClosedSession(opts.callerSessionId) ? { stamped: false as const } : await stampPrProvenance({
        command,
        args: args ?? [],
        cwd: resolvedCwd,
        exitCode: result.exitCode,
        stdout: result.stdout,
        registry: opts.registry,
        // Same per-request identity as `callerSessionId` recorded on the
        // command session above — the authoritative attribution when present,
        // see `StampPrInput.callerSessionId`.
        ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
        ...(opts.checkpointRefPrefix ? { checkpointRefPrefix: opts.checkpointRefPrefix } : {}),
        // The same `gh` seam as `pr_open`, the stamp reads and edits the PR
        // with it (tests drive both lanes through one fake).
        ...(opts.ghRunner ? { run: opts.ghRunner } : {}),
        skipFooterRepos: resolveFooterSkipRepos,
      })
      if (stamp.stamped) {
        console.error(
          `[command_execute] stamped PR provenance on ${stamp.url} (session ${stamp.sessionId}${stamp.alreadyStamped ? ", already present" : ""})`,
        )
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ...result,
              sessionId: desc.id,
              ...(interpreterWarning || boundaryWarning
                ? { warning: [interpreterWarning, boundaryWarning].filter(Boolean).join(" ") }
                : {}),
            }),
          },
        ],
      }
    },
  )

  server.tool(
    "command_log_tail",
    "Read back command_execute (and cron `command` job) results. Every invocation is its own `kind:\"command\"` session — the same rows `command_list`/`session_list({kind:'command'})` return — with its full stdout/stderr/exitCode/durationMs stored at that session's own record. Pass `sessionId` (e.g. from a session descriptor's `priorCommandSessionId`) to fetch one specific invocation, or omit it to list the most recent ones for this workspace.",
    {
      ...sessionRefSchema(z),
      lastN: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Max invocations to return when listing (ignored with `sessionId`). Default 50, max 500."),
      cwd: z
        .string()
        .optional()
        .describe(
          "Restrict the listing to invocations spawned with this cwd (workspace-relative or absolute). Ignored with `sessionId`.",
        ),
    },
    async input => {
      const ref = resolveSessionRef(archivedInclusiveRegistry(opts.registry), input)
      if (input.sessionId !== undefined || input.idOrName !== undefined || input.slug !== undefined) {
        if (!ref.ok && ref.error.code !== "not_found") {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: `session reference is ${ref.error.code}: "${input.sessionId ?? input.idOrName ?? input.slug}"`,
                }),
              },
            ],
            isError: true,
          }
        }
        const id = ref.ok ? ref.id : (input.sessionId ?? input.idOrName ?? input.slug ?? "")
        const entry = await opts.registry.readCommandLog(id)
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ entry }) }],
        }
      }
      const limit = input.lastN ?? 50
      const resolvedCwd = input.cwd !== undefined ? anchorCwd(input.cwd) : undefined
      let rows = opts.registry.list().filter(d => d.kind === "command")
      if (resolvedCwd !== undefined) {
        rows = rows.filter(d => d.cwd === resolvedCwd)
      }
      // Newest last, matching agent_output's ring-buffer tail convention.
      rows.sort((a, b) => (a.endedAt ?? a.startedAt).localeCompare(b.endedAt ?? b.startedAt))
      const tail = rows.slice(-limit)
      const entries = await Promise.all(
        tail.map(async d => ({ sessionId: d.id, ...(await opts.registry.readCommandLog(d.id)) })),
      )
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ entries }),
          },
        ],
      }
    },
  )

  server.tool(
    "pr_open",
    "Open a pull request on behalf of a SANDBOX session — the host runs `gh pr create` (it holds the token; the box never does) against that session's pushed work branch, and the provenance footer credits the session(s) that actually authored the code, not whoever ran this call. Pass the authoring session ref plus PR title/body; the footer lists each authoring session with its own model, wallet, sandbox provider and cost, and the caller of this tool as 'Opened by'. a calling session may only open a PR for itself or a session it spawned (directly or transitively); the operator (no calling session) is not scoped. Every `gh` argv this runs — the create AND the footer stamp's own `gh pr view`/`gh pr edit`/checkpoint `gh api` reads — is checked against that workspace's allowlist, an argv the entry does not permit stops the run. `gh` runs in the TARGET session's own workspace (its worktree, or for a sandbox session the host checkout of its workspace) and that workspace's allowlist applies, not the daemon's boot workspace's.",
    {
      ...sessionRefSchema(z),
      title: z.string().min(1).describe("PR title."),
      body: z.string().min(1).describe("PR description body."),
    },
    async input => {
      const ref = resolveSessionRef(archivedInclusiveRegistry(opts.registry), input)
      if (!ref.ok) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: `session reference is ${ref.error.code}: "${input.sessionId ?? input.idOrName ?? input.slug}"`,
              }),
            },
          ],
          isError: true,
        }
      }
      const refuse = (error: string) => ({
        content: [{ type: "text" as const, text: JSON.stringify({ opened: false, error }) }],
        isError: true,
      })
      // Scope: a session may only open a PR for itself or for a session it
      // spawned (the operator, with no caller id, is not scoped). Without
      // this any caller could open a PR, under the host's gh token, for any
      // session's pushed branch.
      const outOfScope = checkPrOpenScope({
        ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
        targetId: ref.id,
        rows: opts.registry.list({ includeArchived: true }),
      })
      if (outOfScope) return refuse(`pr_open refused: ${outOfScope}`)
      const target = opts.registry.get(ref.id)
      if (!target) return refuse(`pr_open refused: session ${ref.id} not found`)
      // `gh` runs in the TARGET session's own workspace and is gated by THAT
      // workspace's allowlist, never the daemon boot workspace's: a session
      // from repo B must not open a PR against repo A.
      const workspaces = await (opts.loadWorkspaces ?? loadWorkspacesConfig)().catch(() => undefined)
      const where = resolvePrOpenWorkspace(target, workspaces)
      if ("error" in where) return refuse(`pr_open refused: ${where.error}`)
      // Same default-deny allowlist as command_execute: `pr_open` runs `gh`
      // on the host, so `gh` must be in the target workspace's
      // allowed-commands.json — and the "args" constraints for 'gh' gate the
      // create AND every `gh` call the footer stamp makes (pr view / pr edit /
      // the checkpoint `gh api` read), not just `gh pr create`.
      const allowlistEntries = await loadAllowlistEntries(where.allowlistRoot)
      const allowlistPath = join(where.allowlistRoot, ALLOWLIST_REL)
      if (!allowlistEntries.some(e => e.command === "gh")) {
        return refuse(
          `pr_open refused: 'gh' is not in the allowlist. Add it to ${allowlistPath} ` +
            `under "commands": [...] to let pr_open run \`gh pr create\` on the host.`,
        )
      }
      // The exact argv is only known once the branch is resolved: checked
      // right before `gh` runs, against any "args" constraints for 'gh'.
      const authorizeArgs = (args: readonly string[]): string | undefined =>
        isCommandAllowed(allowlistEntries, "gh", [...args])
          ? undefined
          : `pr_open refused: 'gh' is allowlisted but not for \`gh pr create\`. ` +
            `Check the "args" constraints for 'gh' in ${allowlistPath}.`
      const outcome = await openPrForSession({
        sessionId: ref.id,
        registry: opts.registry,
        workspacePath: where.ghCwd,
        authorizeArgs,
        ...(opts.ghRunner ? { run: opts.ghRunner } : {}),
        // The checkpoint namespace the target session's delivery used, the
        // session's own override wins over the daemon's global default.
        ...(opts.checkpointRefPrefix ? { checkpointRefPrefix: opts.checkpointRefPrefix } : {}),
        // The caller of pr_open is the OPENER (usually the orchestrator
        // session relaying the box's request) — shown as such on the footer.
        ...(opts.callerSessionId ? { openedBy: opts.callerSessionId } : {}),
        skipFooterRepos: resolveFooterSkipRepos,
        title: input.title,
        body: input.body,
      })
      return {
        content: [{ type: "text" as const, text: JSON.stringify(outcome) }],
        isError: !outcome.opened,
      }
    },
  )

  // --- tool_calls_list shaping helpers (PR-4, default flipped PR-10) ------
  // `full: true` is the escape hatch to unfiltered records. With `full`
  // absent OR explicitly false, the `result`-text preview is ON: long
  // result strings are truncated to ~500 chars. `fields` keeps only the
  // requested keys per record (no `fields` → every key).

  /** Enriched record shape `tool_calls_list` returns (ToolCallRecord joined
   *  with the owning session's descriptor provenance). */
  type EnrichedToolCallRecord = ToolCallRecord & {
    harness?: string
    origin?: string
    callerSessionId?: string
  }

  const RESULT_PREVIEW_CHARS = 500

  const previewResultText = (text: string): string =>
    text.length > RESULT_PREVIEW_CHARS
      ? `${text.slice(0, RESULT_PREVIEW_CHARS)}…`
      : text

  /**
   * Project/preview records for `tool_calls_list` output. `full: true` is
   * the identity map (same key order, same JSON — the escape hatch);
   * anything else (absent or `false`) additionally truncates any long
   * string `result` field (~500 chars); `fields` keeps only the requested
   * keys per record.
   */
  const shapeToolCallRecords = (
    records: readonly EnrichedToolCallRecord[],
    fields: readonly string[] | undefined,
    full: boolean | undefined,
  ): Array<Record<string, string | number | boolean | string[] | undefined>> =>
    records.map(record => {
      let entries = Object.entries(record)
      if (fields !== undefined) {
        entries = entries.filter(([key]) => fields.includes(key))
      }
      if (full !== true) {
        entries = entries.map(([key, value]) =>
          key === "result" && typeof value === "string"
            ? [key, previewResultText(value)]
            : [key, value],
        )
      }
      return Object.fromEntries(entries)
    })

  server.tool(
    "tool_calls_list",
    "Read back normalized ToolCallRecord entries — ONE unified log covering " +
      "both a command_execute proxy call and an agent's own in-process tool " +
      "call (Bash, Read, Edit, ...), joined with the owning session's " +
      "harness/origin/callerSessionId provenance. Pass `sessionId` to fetch " +
      "one session's calls; omit it to list the most recent calls across " +
      "recent command + agent-cli sessions.",
    {
      ...sessionRefSchema(z),
      lastN: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Max records to return. Default 50, max 500."),
      fields: z
        .array(z.string())
        .optional()
        .describe(
          "Explicit field projection — keep only these keys per record. " +
            "Absent: every key (subject to the result preview).",
        ),
      full: z
        .boolean()
        .optional()
        .describe(
          "Escape hatch to full records. Default (absent): result-preview " +
            "posture — long `result` text truncated to ~500 chars. " +
            "`full: true` returns today's unfiltered records.",
        ),
    },
    async input => {
      const { fields, full } = input
      const limit = input.lastN ?? 50
      const enrich = (sid: string, records: ToolCallRecord[]) => {
        const desc = opts.registry.get(sid)
        return records.map(r => ({
          ...r,
          ...(desc?.harness ? { harness: desc.harness } : {}),
          ...(desc?.origin ? { origin: desc.origin } : {}),
          ...(desc?.callerSessionId ? { callerSessionId: desc.callerSessionId } : {}),
        }))
      }
      const anyRef =
        input.sessionId !== undefined || input.idOrName !== undefined || input.slug !== undefined
      if (anyRef) {
        const resolved = resolveSessionRef(archivedInclusiveRegistry(opts.registry), input)
        if (!resolved.ok && resolved.error.code !== "not_found") {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: `session reference is ${resolved.error.code}: "${input.sessionId ?? input.idOrName ?? input.slug}"`,
                }),
              },
            ],
            isError: true,
          }
        }
        const sessionId = resolved.ok
          ? resolved.id
          : (input.sessionId ?? input.idOrName ?? input.slug ?? "")
        const records = enrich(sessionId, await opts.registry.readToolCallRecords(sessionId))
        records.sort((a, b) => a.ts.localeCompare(b.ts))
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                { records: shapeToolCallRecords(records.slice(-limit), fields, full) },
                null,
                2,
              ),
            },
          ],
        }
      }
      // No sessionId — walk recent command + agent-cli sessions, newest
      // first, reading each's tool-call records until `limit` is met.
      // Bounded: the loop stops issuing reads the instant enough records
      // are collected, so this never scans the whole session history.
      const rows = opts.registry
        .list()
        .filter(d => d.kind === "command" || d.kind === "agent-cli")
        .sort((a, b) => (b.endedAt ?? b.startedAt).localeCompare(a.endedAt ?? a.startedAt))
      const collected: ReturnType<typeof enrich> = []
      for (const d of rows) {
        if (collected.length >= limit) break
        collected.push(...enrich(d.id, await opts.registry.readToolCallRecords(d.id)))
      }
      collected.sort((a, b) => a.ts.localeCompare(b.ts))
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              { records: shapeToolCallRecords(collected.slice(-limit), fields, full) },
              null,
              2,
            ),
          },
        ],
      }
    },
  )
}

export interface RunCommandInput {
  command: string
  args: string[]
  cwd: string
  stdin?: string
  timeoutMs: number
  /** Aborting kills the process group, like the timeout does. */
  signal?: AbortSignal
  /** Extra env for the spawned command — today only the daemon's own
   *  session-identity vars (see {@link SESSION_ID_ENV}), merged on top of
   *  `process.env`/`withSanePath`. Not caller-exposed by `command_execute`'s
   *  tool schema, so there's no forgery surface here yet — merged plainly. */
  env?: Record<string, string>
  /** The command runs for an app: it gets a closed list of the daemon's
   *  variables (`appProcessEnv`), not all of them, and an empty global git
   *  config: the user's is closed to it, and git refuses to run on a closed one. */
  forApp?: boolean
  /** Command guard shims to use instead of the installed ones (tests). */
  guardShimDir?: string
}

const STREAM_BUFFER_CAP = 1_048_576 // 1 MiB per stream

/**
 * Standard system / package-manager bin dirs a spawned command's PATH should
 * always resolve through. A launchd plist's `EnvironmentVariables.PATH` is
 * captured ONCE, at `agentproto daemon install` time, from whatever shell ran
 * the install (`packages/cli/src/commands/daemon.ts`'s `renderPlist`) — if
 * that shell's own PATH was narrow (a non-interactive install context, a
 * profile that doesn't source Homebrew's `/opt/homebrew/bin`, …), the daemon
 * carries that narrow PATH for its entire lifetime, and every subprocess it
 * spawns (`command_execute`, a cron `kind:"command"` action) inherits it —
 * `spawn git ENOENT` even though `git` is really installed. Appended AFTER
 * whatever's already on `PATH`, so nothing already resolvable changes.
 */
const DEFAULT_PATH_DIRS = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
]

/**
 * `env` with `DEFAULT_PATH_DIRS` appended onto `PATH` for every entry not
 * already present — order-preserving, so an existing PATH entry always wins
 * a name collision; this only fills gaps a narrow inherited PATH left open.
 * Returns `env` unchanged (same reference) when there's nothing to add.
 */
export function withSanePath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const existing = (env.PATH ?? "").split(":").filter(Boolean)
  const existingSet = new Set(existing)
  const missing = DEFAULT_PATH_DIRS.filter(dir => !existingSet.has(dir))
  if (missing.length === 0) return env
  return { ...env, PATH: [...existing, ...missing].join(":") }
}

/**
 * Env of a spawned command: the sane PATH, with the command guard shims in
 * front of it (`withSanePath` only appends, so the real binaries stay behind).
 * The guard may hold a heavy command for at most half its timeout: a wait then
 * ends in a readable refusal (exit 75), with time left to run when it does not.
 */
async function commandEnv(input: RunCommandInput): Promise<NodeJS.ProcessEnv> {
  const env = withSanePath({ ...(input.forApp ? { ...appProcessEnv(process.env), GIT_CONFIG_GLOBAL: devNull } : process.env), ...(input.env ?? {}) })
  if (process.platform === "win32") return env // the shims are POSIX scripts
  const { PATH } = await withCommandGuardEnv(
    {},
    { basePath: env.PATH ?? "", ...(input.guardShimDir ? { shimDir: input.guardShimDir } : {}) },
  )
  if (PATH === undefined) return env
  return { ...env, PATH, ...commandGuardCallerEnv("command-execute", input.timeoutMs / 2_000, env) }
}

/** True while the child's process group still has a member (kill 0 probes without signalling). */
function processGroupAlive(child: ChildProcess): boolean {
  const pid = child.pid
  if (pid === undefined) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * Signal the child's whole process group, falling back to the direct child.
 *
 * On POSIX we spawn `detached`, so the child leads a new process group whose
 * id equals its pid; `process.kill(-pid, sig)` signals every member — the
 * grandchildren a `bash -c "pnpm test"` fans out (pnpm → turbo → vitest) that
 * a plain `child.kill()` would SIGTERM `bash` and orphan. The negative-pid
 * form throws where there's no group to hit (Windows has no process groups;
 * ESRCH once the group is already reaped), so we fall back to killing just the
 * direct child — same behavior as before this function existed.
 */
function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid !== undefined) {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      /* fall through: no group (non-POSIX) or already gone */
    }
  }
  try {
    child.kill(signal)
  } catch {
    /* noop — the child is already gone */
  }
}

export async function runCommand(input: RunCommandInput): Promise<ExecuteResult> {
  const env = await commandEnv(input)
  return new Promise<ExecuteResult>(resolvePromise => {
    const startedAt = Date.now()
    const child = spawn(input.command, input.args, {
      cwd: input.cwd,
      shell: false,
      // Inherit user env so PATH lookups for `claude`, `gh`, etc. work —
      // merged with a sane default PATH (`withSanePath`) so a narrow
      // inherited PATH can't ENOENT common tools like `git`. See
      // `DEFAULT_PATH_DIRS`'s doc for why the inherited PATH alone isn't
      // always enough.
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // Lead a new process group on POSIX so a timeout can reap the whole
      // subtree, not just the direct child — see `killProcessGroup`. Piped
      // stdio keeps the parent attached despite `detached`, and we never
      // `unref()` the child, so its lifetime still bounds this RPC exactly as
      // before. No-op on Windows (no process groups).
      detached: process.platform !== "win32",
    })

    let stdout = ""
    let stderr = ""
    let truncated = false
    let timedOut = false

    function appendCapped(buf: string, chunk: Buffer): string {
      if (buf.length >= STREAM_BUFFER_CAP) {
        truncated = true
        return buf
      }
      const room = STREAM_BUFFER_CAP - buf.length
      const text = chunk.toString("utf8")
      if (text.length > room) {
        truncated = true
        return buf + text.slice(0, room)
      }
      return buf + text
    }
    child.stdout?.on("data", d => {
      stdout = appendCapped(stdout, d)
    })
    child.stderr?.on("data", d => {
      stderr = appendCapped(stderr, d)
    })

    if (input.stdin) {
      child.stdin?.write(input.stdin)
    }
    child.stdin?.end()

    // The SIGKILL fallbacks are cleared when the child ends: a stale kill(-pid) must never fire later.
    const killTimers = new Set<ReturnType<typeof setTimeout>>()
    const scheduleHardKill = (): void => {
      const t = setTimeout(() => {
        killTimers.delete(t)
        // The group may have emptied since the timer was set: never signal a gone (or reused) group.
        if (processGroupAlive(child)) killProcessGroup(child, "SIGKILL")
      }, 2_000)
      t.unref()
      killTimers.add(t)
    }
    const clearKillTimers = (): void => {
      for (const t of killTimers) clearTimeout(t)
      killTimers.clear()
    }
    const timer = setTimeout(() => {
      timedOut = true
      // SIGTERM the whole group first (not just the direct child — see
      // `killProcessGroup`); the close handler resolves either way.
      killProcessGroup(child, "SIGTERM")
      // Hard kill the group 2s later if it hasn't exited.
      scheduleHardKill()
    }, input.timeoutMs)
    timer.unref()

    // Abort (tool_job_cancel, session kill, aborted request): same group kill as a timeout.
    const onAbort = (): void => {
      killProcessGroup(child, "SIGTERM")
      scheduleHardKill()
    }
    if (input.signal) {
      if (input.signal.aborted) onAbort()
      else input.signal.addEventListener("abort", onAbort, { once: true })
    }

    child.on("error", err => {
      input.signal?.removeEventListener("abort", onAbort)
      clearTimeout(timer)
      clearKillTimers()
      // spawn errors (ENOENT, EACCES) become exitCode -1 with the
      // message in stderr — the JSON shape stays consistent.
      resolvePromise({
        exitCode: -1,
        signal: null,
        stdout,
        stderr: stderr + (stderr ? "\n" : "") + (err as Error).message,
        truncated,
        timedOut,
        durationMs: Date.now() - startedAt,
      })
    })
    child.on("close", (code, signal) => {
      input.signal?.removeEventListener("abort", onAbort)
      clearTimeout(timer)
      // The direct child is gone; a grandchild in its group that ignored SIGTERM must still be reaped.
      if (!processGroupAlive(child)) clearKillTimers()
      // On a timeout, tell the caller — in the human-readable stderr — exactly
      // what killed the run and where long-running work actually belongs. A
      // bare `signal:"SIGTERM-timeout"` (kept for back-compat) is opaque; this
      // names the effective cap and steers them to a persistent session.
      const timeoutNote = timedOut
        ? (stderr ? "\n" : "") +
          `[command_execute] killed after ${input.timeoutMs}ms (timeoutMs ` +
          `cap, max ${MAX_TIMEOUT_MS}). command_execute is for SHORT ` +
          `synchronous commands — for long-running work use a persistent ` +
          `session that outlives the RPC: the terminal_start / agent_start ` +
          "MCP tools, or `agentproto sessions start` on the CLI."
        : ""
      resolvePromise({
        exitCode: typeof code === "number" ? code : -1,
        signal: signal ?? (timedOut ? "SIGTERM-timeout" : null),
        stdout,
        stderr: stderr + timeoutNote,
        truncated,
        timedOut,
        durationMs: Date.now() - startedAt,
      })
    })
  })
}
