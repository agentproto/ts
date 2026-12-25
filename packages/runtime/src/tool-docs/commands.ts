import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `command-tools.ts` (every claim), `command-allowlist.ts`,
 * `tool-profiles.ts` (profile).
 */
export const commandsToolDoc = defineToolFamilyDoc({
  family: "commands",
  title: "Run an allowlisted command",
  summary:
    "Run a short command on the daemon's host and get its stdout, stderr and exit code, then read earlier command results back.",
  whenToUse: [
    "Run a quick CLI (`gh`, `git`, `pnpm`) from an agent and read its output.",
    "Read back what an earlier command, or a cron `command` job, printed.",
  ],
  workflow: [
    "Call `command_execute` with `command` and `args`; read `exitCode`, `stdout`, `stderr`.",
    "Keep the returned `sessionId`: every invocation is its own `kind: command` session.",
    "Later, `command_log_tail` with that `sessionId` returns the full result; `command_list` lists the sessions.",
  ],
  cliCommands: [],
  seeAlso: ["terminals", "agent", "ap-run-command"],
  tools: {
    command_execute: {
      effect: "external",
      examples: [
        {
          label: "Run a command in a repo",
          args: { command: "git", args: ["status", "--short"], cwd: "/path/to/repo" },
          outcome: "Returns `{ exitCode, stdout, stderr, durationMs, sessionId }`.",
        },
        {
          label: "Pipe input and give it more time",
          args: { command: "jq", args: [".name"], stdin: "{\"name\":\"example\"}", timeoutMs: 120000 },
          outcome: "`stdin` is piped to the process; the command is killed after `timeoutMs`.",
        },
      ],
      returns: "`exitCode`, `stdout`, `stderr`, `durationMs`, `sessionId`, and `truncated` or `timedOut` when they apply.",
      pitfalls: [
        "Default deny: the command's basename must be in `<workspace>/.agentproto/allowed-commands.json`.",
        "No shell: `args` are passed verbatim (`shell: false`), so pipes, globs and `&&` do not work. From an app's session, the command gets only system and network variables of the daemon's environment, not its keys, and git runs without the user's global settings.",
        "Short synchronous work only: `timeoutMs` defaults to 60000 and is capped at 600000 with a hard kill. A build or a long run belongs in `terminal_start` or `agent_start`. A call that detaches still stops at `timeoutMs`.",
        "A non-zero `exitCode` is a normal result, not a tool error; check it. 75 from a heavy command (install, build, test suite) usually means the command guard found the machine busy, after up to half of `timeoutMs`: it did not run, retry later.",
        "The versioned `allowed-commands.repo.json` at the repo root is the canonical list: `scripts/agentproto/allowed-commands.mjs` derives `<workspace>/.agentproto/allowed-commands.json` from it (byte-identical, mode 0600), and a sandbox box workspace seeds that same list when its clone carries the canonical.",
      ],
    },
    command_list: {
      effect: "read",
      examples: [
        {
          label: "Recent command sessions",
          args: { limit: 20 },
          outcome: "Compact session rows (status, exit code, age) and a `nextCursor`; output stays behind `full: true`.",
        },
      ],
      returns: "Session rows and `nextCursor`. Equivalent to `session_list({ kind: 'command' })`.",
    },
    command_log_tail: {
      effect: "read",
      examples: [
        {
          label: "Read one invocation back",
          args: { sessionId: "sess_0196a1b2" },
          outcome: "The invocation's stored stdout, stderr, exit code and duration.",
        },
        {
          label: "The latest runs in one directory",
          args: { cwd: "/path/to/repo", lastN: 10 },
          outcome: "The most recent invocations spawned with that cwd, each with its `sessionId`.",
        },
      ],
      returns: "With `sessionId`: `{ entry }`. Without: `{ entries }`, a list of `{ sessionId, ... }` results (default 50, max 500) with no cursor.",
      pitfalls: ["`cwd` and `lastN` are ignored when a `sessionId` is given."],
    },
  },
})
