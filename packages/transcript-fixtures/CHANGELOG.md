# @agentproto/transcript-fixtures

## 0.5.4

### Patch Changes

- a7a099e: A turn or message received over HTTP or MCP is attributed to the human only on a proven request: an operator or paired-device proof, or a session link obtained with the owner key. A session token attests the sending session; anything else is shown as unknown origin (new `unknown` relation and prompt source), and does not count as the operator where an operator is required. A message or prompt from a human established by device or account says so (`via`) in the envelope the agent reads and on the recorded prompt. A tool call made for a job is attributed to the session that created it, else unknown. Content blocks, a session prompting itself, and text that starts with `/` without being an advertised command carry the sender envelope. `via` is for display only and changes no permission decision. `POST /sessions/:id/messages` applies the session ACL to a token-proven sender. A job records at creation whether the operator was proven and carries that proof to its calls, so a job without a proven operator identity is not treated as the daemon for reserved compaction; a chat link from one of the owner's Telegram accounts and bots is the owner. Refused compaction prompts and structured answers answer HTTP 403 with a clear sentence. The VS Code extension presents the operator proof on its prompt and MCP calls.

## 0.5.3

### Patch Changes

- 6e928da: Move the runtime transcript and conversation modules into `transcripts/` and `conversations/` folders; imports updated, no behaviour change.

## 0.5.2

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.5.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.5.0

### Minor Changes

- 221360d: `session-message-sent` transcript records now carry the message body (`text`, bounded to 4000 chars, with `textTruncated: true` when cut). A viewer can show what a session sent without reading the recipient's transcript, which a desktop chat (`cc:`/`codex:`) or a scoped Telegram link cannot offer. Records written before this have no `text`.

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

## 0.4.1

### Patch Changes

- 88087a1: Add an opt-in `claude-socket` wake adapter for external Claude Code sessions. When `daemon.claudeSocketWake` is true, a level 2 or higher message (next-turn, steer) to a `cc:<session_id>` row is delivered directly to the idle Claude Code process over its per-session unix socket, using the two-frame auth/user wire protocol; the message is consumed rather than also parked in the inbox, so a later Stop/UserPromptSubmit hook cannot re-inject it. Level 1 (fyi), `bypassPermissions` targets, and missing, non-socket, or foreign-owned registration/socket/key all fall back to the existing inbox delivery and report the reason on the send result. The `Notification` hook now refreshes the external row's liveness (POST /sessions/:id/touch), and `hook install` registers it alongside the existing inbox hooks.

## 0.4.0

### Minor Changes

- e45c909: The session message envelope now carries `from.relation: "granted"` (no tree edge, an allowance or grant admitted the send) instead of `"peer"`, plus `from.agentSlug` (the sender's AIP-42 agent); `from.role` stays one more release, deprecated.
  `"peer"` stays in the relation unions as a deprecated member (never produced): stored records are read as `granted`, exported records keep the historical value. The transcript exporter does not carry `from.agentSlug` (like `from.role`/`adapter`); it stays on the live/stored envelope. `@agentproto/sentinel` mirrors both changes, so it is a minor bump.

## 0.3.2

### Patch Changes

- 1620b03: Messaging can now cross workspace boundaries: `defaults.messaging.peerGroups` links groups of workspace slugs so `message_send` / `message_reply` (and the HTTP typed-message route) may reach a session in a peer workspace without a tree edge, independent of `defaults.messaging.allowSameWorkspace`. The ACL decision is centralized in `resolveMessageAcl` and shared by both the MCP tools and `POST /sessions/:id/messages`; `transcript-fixtures` now accepts the `peer` relation in raw session-message envelopes.
- 1620b03: The raw `session-message` envelope type now allows `relation: "peer"` (a message between two sessions of the same workspace or peer group, written by the daemon's transcript writer).

## 0.3.1

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.

## 0.3.0

### Minor Changes

- ea5e30d: Add typed SessionMessage envelope + session-message transcript record for inter-session reports

### Patch Changes

- 65777ee: Keep the reported context window sticky: a cost-bearing usage_update's size is authoritative and no longer downgraded by later inferred frames (claude-agent-acp guesses 200k for 1M models until its first result). The daemon seeds the window from the model catalog at spawn, carries the adapter's `_claude/model` and `sizeInferred` on usage_update events, records `reportedSize` when it corrects a size, and treats a trailing `[1m]` lane hint (`claude-opus-5-5[1m]`) as an explicit window choice — not part of model identity for pricing/alias lookups.

## 0.2.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.2.0

### Minor Changes

- ec4fda5: Add canonical RAW daemon-transcript fixtures package for anti-drift conformity testing.
- 8900417: Add support for `usage_update` and `usage_snapshot` transcript record kinds as known no-ops. These high-frequency cost/context bookkeeping records were previously falling through to the unknown-kind error path. Fixes spurious error chunks and console logging on every turn against a live daemon.
