# AIP-7 and the runtime approval request

The runtime implements AIP-7's `approval-request`, accepted in
agentproto/agentproto#47. An `ApprovalRequest` pins an exact payload behind a
human decision: an approve writes an AIP-7 `signature` on the pinned payload
and appends a hash-chained audit event, while a deny appends an audit event
with no signature. Only declared human channels (`web_click`, `ui_card`,
`telegram`) can decide a request; no model-callable tool can flip it.

See AIP-7 at https://agentproto.dev/docs/aip-7 and the implementation under
`packages/runtime/src/approvals/`.

## Bureau recipe writes

An imported MCP that is a Bureau server (`subsession: "aip-59"`) can refuse a
gated recipe write with the error `browser:approval_required` and
`deviceDecision: true`. The daemon's `approvals/bureau-bridge.ts` turns that
error into an approval of kind `bureau.recipe-write`:

1. The agent's tool result keeps Bureau's error and gains `approvalId` plus
   `waitWith: "approval_wait"`, and the result carries
   `_meta.ui.resourceUri: "ui://agentproto/approval/<approvalId>"` so an MCP
   Apps host renders the standard Approve / Deny card on the tool call.
2. The agent blocks on `approval_wait`. Nothing it can call decides the
   approval; only a human channel does.
3. When a human decides, the daemon posts the decision to Bureau's
   `POST /pair/approvals/<requestId>` with its device credential (never a
   sub-session token). Bureau signs its own approval.
4. The agent retries the Bureau tool with `approvalId: <Bureau requestId>`.

The `web_click` channel (the fallback card in a composer dock, decided through
`POST /approvals/:id/decision`) is enabled only when the operator sets
`approvals.webOrigins` in the daemon config. The `ui_card` channel always
works and needs no origin configuration.

## The session an approval is asked for (`originSessionId`)

A record carries `originSessionId`, the session the approval is asked for, so
a decision page can lead the human back to that conversation. It is set two
ways:

- A session that calls `approval_request` gets its own id, always. The tool
  has no such argument, and the engine ignores one for a session requester,
  so a model can not name another session.
- A producer (an app) calling `POST /approvals` for a session that called one
  of its tools passes `originSessionId` in the body. It must look like a
  session id (a daemon `sess_…` id or an external caller's row such as
  `cc:<id>`: up to 128 letters, digits, `_`, `.`, `:` or `-`, starting with a
  letter or digit), otherwise the request is refused with
  `400 invalid_origin_session`; an id the daemon's sessions registry does
  not hold is refused with `400 unknown_origin_session` (an ended session
  still in the registry counts as known, one the registry dropped does
  not).

The field never changes `requestedBy`: an HTTP request stays
`{ operator: true }`, and only that requester may consume or cancel it. It is
returned as is by `GET /approvals/:id` (an approval link included),
`approval_get`, and the approval card lists, and becomes the REACH message's
`source.sessionId`. Records written before it existed have no such field.

The daemon also freezes the origin chain of that session on the record, as
`origin`, resolved from its sessions registry at request time (never from the
request body, so a producer can not forge it):

- `parentSessionId`: the session's direct parent;
- `rootSessionId`: the top of its lineage, when that is not the session
  itself;
- `workflow: { id, runId }`: the workflow run whose step session it is, or
  descends from (the `meta.workflowId` / `meta.workflowRunId` step sessions
  carry);
- `cron: { id }`: the cron job that spawned it, or an ancestor (the
  `cron:<jobId>` origin of an agent-action cron spawn). There is no cron run
  id: the cron ledger records a run only once it is over.

`origin` is absent when the daemon knows nothing beyond the session itself,
and on older records. It is returned by the same reads as `originSessionId`.

How an app learns the calling session: an app's MCP server reached over
loopback receives the `x-agentproto-caller-session` header on each call; a
bundled TOOL.md CLI driver receives `AGENTPROTO_CALLER_SESSION_ID` when it
lists that name in `sandbox.env.pass`
(`docs/design/app-bundled-tool-data-dir.md`).

## Approval links

A Telegram-opened app page can read and decide ONE approval with an AIP-53
link-session token whose `approvalId` claim names it (see
`docs/cli/guides/app-agent-tools.md`). The token reaches exactly
`GET /approvals/:id`, `POST /approvals/:id/decision/telegram` and the two files
routes `GET /approvals/:id/attachments` and
`GET /approvals/:id/attachments/:name` (action `files`, read only) for that id
and no other, and decides through the `telegram` channel in place of the bot
secret. It is
honoured only when the token's verified `telegramUserId` is listed in
`approvals.humanTelegramIds`, an owner-only config key (`writable: false`,
digits only, applied on restart). The list is empty by default, which keeps
approval links off. The decision record (`decision.telegramUserId`) and the
`approval:decided` event name the Telegram user who decided.
