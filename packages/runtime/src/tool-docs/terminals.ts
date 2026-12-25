import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` (`terminal_*` handlers), `command-allowlist.ts`
 * (terminal gate), `tool-profiles.ts` (profile).
 */
export const terminalsToolDoc = defineToolFamilyDoc({
  family: "terminals",
  title: "Interactive terminals (PTY)",
  summary:
    "Start a process under a real PTY, type into it, read its screen buffer and stop it: for TUIs, shells and long-running commands.",
  whenToUse: [
    "Drive an interactive program (a TUI, a REPL, a shell) that `command_execute` cannot.",
    "Run a long command in the background and read its output later.",
  ],
  workflow: [
    "Call `terminal_start` with `argv` and `cwd` (or `workspaceSlug`); keep the session `id` (or give it a `name`).",
    "Write with `terminal_input` (`text` plus `enter: true` to submit), then read with `terminal_output` (`clean: true` for plain text).",
    "Repeat input and output as needed, then `terminal_kill` to stop it; `terminal_sessions_list` finds live terminals.",
  ],
  cliCommands: [
    {
      verb: "sessions",
      command: "agentproto sessions terminal -- bash -l",
      note: "Start and attach to a terminal from a shell.",
    },
  ],
  seeAlso: ["commands", "agent", "ap-terminal"],
  tools: {
    terminal_start: {
      effect: "external",
      examples: [
        {
          label: "A login shell in a workspace",
          args: { argv: ["bash", "-l"], cwd: "/path/to/repo", name: "build-shell", cols: 120, rows: 40 },
          outcome: "Returns the session descriptor; `build-shell` works as an alias for its id in the other terminal tools.",
        },
        {
          label: "A provider TUI billed to a named profile",
          args: { argv: ["claude"], workspaceSlug: "my-project", accessProfile: "team-primary", label: "tui-review" },
          outcome: "The TUI bills the `team-primary` profile instead of the ambient login (recognised harness argv only).",
        },
      ],
      returns: "The session descriptor: `id`, `status`, `pid`, `cwd`.",
      pitfalls: [
        "`argv[0]` goes through the same allowlist as `command_execute` by default; the workspace's `terminalGate` can be `all` (no check) or `off` (terminals refused).",
        "A provider TUI can also receive `message_send`, typed into the PTY once the TUI is idle, which can collide with what a person is typing in an attached window.",
        "`cwd` wins over `workspaceSlug`; with neither, the active workspace is used.",
        "Not available to a session of an app.",
      ],
    },
    terminal_input: {
      effect: "write",
      examples: [
        {
          label: "Type a line and submit it",
          args: { sessionId: "sess_0196a1b2", text: "ls -la", enter: true },
          outcome: "Writes the text, then a lone carriage return in a second write. Returns `{ ok, sessionId }`.",
        },
        {
          label: "Send Ctrl-C",
          args: { idOrName: "build-shell", b64: "Aw==" },
          outcome: "Writes the exact byte 0x03.",
        },
      ],
      returns: "`ok` and the resolved `sessionId`.",
      pitfalls: [
        "A `\\n` inside `text` is a line break, not a submit: add `enter: true` to submit. A TUI with paste detection treats a text block ending in CR as pasted text.",
        "Name the target with `sessionId`, `idOrName` or `slug`.",
        "Not available to a session of an app.",
      ],
    },
    terminal_output: {
      effect: "read",
      examples: [
        {
          label: "Read the screen as plain text",
          args: { sessionId: "sess_0196a1b2", clean: true },
          outcome: "Returns `{ sessionId, status, text, truncated }` for the last 4096 bytes.",
        },
        {
          label: "Read the widest window, raw",
          args: { slug: "build-shell", lastBytes: 65536 },
          outcome: "Returns `b64`, the raw bytes including ANSI escapes.",
        },
      ],
      returns: "`text` (with `clean: true`) or `b64`, plus `status` and `truncated` (true when the window was filled).",
      pitfalls: [
        "The window is the tail of a ring buffer: 4096 bytes by default, at most 65536. Earlier output is gone.",
        "Not a PTY (an agent session) is an error: use `agent_output` for those.",
      ],
    },
    terminal_kill: {
      effect: "write",
      examples: [
        {
          label: "Stop a terminal",
          args: { sessionId: "sess_0196a1b2" },
          outcome: "SIGTERM to the process; returns `{ ok, sessionId }`.",
        },
      ],
      returns: "`ok` and `sessionId`.",
    },
    terminal_sessions_list: {
      effect: "read",
      examples: [
        {
          label: "Live terminals",
          args: { onlyAlive: true },
          outcome: "Compact rows; `total`, `partial: true` and a `nextCursor` when more than 50 exist.",
        },
      ],
      returns: "Session rows and `nextCursor`. Equivalent to `session_list({ kind: 'terminal' })`.",
    },
  },
})
