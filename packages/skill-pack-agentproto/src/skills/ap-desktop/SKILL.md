---
name: ap-desktop
description: "List, read, create, and ask Claude Desktop (Code tab) and Codex Desktop conversations through the agentproto daemon: desktop_conversation_list/read/create/ask. Trigger when asked to inspect a Desktop app conversation, start a Codex thread from the daemon, draft a Claude Desktop chat, or send a question to a conversation and read its reply."
---

# ap-desktop

## MCP profile: full only

`desktop_conversation_list`, `desktop_conversation_read`,
`desktop_conversation_create` and `desktop_conversation_ask` exist only on the
daemon's `full` MCP profile. In a session narrowed to `core`, `orchestrator`,
`apps` or `admin` they are not in `tools/list` at all, so a call fails before
reaching the daemon. If a Desktop tool is "missing", check the profile of the
connection that is asking.

Everything here reads the apps' own local stores or talks to them through the
daemon; nothing writes to a Claude or Codex data store directly.

## List: find a conversation

```json
{"tool": "desktop_conversation_list", "args": {"app": "claude", "q": "release checklist", "limit": 20}}
```

```json
{"tool": "desktop_conversation_list", "args": {"onlyAlive": true, "includeArchived": false}}
```

- `app` is `claude` or `codex`; omit it for both. `q` matches the title,
  case-insensitively. `limit` defaults to 50 (min 1, max 500). Archived chats
  are hidden unless `includeArchived` is true.
- Rows are newest first by last activity. Each row carries `app`, `id`, the
  `externalId` the chat uses when it calls the daemon (`cc:<id>` or
  `codex:<id>`), `title`, `cwd`, `lastActivityMs` and `archived`. This `id`
  (or `externalId`) is what `read` and `ask` take.
- `onlyAlive` keeps chats that have a live agentproto `external` session. It
  does not check whether a Desktop window is open.
- A Claude chat that has not run a turn yet has no CLI session, so it is not
  listed (nothing to address or read).
- The Codex half reads `~/.codex/state_5.sqlite` through `node:sqlite`, which
  needs Node 22.5 or newer; on an older Node the Codex rows are simply empty,
  without an error, and the Claude rows still come back.

## Read: get the transcript

```json
{"tool": "desktop_conversation_read", "args": {"app": "codex", "id": "codex:<id>", "tail": 30}}
```

- `app` is required. `id` accepts the row's `id` or its `externalId`.
  `tail` keeps only the last N messages, default 20 (min 1, max 200).
- Returns `conversation`, `meta`, `totalMessages` and the trimmed `messages`.
- `id` is resolved against every conversation including archived ones (the
  read does not apply the list's default archived filter), so an archived
  chat stays readable by id even though a default list hides it. An id that
  matches no conversation at all is an error, never a guess.

## Create: two modes

### Codex: a real thread, run now

```json
{"tool": "desktop_conversation_create", "args": {"app": "codex", "cwd": "/path/to/repo", "prompt": "Summarize the open TODOs in this repo.", "sandbox": "read-only"}}
```

```json
{"tool": "desktop_conversation_create", "args": {"app": "codex", "cwd": "/path/to/repo", "prompt": "Fix the failing test in src/parser.test.ts.", "sandbox": "workspace-write", "model": "gpt-5.6-terra", "timeoutMs": 300000}}
```

- Runs `codex exec` with the prompt in `cwd` and returns `threadId`,
  `externalId` (`codex:<id>`), `status` (`completed` / `failed` / `timeout`),
  `reply` and `note`. A failed or timed-out first turn is an error result.
- `app` `codex` requires an absolute `cwd` that is an existing directory.
  `prompt` is at most 20,000 characters. `sandbox` defaults to `read-only`;
  `workspace-write` is not scoped to agentproto workspaces and can write
  anywhere the daemon user can. `timeoutMs` defaults to 120,000 (min 1,000,
  max 600,000). `model` is optional and only for Codex.
- The thread is stored as a `codex exec` thread: the Desktop sidebar may not
  show it, but `desktop_conversation_list` / `read` / `ask` can reach it.
  The creating session is recorded as the thread's owner, so its later `ask`
  passes the messaging ACL.

### Claude Desktop: a draft link, then a human sends

```json
{"tool": "desktop_conversation_create", "args": {"app": "claude", "cwd": "/path/to/repo", "prompt": "Draft a migration plan for the billing module."}}
```

- For `app` `claude` this does not create anything: it returns
  `{ "status": "draft", "url": "claude://code/new?...", "threadId": null,
  "externalId": null, "reply": null }`. Before a human sends the first message
  there is no `threadId` and no `externalId` to address.
- Human gesture: open `url` in Claude Desktop, confirm the folder (`cwd`), and
  send the first message. Only then does the chat exist in the list.
- `cwd` must be an absolute path. `prompt` is capped at 14,000 characters for
  Claude links (the schema's 20,000 ceiling still applies). `model`,
  `sandbox` and `timeoutMs` are Codex-only and are refused for Claude.

## Ask: send a turn and read its reply

```json
{"tool": "desktop_conversation_ask", "args": {"app": "claude", "id": "cc:<id>", "text": "What did you decide about the cache layer?", "urgency": "next-turn", "waitMs": 60000}}
```

- `text` is at most 20,000 characters. `urgency` is `fyi`, `next-turn`
  (default) or `steer`; it is never `interrupt`. `waitMs` defaults to 60,000
  (max 300,000); `0` sends only and returns at once.
- Returns `messageId`, `delivered`, an optional `desktopWake`, `reply` (the
  assistant text produced after the send, or null) and a `note` explaining a
  null reply.
- Delivery is a direct wake over the chat's Claude Code socket when
  `daemon.claudeSocketWake` is on and the chat is alive; otherwise the message
  is parked in the chat's inbox and read at its next hook poll.
  `delivered.via` says which happened (`inbox` means parked), and a parked
  message normally yields no reply inside `waitMs`, which the `note` states.
- Codex: only a `next-turn` message to a thread listed in
  `daemon.codexDesktopWakeThreadIds` starts a turn. Otherwise the message is
  parked and `desktopWake` (`accepted` / `unavailable` / `busy` / `uncertain`)
  explains why.
- Permissions are those of `message_send`: a session caller must share the
  chat's workspace, or hold a grant or peer group that allows it. On a refusal
  (e.g. `forbidden_recipient`) run `permissions_explain` for the exact rule
  rather than retrying, and never echo a credential.

## Gotchas

- The four tools are `full`-profile only; nothing else here changes that.
- `desktop_conversation_list` shows chats that never called agentproto, but
  only those with an addressable session: a Claude chat with no turn yet is
  absent, and an archived chat needs `includeArchived`.
- `id` is the app's own conversation id; `externalId` is its daemon address
  (`cc:<id>` / `codex:<id>`). Both are accepted by `read` and `ask`.
- A Claude draft is not a conversation until a human opens the link and sends;
  do not loop waiting for a `threadId` that will not appear.
- `codex exec` threads may be invisible in the Desktop sidebar even though the
  daemon can list, read and ask them.
- `workspace-write` on Codex creation is broad: it can write anywhere the
  daemon user can, not only inside `cwd`.

## Pointers

- agentproto — daemon overview and MCP profiles.
- ap-spawn-agent — daemon-owned agent sessions (different from Desktop
  conversations).
- ap-transmit — outbound messages to chat providers.
