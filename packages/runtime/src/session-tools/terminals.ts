import { resolveTerminalAccess } from "../terminal-access.js"
import { z } from "zod"
import type { SessionDescriptor } from "../sessions/types.js"
import { applyBracketedPasteWrap } from "../sessions/terminal-output.js"
import { collectSubtree, stripAnsi } from "../agent-tools.js"
import { loadWorkspacesConfig, findWorkspace, findWorkspaceByPath, getActiveWorkspace } from "../config/workspaces-config.js"
import { basename, join } from "node:path"
import { ALLOWLIST_REL, TERMINAL_GATE_ENV, isCommandAllowed, loadAllowlistEntries, loadTerminalGateMode } from "../command-allowlist.js"
import { sessionRefSchema } from "../sessions/ref.js"
import { publicSessionDescriptor } from "../sessions/descriptor-public.js"
import type { SessionToolsContext } from "./context.js"
import { mcpBool, ptyNotConfigured, resolveSessionDesc, sessionRefQuery } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerTerminalsTools(ctx: SessionToolsContext): void {
  const { server, registry, workspace, callerScope, resolveAgentAdapter, ptyEnabled } = ctx
  server.tool(
    "session_reorder_pinned",
    "Manually reorder pinned sessions. `ids` is the desired order — each " +
      "listed session is assigned its position (0..n-1) in that order; every " +
      "other pinned session keeps its relative order and follows. Every id " +
      "must exist and be pinned. Persists across daemon restarts. Pure " +
      "sort/display state — does NOT touch the running agent, keepAlive, " +
      "or the idle-reaper.",
    {
      ids: z
        .array(z.string().min(1))
        .min(1)
        .describe("Session ids in the desired pinned order — from `session_list`."),
    },
    async input => {
      const resolved = input.ids.map(idOrName => registry.findByIdOrName(idOrName))
      for (let i = 0; i < input.ids.length; i++) {
        if (!resolved[i]) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: `no session "${input.ids[i]}" found` }),
              },
            ],
            isError: true,
          }
        }
      }
      const descs = resolved as SessionDescriptor[]
      // Subtree scoping (WP4): a scoped orchestrator may only reorder when
      // ALL the listed sessions are in its (transitive) subtree.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        const outOfScope = descs.find(desc => !subtree.has(desc.id))
        if (outOfScope) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_reorder_pinned: session "${outOfScope.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only reorder sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: outOfScope.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const reordered = registry.reorderPinned(descs.map(desc => desc.id))
        return {
          content: [{ type: "text", text: JSON.stringify(reordered.map(publicSessionDescriptor)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_reorder_pinned: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  server.tool(
    "session_artifact_add",
    "Materialize a durable artifact (document, image, pdf, html, presentation, " +
      "site, or generic file) into this session's artifact store — the thing " +
      "that shows as an inline card in the conversation and lists in the " +
      "session's 'Artifacts' section, kept across restarts (unlike a plain " +
      "chat attachment). Pass EITHER `bytes` (base64, for content the agent " +
      "produced in-memory) OR `sourcePath` (an absolute path to an existing " +
      "file, or a directory for a `kind: \"site\"` — e.g. a canvakit export; " +
      "it must sit inside a directory configured in `sessions.artifactAllowedDirs`). " +
      "Re-adding the same `key` with different content records a new version; " +
      "re-adding identical bytes is a no-op (content-addressed dedup).",
    {
      ...sessionRefSchema(z),
      key: z
        .string()
        .optional()
        .describe(
          "Stable id to version under. Omit to derive one from `name`, else the " +
            "content hash — pass an explicit key when you intend to re-add a " +
            "later version of the same artifact.",
        ),
      kind: z
        .enum(["image", "document", "pdf", "html", "presentation", "site", "file"])
        .optional()
        .describe("Defaults to an inference from `mimeType`/`name`/`sourcePath`."),
      label: z.string().optional().describe("Display label for the inline card / Artifacts section."),
      sourceRef: z
        .string()
        .optional()
        .describe("Free-form provenance, e.g. 'workflow-run:<runId>/<key>' or 'canvakit:<exportPath>'."),
      bytes: z.string().optional().describe("Inline content, base64-encoded. Mutually exclusive with `sourcePath`."),
      name: z.string().optional().describe("Display name — also the default `key`/extension source."),
      mimeType: z.string().optional().describe("Content type, when known."),
      sourcePath: z
        .string()
        .optional()
        .describe(
          "Absolute path to an existing file or directory to copy in; it must " +
            "sit inside a directory configured in `sessions.artifactAllowedDirs`. " +
            "A directory implies `kind: \"site\"` unless overridden. " +
            "Mutually exclusive with `bytes`.",
        ),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) }],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_artifact_add: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only touch sessions it (transitively) spawned.",
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const record = registry.addSessionArtifact(prev.id, {
          ...(input.key ? { key: input.key } : {}),
          ...(input.kind ? { kind: input.kind } : {}),
          ...(input.label ? { label: input.label } : {}),
          createdBy: "agent",
          ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
          ...(input.bytes ? { bytes: input.bytes } : {}),
          ...(input.name ? { name: input.name } : {}),
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
          ...(input.sourcePath ? { sourcePath: input.sourcePath } : {}),
        })
        return { content: [{ type: "text", text: JSON.stringify(record) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `session_artifact_add: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "session_artifact_list",
    "List every artifact in this session's store — each key's current label/" +
      "kind/pin plus its full version history. Empty array for a session with " +
      "none yet.",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) }],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_artifact_list: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only touch sessions it (transitively) spawned.",
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const records = registry.listSessionArtifacts(prev.id)
      return { content: [{ type: "text", text: JSON.stringify({ artifacts: records }) }] }
    },
  )

  server.tool(
    "session_artifact_get",
    "Fetch one artifact version's metadata plus its bounded file content — " +
      "capped, a larger file still resolves (`truncated: true`) with its " +
      "first bytes. A `kind: \"site\"` version returns metadata only (no " +
      "`content`); browse it via `GET /sessions/:id/artifacts/:key/raw/...` " +
      "instead.",
    {
      ...sessionRefSchema(z),
      key: z.string().min(1).describe("Artifact key, from `session_artifact_list`."),
      version: z.number().int().positive().optional().describe("Defaults to the latest version."),
      maxBytes: z.number().int().positive().optional().describe("Content cap in bytes. Defaults to 512 KiB."),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) }],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_artifact_get: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only touch sessions it (transitively) spawned.",
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const result = registry.getSessionArtifact(prev.id, input.key, {
        ...(input.version !== undefined ? { version: input.version } : {}),
        ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      })
      if (!result) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no artifact "${input.key}" found` }) }],
          isError: true,
        }
      }
      const isText =
        result.version.contentType?.startsWith("text/") ||
        result.version.contentType === "application/json" ||
        result.version.contentType === "text/html"
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              record: result.record,
              version: result.version,
              truncated: result.truncated,
              ...(result.content
                ? isText
                  ? { text: result.content.toString("utf8") }
                  : { base64: result.content.toString("base64") }
                : {}),
            }),
          },
        ],
      }
    },
  )

  server.tool(
    "session_artifact_pin",
    "Set or clear an artifact's pin — a pinned artifact surfaces in the " +
      "session's derived outcome (the ended block) as a `type: \"file\"` ref, " +
      "in addition to always listing in `session_artifact_list`.",
    {
      ...sessionRefSchema(z),
      key: z.string().min(1).describe("Artifact key, from `session_artifact_list`."),
      pinned: mcpBool.describe("true to pin, false to unpin."),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) }],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_artifact_pin: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only touch sessions it (transitively) spawned.",
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const record = registry.setArtifactPinned(prev.id, input.key, input.pinned)
      if (!record) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no artifact "${input.key}" found` }) }],
          isError: true,
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(record) }] }
    },
  )

  server.tool(
    "terminal_start",
    "Spawn a process under a real PTY (node-pty) on the host. Bytes (including " +
      "ANSI escapes, alt-screen sequences) flow through the daemon's byte ring " +
      "buffer; subscribers attach via the WS at /sessions/:id/pty. Use for " +
      "interactive TUIs (claude, vim, htop) or to orchestrate shells from another " +
      "agent. A provider TUI (claude, codex, opencode, hermes, …) can also receive message_send: the message is typed into the PTY as keyboard input once the TUI is idle, so it can collide with a prompt a person is composing in an attached window. Plain shells are never addressable. Returns the session descriptor.",
    {
      argv: z
        .array(z.string())
        .min(1)
        .describe(
          "Argv array. First element is the binary, rest are arguments. " +
            "e.g. ['claude'] or ['bash', '-l']."
        ),
      workspaceSlug: z
        .string()
        .optional()
        .describe(
          "Workspace slug from `agentproto workspace list`. Resolves cwd. Omit " +
            "to use `cwd` explicitly or the active workspace."
        ),
      cwd: z
        .string()
        .optional()
        .describe("Absolute cwd. Wins over workspaceSlug when both set."),
      cols: z.number().int().min(1).max(500).optional().describe("Initial cols. Default 80."),
      rows: z.number().int().min(1).max(200).optional().describe("Initial rows. Default 24."),
      name: z
        .string()
        .optional()
        .describe(
          "User-friendly slug. Becomes an alias for the session id in " +
            "subsequent tool calls (read/write/kill accept either)."
        ),
      label: z
        .string()
        .optional()
        .describe(
          "Free-text label surfaced in agent_sessions_list and the UI."
        ),
      accessProfile: z
        .string()
        .optional()
        .describe(
          "Named auth profile (e.g. 'claude-team') this provider TUI bills " +
            "instead of the daemon's ambient login. Only for a recognised harness " +
            "argv (claude, codex, opencode, …); refused when it cannot be resolved."
        ),
    },
    async input => {
      if (!ptyEnabled) return ptyNotConfigured("terminal_start")
      // ── terminal gate (same allowlist as command_execute) ─────────
      // `command_execute` refuses anything outside the workspace
      // allowlist; without this check `terminal_start` spawns arbitrary
      // argv under a PTY and the gate is decorative — anyone refused by
      // one tool just uses the other. Resolve the mode per workspace:
      //   "allowlist" (shipped default) — argv[0] must pass the SAME
      //     allowlist check `command_execute` applies;
      //   "all" — no check (a deliberate operator decision);
      //   "off" — refused outright. NOTE: off means the door is CLOSED,
      //     not that the gate is disabled.
      const gateMode = await loadTerminalGateMode(workspace)
      if (gateMode === "off") {
        return {
          content: [
            {
              type: "text",
              text:
                "terminal_start is disabled for this workspace by its " +
                'terminal gate ("terminalGate": "off"). To re-enable ' +
                'terminals, set "terminalGate": "allowlist" or "all" in ' +
                `${join(workspace, ALLOWLIST_REL)}.`,
            },
          ],
          isError: true,
        }
      }
      if (gateMode === "allowlist") {
        const allowlistEntries = await loadAllowlistEntries(workspace)
        // noUncheckedIndexedAccess: argv is min(1)-validated, but fall back
        // to "" (which matches no entry) rather than failing open.
        const baseName = basename(input.argv[0] ?? "")
        if (!isCommandAllowed(allowlistEntries, baseName, input.argv.slice(1))) {
          const allowedBasenames =
            [...new Set(allowlistEntries.map(e => e.command))].sort().join(", ") ||
            "(empty)"
          return {
            content: [
              {
                type: "text",
                text:
                  `terminal_start: command '${baseName}' is not in the ` +
                  `allowlist (the same one command_execute is gated by). ` +
                  `Add it to ${join(workspace, ALLOWLIST_REL)} under ` +
                  `"commands": [...]. Currently allowed: ${allowedBasenames}. ` +
                  `To run any command from terminals in this workspace, set ` +
                  `"terminalGate": "all" in that file, or globally set the ` +
                  `${TERMINAL_GATE_ENV}=all environment variable.`,
              },
            ],
            isError: true,
          }
        }
      }
      let cwd = input.cwd
      let resolvedSlug = input.workspaceSlug ?? "default"
      if (!cwd) {
        try {
          const config = await loadWorkspacesConfig()
          const ws = input.workspaceSlug
            ? findWorkspace(config, input.workspaceSlug)
            : getActiveWorkspace(config)
          if (ws) {
            cwd = ws.path
            resolvedSlug = ws.slug
          }
        } catch {
          // fall through to error
        }
      } else if (!input.workspaceSlug) {
        // cwd given but no explicit slug — reverse-map it, exactly as
        // spawnAgentSession does (session-spawn.ts). Without this the session
        // lands in "default" even when its cwd sits inside a registered
        // workspace, so it can never be grouped or filtered by project.
        try {
          const config = await loadWorkspacesConfig()
          const ws = findWorkspaceByPath(config, cwd)
          if (ws) resolvedSlug = ws.slug
        } catch {
          // no registry readable — keep "default"
        }
      }
      if (!cwd) {
        return {
          content: [
            {
              type: "text",
              text:
                "terminal_start: no cwd resolvable. Pass `cwd` explicitly " +
                "or `workspaceSlug` matching `agentproto workspace list`.",
            },
          ],
          isError: true,
        }
      }
      let access: Awaited<ReturnType<typeof resolveTerminalAccess>> | undefined
      if (input.accessProfile) {
        if (!resolveAgentAdapter) {
          return {
            content: [{ type: "text", text: "terminal_start: accessProfile needs an adapter resolver; none is configured." }],
            isError: true,
          }
        }
        access = await resolveTerminalAccess({
          argv: input.argv,
          profileRef: input.accessProfile,
          resolveAgentAdapter,
        })
        if (!access.ok) {
          return {
            content: [{ type: "text", text: `terminal_start: ${access.message}` }],
            isError: true,
          }
        }
      }
      try {
        const desc = registry.spawnPty({
          argv: input.argv,
          cwd,
          workspaceSlug: resolvedSlug,
          cols: input.cols ?? 80,
          rows: input.rows ?? 24,
          ...(access?.ok
            ? { env: access.env, unsetEnv: access.unsetEnv, accessProfile: access.echo }
            : {}),
          ...(input.name ? { name: input.name } : {}),
          ...(input.label ? { label: input.label } : {}),
          // Parent attribution + depth (orchestrator WP4) — same rule as
          // `agent_start` (session-spawn.ts): a spawn through a scoped
          // sub-gateway is attributed to the owning orchestrator so
          // `session_tree` shows the PTY as its child. Depth caps and
          // child quotas stay agent_start-only for now.
          ...(callerScope?.ownerSessionId
            ? {
                parentSessionId: callerScope.ownerSessionId,
                depth: callerScope.depth + 1,
              }
            : {}),
        })
        const warnings = access?.ok && access.warning !== undefined ? { warnings: [access.warning] } : {}
        return {
          content: [{ type: "text", text: JSON.stringify({ ...publicSessionDescriptor(desc), ...warnings }) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `terminal_start: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  server.tool(
    "terminal_input",
    "Send keystrokes to a PTY session's stdin. `text`/`b64` are CONTENT written " +
      "verbatim (a `\\n` inside `text` is a real line break in the composer). " +
      "`enter: true` presses Enter as an ISOLATED keystroke: the content is " +
      "written first, then a lone carriage return (\\r) is written in a SECOND, " +
      "separate write. This matters for TUIs that do paste-detection (Claude " +
      "Code in bracketed-paste mode): a text block ending in CR arrives as a " +
      "multi-line PASTE (the CR becomes a newline, no submit), whereas a CR " +
      "arriving on its own is seen as the Enter key → reliable submit. Use " +
      "`b64` to send exact control bytes (CR, arrows, Esc, Ctrl-*) that JSON " +
      "can't carry cleanly.",
    {
      ...sessionRefSchema(z),
      text: z
        .string()
        .optional()
        .describe(
          "Content to write. Sent as-is to the PTY's stdin; a `\\n` here is a " +
            "real line break (not a submit)."
        ),
      enter: z
        .boolean()
        .optional()
        .describe(
          "Press Enter as an isolated keystroke: writes a lone carriage " +
            "return (\\r) in a separate write AFTER any content, so paste-" +
            "detecting TUIs (e.g. Claude Code) submit reliably instead of " +
            "treating the trailing CR as a pasted newline."
        ),
      b64: z
        .string()
        .optional()
        .describe(
          "Base64-encoded exact bytes to send instead of/around `text` (for " +
            "control keys: CR, arrows, Esc, Ctrl-*). Decoded as latin1 (1-to-1 " +
            "byte mapping) and written verbatim. Intended for ASCII control " +
            "keys; binary bytes >0x7f may not transit unchanged."
        ),
    },
    async input => {
      if (!ptyEnabled) return ptyNotConfigured("terminal_input")
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: `terminal_input: no session "${sessionRefQuery(input)}"`,
            },
          ],
          isError: true,
        }
      }
      if (input.b64 === undefined && input.text === undefined && !input.enter) {
        return {
          content: [
            {
              type: "text",
              text: "terminal_input: provide at least one of `text`, `b64`, or `enter`.",
            },
          ],
          isError: true,
        }
      }
      const content =
        input.b64 !== undefined
          ? Buffer.from(input.b64, "base64").toString("latin1")
          : (input.text ?? "")
      // Enter is sent as an ISOLATED write so paste-detecting TUIs treat the
      // CR as the Enter key (submit) rather than a trailing pasted newline.
      // See the tool description for the paste-detection rationale.
      //
      // Multi-line `content` gets wrapped in the bracketed-paste markers
      // (`\x1b[200~`…`\x1b[201~`) when the session's PTY has last announced
      // paste mode ON (`\x1b[?2004h`) — otherwise a paste-detecting TUI's
      // readline interprets each embedded `\n` as an Enter keystroke and
      // re-echoes/garbles the input. `applyBracketedPasteWrap` treats an
      // unseen/`"unknown"` mode the same as off, so sessions that never
      // toggle bracketed paste see byte-identical behavior to before. This
      // is the SAME helper used by the HTTP `terminal/input` route and the
      // PTY WebSocket `input` frame — see sessions.ts's doc.
      let ok = true
      if (content.length > 0) {
        const toWrite = applyBracketedPasteWrap(registry, desc.id, content)
        ok = registry.writeTerminalInput(desc.id, toWrite) && ok
      }
      if (input.enter) {
        ok = registry.writeTerminalInput(desc.id, "\r") && ok
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok, sessionId: desc.id }),
          },
        ],
        ...(ok ? {} : { isError: true as const }),
      }
    }
  )

  server.tool(
    "terminal_output",
    "Snapshot the recent byte buffer of a PTY session. Returns base64-encoded " +
      "bytes (the buffer is RAW including ANSI escapes) by default; pass " +
      "`clean: true` for ANSI-stripped plain text instead. Capped at the " +
      "last 4096 bytes of the ring by default — pass `lastBytes` explicitly " +
      "(up to 64 KiB) to widen the window. When a window is applied the " +
      "result carries a `truncated` flag (true when the window was filled to " +
      "capacity).",
    {
      ...sessionRefSchema(z),
      lastBytes: z
        .number()
        .int()
        .min(1)
        .max(64 * 1024)
        .optional()
        .describe(
          "Max bytes from the tail. Default 4096; the full ~64 KiB ring " +
            "remains reachable by passing `lastBytes: 65536` explicitly."
        ),
      clean: mcpBool
        .optional()
        .describe(
          "Strip ANSI codes, returning human-readable text (as `text` " +
            "instead of `b64`). Default false = raw base64."
        ),
    },
    async input => {
      if (!ptyEnabled) return ptyNotConfigured("terminal_output")
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: `terminal_output: no session "${sessionRefQuery(input)}"`,
            },
          ],
          isError: true,
        }
      }
      // PR-10: the read window defaults to the last 4096 bytes when
      // `lastBytes` is omitted; an explicit `lastBytes` (up to 64 KiB)
      // keeps today's wider-window behaviour.
      const windowBytes = input.lastBytes ?? 4096
      const buf = registry.readTerminalOutput(
        desc.id,
        windowBytes,
      )
      if (!buf) {
        return {
          content: [
            {
              type: "text",
              text: `terminal_output: session "${desc.id}" is not a PTY`,
            },
          ],
          isError: true,
        }
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                sessionId: desc.id,
                status: desc.status,
                currentPhase: desc.currentPhase,
                toolCallsThisTurn: desc.toolCallsThisTurn,
                ...(desc.secondsSinceLastActivity !== undefined
                  ? { secondsSinceLastActivity: desc.secondsSinceLastActivity }
                  : {}),
                bytes: buf.byteLength,
                truncated: buf.byteLength >= windowBytes,
                ...(input.clean
                  ? { text: stripAnsi(buf.toString("utf8")) }
                  : { b64: buf.toString("base64") }),
              },
              null,
              2,
            ),
          },
        ],
      }
    }
  )

  server.tool(
    "terminal_kill",
    "SIGTERM a PTY session and drop it from the alive set. Same effect as " +
      "`agent_kill` for the PTY family — separate name so it's obvious " +
      "what's being stopped.",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      if (!ptyEnabled) return ptyNotConfigured("terminal_kill")
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: `terminal_kill: no session "${sessionRefQuery(input)}"`,
            },
          ],
          isError: true,
        }
      }
      const ok = registry.kill(desc.id)
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok, sessionId: desc.id }),
          },
        ],
      }
    }
  )
}
