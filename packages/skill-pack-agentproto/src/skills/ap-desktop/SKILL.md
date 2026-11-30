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

## Tools

<!-- tools:desktop -->

## Task: ask a Desktop chat a question and read the answer

1. List with `app` and `q`; note the row's `externalId`.
2. Read the last messages first, so the question does not repeat what the chat
   already said.
3. Ask with `urgency: "next-turn"` and a `waitMs` that fits the work. Check
   `delivered.via`: `inbox` means the message is parked and no reply will come
   inside `waitMs`; do not loop on it.
4. To start a new conversation instead, create it: a Codex thread runs now,
   a Claude draft needs a human to open the link and send.

## Gotchas

- `id` is the app's own conversation id; `externalId` is its daemon address
  (`cc:<id>` / `codex:<id>`). Both are accepted by `read` and `ask`.
- A Claude draft is not a conversation until a human opens the link and sends;
  do not loop waiting for a `threadId` that will not appear.
- On a messaging refusal (e.g. `forbidden_recipient`) run `permissions_explain`
  for the exact rule rather than retrying, and never echo a credential.

## Pointers

- agentproto: daemon overview and MCP profiles.
- ap-spawn-agent: daemon-owned agent sessions (different from Desktop
  conversations).
- ap-transmit: outbound messages to chat providers.
