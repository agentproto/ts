import { defineToolFamilyDoc } from "./types.js"

/** Sources: `desktop-conversations.ts` (every claim below), `tool-profiles.ts` (profile). */
export const desktopToolDoc = defineToolFamilyDoc({
  family: "desktop",
  title: "Desktop conversations (Claude Desktop and Codex Desktop)",
  summary:
    "List, read, create and ask conversations owned by the local Claude Desktop (Code tab) and Codex Desktop apps.",
  whenToUse: [
    "Find an existing Claude Desktop or Codex Desktop chat and inspect its recent messages.",
    "Send a follow-up question to a Desktop conversation and wait for its answer.",
    "Start a new Codex thread through `codex exec`, or prepare a prefilled Claude Desktop draft link.",
  ],
  workflow: [
    "Call `desktop_conversation_list` (filter by `app` or `q`) to get each chat's `id` and `externalId` (`cc:<id>` or `codex:<id>`).",
    "Call `desktop_conversation_read` with `app` and `id` (or `externalId`) to read the last `tail` messages before intervening.",
    "Call `desktop_conversation_ask` to send a question and optionally wait (`waitMs`, `0` sends only). Check `delivered.via` and `reply`.",
    "To start fresh, call `desktop_conversation_create`: Codex returns `codex:<id>` and its first reply, Claude returns a draft link a human must open and send.",
  ],
  cliCommands: [],
  seeAlso: ["ap-desktop", "permissions"],
  tools: {
    desktop_conversation_list: {
      effect: "read",
      examples: [
        {
          label: "List recent Claude Desktop chats whose title matches a word",
          args: { app: "claude", q: "refactor", limit: 20 },
          outcome:
            "Returns `{ count, conversations }`, newest first; each row has `id`, `externalId` (`cc:<id>`), `title`, `cwd`, `archived`.",
        },
      ],
      returns:
        "`conversations[].id` and `conversations[].externalId` (`cc:<id>` or `codex:<id>`), accepted by `read` and `ask`.",
      pitfalls: [
        "A Claude Desktop chat that has not run a turn yet has no CLI session id and is not listed.",
        "`onlyAlive: true` checks the daemon's external session row, not whether the Desktop window is open.",
        "Codex rows come from the app's local SQLite store read through `node:sqlite` (Node 22.5 or later); when it is missing or its schema moved, Codex rows are silently empty.",
        "Not available to a session of an app.",
      ],
    },
    desktop_conversation_read: {
      effect: "read",
      examples: [
        {
          label: "Read the last 20 messages of a Claude Desktop chat",
          args: { app: "claude", id: "cc:0196a1b2-c3d4-7000-8000-000000000001", tail: 20 },
          outcome: "Returns `{ conversation, meta, totalMessages, messages }`.",
        },
      ],
      returns: "`messages` (the last `tail`, at most 200), `totalMessages` and `meta`.",
      pitfalls: [
        "An `id` the list did not return is an error; it is never guessed.",
        "A Claude chat with no recorded `cwd` cannot locate its transcript and fails.",
        "Not available to a session of an app.",
      ],
    },
    desktop_conversation_create: {
      effect: "write",
      examples: [
        {
          label: "Create a Codex thread now (read-only sandbox by default)",
          args: {
            app: "codex",
            cwd: "/path/to/repo",
            prompt: "Audit src/auth for missing null checks.",
            sandbox: "read-only",
            timeoutMs: 120000,
          },
          outcome:
            "Runs `codex exec --json`; returns `{ status: \"completed\", threadId, externalId: \"codex:<id>\", reply, note }`.",
        },
        {
          label: "Prepare a Claude Desktop draft (a human must send it)",
          args: {
            app: "claude",
            cwd: "/path/to/repo",
            prompt: "Review the diff on branch feat/billing and list any regressions.",
          },
          outcome:
            "Returns `{ status: \"draft\", url: \"claude://code/new?...\", threadId: null, externalId: null, reply: null, note }`. No conversation exists yet.",
        },
      ],
      returns:
        "Codex: `threadId`, `externalId`, `status` (`completed`, `failed` or `timeout`), `reply`. Claude: `url` with `status: \"draft\"` and null ids.",
      pitfalls: [
        "For `app: \"claude\"`, `prompt` is capped at 14000 characters (not 20000), and passing `model`, `sandbox` or `timeoutMs` is an error.",
        "For `app: \"codex\"`, `sandbox` defaults to `read-only`; `workspace-write` can write anywhere the daemon user can, it is not scoped to agentproto workspaces.",
        "A thread created through `codex exec` may not appear in the Codex Desktop sidebar, though `list`, `read` and `ask` reach it.",
        "A Codex creation that fails or times out is an error result, and the thread may still exist (`threadId`).",
        "Not available to a session of an app.",
      ],
      humanGate: {
        when: "when `app` is `claude`",
        action:
          "The human opens the returned `claude://code/new?...` link in Claude Desktop, confirms the folder, and sends the first message. Until then no `threadId` or `externalId` exists.",
      },
    },
    desktop_conversation_ask: {
      effect: "external",
      examples: [
        {
          label: "Ask a live Claude Desktop chat and wait up to 60 seconds",
          args: {
            app: "claude",
            id: "cc:0196a1b2-c3d4-7000-8000-000000000001",
            text: "Which branch did you base the migration on?",
            urgency: "next-turn",
            waitMs: 60000,
          },
          outcome:
            "Returns `{ conversation, messageId, delivered, reply }` plus `note` when no finished reply came; `reply` is null when the message was parked in the inbox.",
        },
        {
          label: "Leave an FYI note without waiting",
          args: {
            app: "claude",
            id: "cc:0196a1b2-c3d4-7000-8000-000000000001",
            text: "CI is green on the PR.",
            urgency: "fyi",
            waitMs: 0,
          },
          outcome: "Returns at once with `reply: null`; an `fyi` message never wakes the chat.",
        },
      ],
      returns:
        "`delivered.via` (live wake or `inbox`), `desktopWake` (Codex only) and `desktopWakeReason` (why the wake was `unavailable`), `reply` (assistant text or null), `note` when parked or timed out.",
      pitfalls: [
        "A reply on Claude needs `daemon.claudeSocketWake` on and a live chat process; otherwise `delivered.via` is `inbox` and `reply` stays null.",
        "On Codex only an `urgency: \"next-turn\"` message to a thread listed in `daemon.codexDesktopWakeThreadIds` starts a turn; everything else is parked.",
        "The messaging rules of `message_send` apply: a session caller must share the chat's workspace, own it, or hold a grant; on refusal run `permissions_explain`.",
        "Not available to a session of an app.",
      ],
    },
  },
})
