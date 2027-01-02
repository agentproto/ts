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
`approvals.webOrigins` in the daemon config, and answers only a paired device's
call or one carrying the operator proof: with the default
`defaults.identity.anonymousOperator`, a plain browser page is refused even with
the daemon token. The `ui_card` channel always works and needs no origin
configuration.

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

### The call token and the proof of a written rule

A bundled CLI driver that lists `AGENTPROTO_APP_CALL_TOKEN` in
`sandbox.env.pass` receives a secret the daemon minted for that one call
(`apct_` and 43 base64url characters). Nothing is minted for a driver that does
not list it, and nothing else about the call changes. The token is bound to the
app, the tool and the calling session, is kept in the daemon's memory only, and
dies when the call ends (success, error, cancellation), when its session
retires, at the tool's own timeout (never later than 30 minutes) and when the
daemon restarts. It is scrubbed from the output and the error text the tool
returns. A token that is unknown, ended, expired or another app's is refused,
never read as "no token".

`POST /apps/call-proof` with the token in the `x-agentproto-app-call` header
(local requests only) asks whether a rule that was **written** allows this call.
The rules are read again at that moment, with the call exactly as it was judged
at launch. The answer is given once per call:

- `200 { proof: "rule", decidedBy: "rule", rules, session }`: a written `allow`
  covers this agent calling this tool with these arguments. It is the answer of
  a rule, never of a person, and it does not say the content the app is about
  to act on is good: the app still judges that. `session` names the session
  only when the daemon proved it at launch (a session credential); a session
  that was only declared is not named and `session.proved` is `false`.
- `403 no_rule_proof`: no written rule allows it. A tool whose own default is
  `auto` and that no rule names gets no proof, and neither does a rule that was
  removed, changed or turned into `notify`, `ask` or `deny` since the launch, or a content
  a person already refused.
- `403 app_call_proof_used`, `app_call_mismatch`, `app_call_unknown`,
  `app_call_expired`, `app_call_malformed`, `app_call_token_required`,
  `app_call_not_local`.

### Opening a request with the call token

`POST /approvals` with the token in the same header (local requests only) opens
a request the daemon can vouch for. Without the header, `POST /approvals` is
unchanged. With it:

- The app, and the session of the call, come from the token, never from the
  body. A body whose `appId`, `originSessionId` or `target` contradicts the
  token is refused (`403 app_call_mismatch`, `target_app_mismatch`); so is a
  requestable target of the daemon (`app_call_out_of_scope`). When the app's
  manifest has an `approvals` block, the target or kind must be declared in it
  (`app_call_undeclared`); without a block, the scope `app:<appId>/…` is enough.
- The request carries a verified app source, and its category and `controls`
  are read from the manifest.
- `requestedBy` is the session **only** when the daemon proved that session at
  launch. A session that was only declared does not become the requester: the
  request opens as the operator's, `wake` is not applied, and the response says
  so in `attestation.session` (`proved: false`) and `wakeIgnored`.
- Nobody is woken unless the app asks: an app that waits for the answer itself
  must not wake the agent for nothing. `wake: true` or `wake: { sessionId }`
  wakes the session of the call, and only that one; any other `wake` is refused.
  A session that was only declared is held to the same shape: another id is
  refused (`403 app_call_mismatch`), while `true` or its own id is accepted and
  ignored (`wakeIgnored`).
- For a proved session a content a person already refused is refused again
  (`403 refused_content`, with `refusedRequestId`), as for `approval_request`.
  Other refusals of the engine keep their code and status.
- The rules are read when the request opens. A `deny` refuses the request
  (`rule_denied`), unless a person lifted it for this very call: only an
  **exception** that the daemon consumed to start the call keeps the request
  open. An ordinary yes does not: a `deny` written during the call refuses.
  The token keeps that the launch approval was an exception, as the call gate
  classified it.
- The token is read again, with no wait before the place is taken: a token that
  ended or expired while the rules were read gets its real code
  (`app_call_unknown`, `app_call_expired`), not a limit, and no request opens.
- A request answers to the rules of **its own target**, never to the tool that
  launched the call. With a `target` (this app's tool B, opened by a call of
  tool A), the daemon reads B's rules for the same session: its responders and
  rule ids go on the request, a `deny` on B refuses it (`rule_denied`) even
  when an approval lifted A's own `deny`, and with no rule on B the request
  takes the owner's ordinary circuit. Without a `target`, nothing is taken from
  A's rules.
- A call opens at most 5 requests that are really created; a repeat of an open
  request takes no place, and a place is given back when opening fails. Beyond
  that, `429 app_call_request_limit`.
- Under an `ask` rule the daemon already opens a card for the call. An app that
  holds the receipt (`AGENTPROTO_APP_APPROVAL_ID`) must use it, not open a
  second request for the same decision.

### Consuming with the call token

`POST /approvals/:id/consume` takes the same header. The request must belong to
the same app, and the consumer is the session the token proves: a request opened
with a token by a proved session is consumed with a token of the **same session
and the same app**, in the same call or in a later one (a new call has a new
token), once, and only with the content that was approved. The match is exact: another
session of the same operator is refused (`403 not_requester`), whatever the
engine's operator fallback allows elsewhere, and a token of a session that was
only declared does not consume the request of a proved one. A session
relaunched under another id therefore asks again. A session that was
only declared consumes as the operator, as before. A false, ended or another
app's token is refused; it is never read as "no token". A background service
that holds no call token cannot consume such a request: it is not the
operator's. Cancelling is unchanged: the operator can still withdraw it.

An app that gets no proof must not act as if it were authorised. Limit: the
token reaches the driver through its environment, which a process of the same
user can read while the call runs.

## Target and principal

A newer producer writes an optional `target` next to `kind`, a canonical
target id from the daemon's one grammar (`permissions/target-id.ts`):
`app:<appId>/<toolId>`, `action:<id>`, `agentproto/<name>`, `<alias>/<tool>`,
`harness:<harness>/<tool>` or `workflow:<workflowId>/<stepId>`. When a record
carries `target`, that is the canonical id. A record written before the field
existed has none, and `targetOfKind(kind)` derives one for the tool kinds that
predate it (`app-tool:` gives `app:`, `imported-tool:` gives the bare
`<alias>/<tool>`, `harness-tool:` gives `harness:`). No record is migrated.
`kind` is still written, so every existing reader keeps working.

The principal a per-target setting applies to comes from the origin chain
above: for a harness, workflow or cron call it is the root of the lineage
(`origin.rootSessionId`), so a deep step resolves against its lineage's owner
rather than itself. With no root it is the caller session, and with no session
at all the daemon owner. The rule is pure (`principalOfOrigin`), reading only
the origin the engine already froze.

## Delivery routing (`approvals.routing`)

Where the daemon sends an approval for the owner is a per-target setting, held
in the `approvals.routing` block of `~/.agentproto/config.json`:

```json
{
  "approvals": {
    "routing": {
      "owner": {
        "app:crm/send_mail": { "channels": ["owner-telegram"], "urgency": "high", "ttlMs": 900000, "onUndelivered": "deny" },
        "action:mail:send": { "channels": ["owner-telegram"] },
        "app:crm/*": { "urgency": "low" },
        "default": { "channels": ["owner-telegram"] }
      }
    }
  }
}
```

One block per principal; the daemon reads `owner` today. A line is keyed by a
target id from the grammar above (a trailing `*` is a prefix, an exact id wins
over a prefix), by the reserved key `default` for the owner's global fallback,
or by an `action:<id>` for a declared action. Every field is optional: a line
may pin only the mode (in `tools.modes`), or only the channel. Each line
carries `channels` (ids of entries in `reach.routes.owner[]`, never a kind),
`urgency` (`low`, `normal`, `high`), `ttlMs`, and `onUndelivered` (`wait`, the
default, keeps the approval open; `deny` fails it).

The channel a call resolves to is picked, independently of its mode, over the
same ladder: the tool's exact line, then the declared action's line, then the
longest matching prefix, then the app's own default, then the owner's global
`default`. Every field of a line resolves on its own: the first line on that
ladder that writes a field fixes it, so a line may pin only the mode, or only
the channel. A line without a `channels` field fixes no channel and the
channel walk goes on. An explicit `channels: []` fixes the session chat
surface only. When nothing on the ladder fixes any channel, the delivery
falls back to the whole `reach.routes.owner` route: the approval stays on the
app's own session chat surface and the route, never without a control.

Loading validates the table. `channels` on a line whose target is pinned
`bypass` in `tools.modes` is refused, not ignored: a bypass call asks no
decision. An `auto` line keeps its channels, because an `auto` call still asks
when the action gate returns `ask`. A channel listed but absent from the route
is dropped with a warning and that line falls back to the session chat
surface. The legacy `approvals.telegramApprovalCards` setting is converted at
load into an equivalent line on the ids of the route's Telegram entries; when
the route also carries a non-telegram channel (for example a webhook), the
converted line keeps every route channel in route order with a load warning,
so the conversion never narrows the route silently; with no Telegram entry that
line keeps an empty channel list, the session chat surface, with a warning.
`approvals.permissionTelegramTools` is a harness-permissions setting and is not
converted here.

The key is read from the config file; it is not a `config_set`-writable key
(an unknown key is refused). The operator's write path is the CLI:
`agentproto approvals routing ls|get|set|unset|explain <target>` (an optional
`--principal` rides on every sub-verb, `owner` by default; `set` takes
`--channels a,b`, `--urgency`, `--ttl` and `--on-undelivered`, and merges the
given fields over the existing line). The CLI writes through the daemon's
token-gated operator route, `POST /approvals/routing/<target>` (an `unset`
flag removes the line); there is no MCP tool that writes this table, on
purpose: a session must never move where its own approvals are delivered.
Every write re-validates the WHOLE table the way a boot does, so the same
refusals apply (a `bypass` target, a non-target key, a malformed field) and an
absent channel is warned and dropped; the write then applies hot (the
resolver reads the config on the next call) and appends one hash-chained
audit event under the approvals workspace naming the principal, the target,
and the previous and next line. The read side also has an MCP twin,
`approval_routing_explain`: for one target, the line that answers, the
priority level that gave it, the resolved channels and the table's
load-time warnings. Resolution is
pure and applies on the next call. The REACH router reads the resolver on
every `approval:requested`: a line announces on its channels, in line order,
until one acknowledges. A line may pin only the mode, or only the channel:
a line without a `channels` field fixes no channel, so the channel walk
descends the same ladder (the declared action's line, the longest matching
prefix, the app's default, the owner's global `default`); an explicit
`channels: []` fixes the session chat surface only, over anything below it.
When no line on the ladder fixes any channel, the delivery falls back to the
prior behaviour — the whole `reach.routes.owner` route, in order; the
approval stays visible in the session chat and the approvals list either
way, and the router treats a designed no-channel delivery as such, not a
failure. A channel that is down (the adapter never acknowledges) emits
`reach:undelivered` and the request stays `pending`; it never makes the
delivery more permissive. `onUndelivered: "deny"` refuses the request
(`denied`, decision channel `undelivered`, no signature) once no channel has
acknowledged past the delivery floor (60 s). The `approver` field rides on
the request (copied from `tools.modes` or given by the producer): `human`
announces on the line's channels; `agent` never announces over a channel —
the ask is delivered, as a daemon message in the inbox, to the live sessions
whose daemon-attested launch operator holds an `approval:decide` grant
covering the request's target (the same check `decideByDelegate` applies,
read per delivery, so a revocation applies on the next one), and it stays
visible in the session chat and the approvals list; `any` announces to the
humans AND delivers to the delegates, and the first decision wins (the
engine's decision is one synchronous step, and an announced card closes on
`approval:decided`). Nothing falls back to a more permissive mode: an
`agent` approval with no reachable delegate stays pending until it expires.
This is the
delivery half of a target's setting; the execution mode and approver live in
`tools.modes` (`docs/cli/verbs/tool-modes.md`).

## States and consume refusals

A request moves `pending -> approved | denied | expired | cancelled`; an
`approved` request moves to `consumed` once, and `denied`, `expired`,
`cancelled` and `consumed` are terminal. `approval_consume` refuses a request
that is not approved with a code naming its state — `approval_pending`,
`approval_denied`, `approval_cancelled` or `approval_expired` — and an already
consumed one with `approval_already_consumed`. An approved record whose answer
was marked `applied: "not_applied"` (it never reached the harness) is refused
as `approval_not_approved`; a changed payload is `payload_mismatch` and a
different requester is `not_requester`.

## Replacing a pending request (`supersedes`)

`approval_request` takes an optional `supersedes`: the id of the pending card
the new request replaces. The old card is checked before anything is created,
with exactly the right of `approval_cancel` (same existence, identity and
operator rules, never the operator override) and the same error codes
(`approval_not_found`, `not_requester`, `approval_not_pending`); an old card of
an app the caller cannot reach is `app_isolated`. A refusal opens no new card.
`supersedes` cannot be combined with `exception` or `reopens`
(`field_not_allowed`). If the creation fails for any reason (invalid content,
a refusal that binds the content, a rule, a disk write), the old card stays
open and untouched. The old state is checked again right before creation when
any await happened since the first check.

Once the new card exists, it cancels the old one with `supersedeBy` set to the
new id, with no await between creation and that transition, so nobody can
decide the old card in between. The old card keeps the normal cancellation
traces (`cancelledBySession`, `cancelledBySuccessor` when the right came from
an attested operator or a declared successor, `supersedeBy`, the audit event,
the bus event and closed cards). The answer carries `superseded: "<old id>"`
when the old card was closed. If the cancellation fails while the new card
exists, the answer returns the new card and `supersedeFailed` naming the old
id, its state and how to close it with `approval_cancel`; nothing is hidden.
When a repeat reuses the old card itself, nothing is cancelled and the answer
says `supersedeSkipped: "same_request"`; when it reuses another card, that card
takes the place of the old one. Without `supersedes`, the request is unchanged.
`POST /approvals` does not take `supersedes` yet.

## Expiry and operator cancel

A request that names no `expiresAt` gets one: its request time plus
`approvals.defaultTtlMs` (7 days by default, owner-only, applied on restart).
An explicit `expiresAt` always wins. Expiry is lazy: a pending approval past
its time reads as `expired` the next time anything looks at it, which emits
`approval:expired` and signs nothing. Approvals stored before this setting
existed, with no `expiresAt`, are treated the same way (request time plus the
setting), so an old pending one expires on the next read. `0` turns the
default off: such a request stays pending until decided or cancelled.

`POST /approvals/:id/cancel` (local operator: loopback, or the daemon bearer
over a tunnel) withdraws any pending approval, whoever requested it, so a
stale one can always be cleared. The body takes an optional `supersedeBy` and
an optional `reason` (a string of at most 500 characters once trimmed, else
`400 invalid_reason`), stored as `cancelReason` and carried by the
`approval:cancelled` event and the audit entry (which also marks
`byOperator` when the operator withdrew a session's request). A request that
carries an approval link token is refused with `403 approval_link_forbidden`:
a link never cancels. A session's `approval_cancel` cancels its own requests.

The same tool also cancels a request a LATER session of the same attested
operator asked for, under the rule `approval_consume` already applies: the
record must carry an `operationId` (every `approval_request` and
`POST /approvals` request now has one), and the daemon must have proved the
same launch operator for the requesting session and for the caller.

It also cancels a pending request when the requesting session has ended and
the caller is on its declared `succeededBy` chain. The record must carry an
`operationId` and name no operator (`originOperator` and `declaredOperator`
absent), the predecessor must not be `running` or `starting`, the chain must
not cycle, and the caller's current agent identity must match the card's
(`requestedBy.agentId`, compared normalized). For the predecessor itself the
identity frozen on the card is authoritative, since a handover may clear the
old session's label. For the caller only its current identity counts. For each
middle link, the daemon reads both its current identity and the identity frozen
on the row when its own succession was recorded (`succeededByAgentId`, written
by `setLineageSuccessor` from `agentIdentityOf` before any handover label
clear): at least one must be present and every present value must match the
card. A label changed after handover therefore conflicts and is refused, and an
older row with no frozen identity and a cleared label is refused too. The
caller must be a session, never the shared `claude-desktop` name, the operator
or an app key. An absent identity, an absent link, a cycle or an unwired host
check refuses `not_requester`. The same agent identity alone never suffices,
and a declared succession alone never suffices.

In both widening cases the record names who withdrew it (`cancelledBySession`,
with `cancelledBySuccessor: true` when it was not the requester itself) and
the audit entry marks `viaSuccessor`, as `consumedBy.viaAgent` records the
consume widening. Nothing else widens: another operator, a session launched
without a proved operator, an operator that was only claimed (declared by a
producer, or named at launch without the proof), the shared `claude-desktop`
name and an app's device key are all still refused `not_requester`. A record
that carries no `operationId` is never widened either. Withdrawing authorises
nothing: it only moves a request away from authorization.

This is broader than the old same-requester rule, on purpose: any caller the
daemon treats as the operator (a local process on loopback, as for `/tasks`
and `/policies`, or a holder of the daemon bearer) can withdraw any pending
approval, including one gating a send or a spend. Withdrawing only ever moves
a request away from authorization (nothing is signed, nothing can be consumed
afterwards), but it does stop the gated action until it is requested again.

## Approval links

A Telegram-opened app page can read and decide ONE approval with an AIP-53
link-session token whose `approvalId` claim names it (see
`docs/cli/guides/app-agent-tools.md`). The token reaches exactly
`GET /approvals/:id`, `POST /approvals/:id/decision/telegram` and the two files
routes `GET /approvals/:id/attachments` and
`GET /approvals/:id/attachments/:name` (action `files`, read only) for that id
and no other, and decides through the `telegram` channel in place of the bot
secret. The token must come from the approval page app: the one `approvals.uiBaseUrl` names (`/apps/<id>/ui`, also behind `/d/<route>`), else `@agentproto/session-chat`; a former id of that app counts as the same app. The setting is read at each use. It is
honoured only when the token's verified `telegramUserId` is listed in
`approvals.humanTelegramIds`, an owner-only config key (`writable: false`,
digits only, applied on restart). The list is empty by default, which keeps
approval links off. The decision record (`decision.telegramUserId`) and the
`approval:decided` event name the Telegram user who decided.

## A workflow approval step opens a request

A workflow `approval` step parks the run (`awaiting-approval`) and, when the
daemon has an approvals engine, opens one request for it: target
`workflow:<workflow>/<step>`, control `workflow`, source the workflow (verified,
attested by the daemon). The workflow named in the target is the one that
CONTAINS the step: a step of a sub-workflow is named after the child, never
the parent, so the same step name in both stays two targets.

The parked step and its request are two doors to ONE answer. The first answer
wins: a decision on the request resumes the run (once, on the approve or reject
branch) and uses the approval up; an answer through `workflow_escalation_resolve`
closes the request without effect (`cancelled`), and a decision made on it
afterwards is refused. The run ending, being cancelled or timing out closes the
request the same way. Either door writes the same event and the same ledger
entry, once.

Several steps can be parked at once (a `parallel` step): each has its own entry
and its own request, and an answer names its step with `approvalId`.
`workflow_escalation_resolve` without `approvalId` is refused
(`approval_id_required`) while more than one is parked; `workflow_status`
shows the oldest in `awaitingApproval`.

A daemon restart does not resume a run. The request is closed at start with the
reason `host-restart` (an approval nobody had handed to a run is marked
`not_applied`), and its text says the run will not resume. A late answer through
the tool keeps its earlier behaviour: the run is marked `failed` and the decision
is ledgered once.

The request has the engine's default lifetime, and the step has its own clock
(`timeout_ms`). A request can therefore lapse while the step still waits: the
step stays parked and is then answered through `workflow_escalation_resolve`. An
approval that lapsed before it could be handed to the run is never applied (it is
marked `not_applied`, reason `expired`) and the step stays parked the same way.
The request is only ever a second door: if no request can be opened (no approvals
engine yet, or an error), the step parks all the same and the tool answers it.

Who decided and why travel with the answer: a delegated decision is ledgered
`by: "delegated"` with its operator as `who`, and the reason given with a decision
reaches the run as the `note` (event and ledger).

After a restart only the oldest of several parallel steps is still shown
(`awaitingApproval` is a single durable record); the run cannot resume anyway.

The request is opened for the session that launched the run when there is one, and for
the operator otherwise (a run started by a schedule or a CLI call).

### Rules for a workflow step

The step is parked first; the rules are read right after (a delegate that answers in
between is told to retry), against the target `workflow:<workflow>/<step>`, for the
session that launched the run (a run started by a schedule or a CLI call has none, and
is read as an agent the daemon cannot name). The answer is applied like this:

- `allow` approves the step only when the rule **names this step's workflow target**: the rule
  must end with exactly `workflow:<id>/<step>` or `workflow:<id>/*` for the workflow the step
  belongs to. A broad `allow` (the `"*"` fallback, a default, `workflow:*`, `workflow:*/<step>`,
  a whole category) never approves a step: it is parked and asked as without rules. A rule that
  approves opens no request; the ledger and the event say `who: "rule"` (`by: "system"`).
- `notify` never approves a step, named or not: it is parked and asked as without rules, and
  no notice is written.
- `deny` rejects the step, broad or not: its reject branch runs and the note says which rule
  refused. No exception is offered for a step. One exception: a run with **no launching session**
  (a schedule, the command line) is read by the daemon against the rules of every layer, so a
  `deny` written for a single agent would otherwise reject the steps of every scheduled
  workflow. For such a run only a `deny` that names the exact step or `workflow:<id>/*`
  rejects; any other `deny` leaves the step parked and the request opens for the owner alone.
- `ask` for a run with no launching session is read the same way: the daemon resolves it as an agent it
  cannot name, so the request opens for the owner alone and the responders the rule names are not applied.
- `ask` opens the request with the responders and the rule it names, and both doors enforce
  them. On the request, the engine's own checks apply. Through `workflow_escalation_resolve`,
  a delegate (an orchestrator inside its scope) must be one of the named responders, with the
  checks a held harness prompt gets (an attested operator other than the launcher's, a delegation
  over the target, `supervisor` meaning the direct parent's operator); a no is always allowed
  and the operator's own call is never held to the responders.
- When a rule applies to the step (an `ask` that names responders, or a request that is owner-only
  because the rules could not be read), the session that launched the run never approves its own step
  through the tool (`self_approval`), and another session of the same operator is refused as its own
  identity. A step no rule applies to keeps today's behaviour: that check does not exist for it.
- No rule, or only the implied default: nothing changes (the request names the declared
  `approvers`, labelled "not enforced"; with an `ask`, the card also names the responders that are
  enforced, and the declared `approvers` stay labelled "not enforced"). Rules that cannot be read: the step is never
  approved, the request is for the owner alone.

The rules are read by the call gate, which needs no approvals engine: a `deny`, or an `allow`
that names the step, applies even when no request can be opened. An `ask` then parks the step
and keeps its responders for the tool door. A rule that cannot be read is never taken for "no
rule". `workflow_escalation_resolve` records the answer of the operator as the `who` they pass
(default `human`), except the words the daemon writes itself (`rule`, `timeout`, `cancelled`,
`delegated:…`), which become `human`.

### A card declared for a workflow step

A workflow can describe what a person is about to approve, without any change to the public spec: its
`metadata` carries `agentproto.approvalCards.<step>`, in the shape of a tool's `agentproto.approvalCard`
(`fields`, `title`, `effect`) plus `args`, the values to show, written like a step's `prompt`
(`$input.x`, `$steps.<id>.<field>`, `{{input.x}}`).

```yaml
metadata:
  agentproto:
    approvalCards:
      signoff:
        title: "Publish the release notes"
        effect: "The notes go to every subscriber."
        args:
          release: "$input.release"
          reviewed_by: "$steps.review.who"
        fields:
          reviewed_by: { label: "Reviewed by" }
```

- The card adds to what the daemon shows and replaces nothing: the step's `prompt`, the target, the workflow, the
  run, the rule and the responders it enforces, and the declared `approvers` (labelled "not enforced") stay.
- **Every line the declaration adds is marked as coming from the workflow.** The daemon puts the prefix
  `From the workflow: ` on each label, including the title and the effect (`From the workflow: title`), whatever
  the author wrote and in whatever language or letters, so no label can pass for a line of the daemon's. There is no list
  of forbidden titles. `subject` has no place of its own in a workflow card: it is shown first among the author's lines,
  under the same mark, never under the daemon's `On`.
- When the card is full, the author's lines give way first: the step's `prompt`, the responders it enforces and the declared
  approvers are listed before them, with the same titles as without a declaration, and the card's "Cut" line counts the
  author's lines it has no room for.
- A value is text. It is printed as it is, never interpreted (`{value}`, `$&` and `{{x}}` in it stay as written), a
  line break is quoted, and a name that looks like a secret is hidden. A text shaped like a token (`Bearer ...`,
  `sk-...`, a JWT, `token=...`, a private key block) is hidden wherever it sits in a value, a label, the title or the
  effect, in the card and in the preview. (The step's own `prompt` is shown as written: this is stricter than it.)
- Nothing is cut or left out in silence. A value longer than the card holds is cut and says its true length
  (`... (250001 chars)`), also inside a field's `template` (the template is bounded, the value gets the room left and the filled text is cut once; a template that is itself too long says `(template cut, N characters)`); a title or effect that is cut says `(cut, N characters)`; a reference that does not resolve (in a `$` reference, a `{{x}}` tag or a `{{#x}}` section; an inverted `{{^x}}` section is how an author handles an absent value on purpose) is
  shown as "value not available"; values the runtime does not hand over (it keeps the first twenty) are counted on a
  "Values not shown" line, and the card's own "Cut" line counts the lines it has no room for.
- Only the workflow's own declaration counts, by own key: a sub-workflow's steps use the child's declaration, and
  `__proto__`, `constructor` and `prototype` are never a step or a value name.
- A declaration that is invalid, or names a step that is not an approval step, never stops a run: the bad part is
  ignored (one line in the daemon log for an unknown step) and the request opens as it would without it.
- The request pins one fingerprint of the whole card (`cardDigest` in its payload): the declaration and every value as
  resolved, whole, before masking and cutting. It is a keyed hash with a secret that lives only in the daemon process, so
  a guessed secret cannot be tested against it, and it holds no per-value part. It is an opaque value that ties the request to its card: nothing verifies it, and it cannot be checked
  again after a daemon restart. Raw values are kept nowhere. A workflow
  with no declaration opens the same request, payload and payload hash as before.


An approval made by delegation is ledgered `by: "delegated"`, and the reason a delegate gives
is the note.

### The sessions a workflow run acts for

A run keeps the distinct sessions that started it and then retried or resumed it (`launchers` on the run: the session id, whether the
daemon proved it or was only told it, and the explicit tool refusals it carried at that moment). The list is written with the run;
it is never read from the workflow's inputs or from an environment.

- Every tool step is judged for each of them, when the step runs: their explicit refusals (the tool deny list of a session, and a
  written rule that names the tool) apply as if each of them called the tool itself. A refusal fails the step with a message that names
  the tool. A step is never allowed more than the sessions behind the run.
- The tool lists recorded for a session (`allowTools`, `denyTools`, a profile) refuse a tool step (a daemon tool or a tool an app
  bundles) outside them, as the same session calling the tool would be refused. An app tool is reachable under several names (for a
  tool the app does not expose: `app_tool_call`, its target and its id): it is refused when any one of them is in `denyTools`, and
  otherwise admitted by the allow list and the profile when one of them is. A tool step of a run whose starting session is gone is refused, since its lists can no longer be read.
- A workflow an installed app declares in its manifest (`workflows` in APP.md), however it is started (`app_call`, `workflow_run_file`,
  a step of another run), is the path that app sanctions, not something the session wrote. An app's own agent is often limited on
  purpose to launching such workflows. For those runs only the deny list (`denyTools`) refuses a step: a step outside the allow list
  or the profile runs, and is reported in the daemon log. A starting session that is gone does not refuse the next step either (a long
  run outlives the agent that started it), but the deny list it had when it started the run is kept with the run and still refuses
  the step. Explicit refusals and written rules still apply as above, so a session refused `agent_start` cannot reach it through any
  workflow.
- The allowance goes to the workflow as the app was installed, not to its path: `app_install` records a digest of each declared
  workflow as it loads, and a run compares it with the workflow it is about to run. A declared file rewritten in place since, a
  workflow added to APP.md without a reinstall, and an app installed before the digest was recorded get no allowance (the daemon log
  says so) until the app is installed again.
- A workflow the session supplied (a file passed by path that no installed app declares, including a file written into an app's
  directory, or a declared file rewritten since the install) gets no such allowance: the allow list and the profile refuse its
  steps, and a gone session refuses them.
- The explicit refusals of all the sessions are checked first; only then are the written rules asked, one question per session. A
  person may therefore be asked once for each session behind the run.
- A session's refusals are the copy it carried at launch together with what it is refused now, while it still exists.
- A session that goes away once its tool step has passed the lists is judged once, as an unidentified caller; a session still there is asked once, in its own name, and the call is not asked again in the name of nobody.
- What the tool then does is judged for the same sessions, because they follow the call: a step that starts or retries a workflow
  (the new run keeps the whole list), calls an imported tool, calls an app tool, or starts an agent session (it gets their explicit
  refusals). While a step runs, the request proof of whoever started the run is cut off, so a step never counts as the operator or as
  a proved session after that request is over. An app tool reached inside a step is matched on its real exposed name when it has one
  (then only that name counts); a tool with none is matched on the general door (`app_tool_call`), its target and its id, the same list
  everywhere. The refusals of each session are brought up to date each time a gate asks (the copy taken at launch plus what the session is refused now), so a refusal added while the step waits is seen by the call that follows. An imported tool is called with no session identity, as before; the sessions are
  only judged for it.
- A session that goes away after its tool step has passed the lists, or before a call the step makes, keeps the refusals it carried;
  the written rules see an unidentified caller (the rule that asks the owner applies), never the operator.
- A retry or an automatic resume reads the list written with the run; a retry by another session adds that session after the others,
  so the step must be allowed to all of them. The session told of the run is the one that retried, as before.
- A run no session started (a request over HTTP, a schedule, the CLI) is judged exactly as before.
- An app tool step whose driver lists `AGENTPROTO_APP_CALL_TOKEN` in `sandbox.env.pass` receives a call token for a run a session
  started, bound to the latest session and to the proof level noted at that launch; the token ends with the call. The driver also
  receives that session as `AGENTPROTO_CALLER_SESSION_ID` when it lists it.
- An agent step starts its session with the explicit tool refusals of those sessions added to its own, and fails when one of them is
  refused `agent_start`. Their surface lists are not copied.

### Refusals a session inherits from the session that started it

A session's explicit tool refusals (`toolDenyGrants` of its AGENT manifest) also bind the sessions it starts. What a session is
refused is its own refusals plus those of its launchers, read at each call. Its launchers are the session it is attached under
(`parentSessionId`) and the session the daemon attested started it, which stays recorded when the spawn is detached or attached
elsewhere; the walk takes both, each once, with the same depth limit as the written rules (a chain that is cut short or cyclic keeps
what is known and refuses nothing more, and the written rules keep their own treatment of it: a launcher added to the chain can only
make them stricter). A copy of the launchers' refusals is taken when the session starts and carried over a restart and a
continue-fresh (added to, never replaced), so it keeps applying once a launcher is gone. A terminal started by an agent takes the
copy as well. Surface lists (`allowTools`, `denyTools`, a profile) are not inherited.

`tools.inheritDeny` sets whether this is enforced, and only the operator can change it:

- `report` (default): nothing is blocked. The first time a session would be refused a tool because of a launcher, one line (session
  and tool, never the arguments) is written to the daemon log.
- `on`: the inherited refusals apply to built-in tools, app tools reached by their exposed name, imported tools, the tool and skill
  lists a session is shown, and the detach of long calls. A config file that cannot be read keeps the last value read (`report` if it
  never was) and says so once in the log.

A session that inherits nothing is judged as before and reads no setting. A workflow run keeps, for each session that started it,
what that session is refused itself apart from what it inherited. The first applies to the run's steps as soon as they run; the
second follows `tools.inheritDeny` like the session's own calls. A session started by a schedule, a routine or an app service has no
launcher to inherit from.

## Deciding by delegation

An agent may decide an approval whose request names `approver: "agent"` or
`"any"` (set by the tool-mode line, see `docs/cli/verbs/tool-modes.md`). This
changes the AIP-7 rule "Agents never decide": an agent decides only what is
declared approvable by an agent, under its own identity, by a delegation the
operator wrote. A request with `approver: "human"`, or a record with no
`approver`, stays a human decision; the unsigned delegated answer of an
orchestrator on a harness permission is unchanged.

**The delegation is an AIP-38 grant**, read by the same grant evaluation as the
session grants (`permissions/permissions.ts`), from the daemon config key
`approvals.grants` (owner-only, `writable: false`, accepts only the `approval:decide` action):

```json
{
  "principal": "operator://accountant",
  "actions": [{ "action": "approval:decide", "scope": "app:crm/*" }],
  "ttl_seconds": 28800,
  "granted_at": "2026-12-14T08:00:00Z"
}
```

- The principal is `operator://<operator>`, the AIP-9 operator the calling
  session was launched with (`SessionDescriptor.operator`). The default AIP-38
  principal `session-label://<operator label>` does not count for this action:
  an operator label can be set by the tool `agent_set_operator_label`, while
  `SessionDescriptor.operator` is fixed at launch and no tool the model can call
  changes it (`session-spawn.ts` records it; only a restart copies it).
- The scope is a target id or a bounded prefix (`app:crm/send`, `app:crm/*`),
  matched against the request's `target` (else `targetOfKind(kind)`).
- Caveat: the caller is identified by the session claim of the connection; on a plain loopback socket that claim is not verified unless `defaults.identity.sessionTokens` is `enforce`, the same local-trust boundary every session-scoped tool has.
- Only an identity the daemon attests holds the delegation: the `operator` of a
  session the daemon spawned. The shared, unverified `claude-desktop` identity,
  an `external` row (a `cc:<id>` the caller only declares, or one a bridge
  attests but that has no `operator`) and an unknown session carry no operator,
  so they get `not_delegated`. So does a grant whose principal is a class or a
  wildcard (`*`, `operator://*`, `group://...`, `role://...`).
- `ttl_seconds` and `granted_at` are required. A grant with no expiration, a
  scope of `*` alone (or `app:*`, or no scope), a principal of `*`, or an action
  pattern other than `approval:decide` itself is not a delegation: the request
  gets `not_delegated`. A matching deny, a revoked grant and an expired grant
  are honoured.

Who writes the grant: the operator, by editing `~/.agentproto/config.json`
(`config_set` refuses the key: `writable: false`, and a session caller is also
refused as operator-only, `config/config-tools.ts` `OPERATOR_ONLY_KEYS`); no
other tool the model can call writes it. Issuing such a grant through an AIP-82 mandate (human
approved text, expiry, caps, revocation, usage register) is not implemented yet.

`approval_decide_delegated` is turned on per connection with `?profile=delegate`
on `/mcp` (or `defaults.mcp.profile`, composable: `core,delegate`); the default
and `full` surfaces never register it. It calls `decideByDelegate(id, caller, verdict,
reason?)` and nothing else; it exists only on a connection that asks for the
`delegate` profile. Refusals: `not_pending`, `human_only`, `not_delegated`. An
approve is signed `agent:<operator slug>-<hash>` (`signerKind: "agent"`, method
`agent_confirm`: the signature schema only allows lowercase letters, digits and
hyphens, so the slug is the readable part of the operator ref plus a short hash
of the whole ref, and two operators never share a signer) and audited with
`actorKind: "agent"`. The decision record carries channel `delegate` and
`by: "delegated:<operator>"`. With `any`, the first decision wins and the other
gets `not_pending`; a human on an authenticated channel can always decide too.
`approver` is a constraint on the type of principal that may decide: `human` is
`user://` only, `agent` is `operator://` only, `any` both.

Known gap: a human decision is still signed `user:local` for every human; naming
the real `user:<id>` is a separate ticket.

## Responders in sequence and joint groups

A request opened by daemon code can carry `responders` (an ordered list, as a
rule wrote it): `owner`, `operator://<ref>`, `supervisor` or `delegate`, each with
an optional `timeoutMs`, or a joint group `{ all: [...] }` (members: `owner`,
`operator://<ref>`, `supervisor`). The record keeps them with the step now
current (`pendingResponder`, or `pendingResponders` during a group step) and
`responderStep` (`index`, `startedAt`, `dueAt`), all on disk; `approver` is
`agent` while the current responder is an agent and `human` otherwise. Only the
current responder is announced (`approval:responder`).

- **Moving on.** `approval_decide_delegated` takes the verdict `decline` ("I do not
  know"): the request stays `pending` and passes to the next responder
  (audit `approval.declined`). The same happens when `timeoutMs` elapses (the due date is
  re-armed at boot) and when the responder's delegation no longer covers the target and
  every subject (read at the answer, in the same synchronous step as the write, and
  again when the grant ends). A late answer is `not_delegated`. A `deny` decides.
  On a request with no `responders`, `any` reads `[delegate, owner]` and `agent` reads `[delegate]`.
- **Never yourself, never by label.** The requester and any session of its attested
  identity are skipped. Only an attested operator makes a responder or a group member.
- **Groups.** The members are frozen when the step begins. Each member's approval is a signed
  consent in `consents`; the request is approved when all signed, with every member's power read
  again at the last one. One no decides. A human yes on a channel that does not prove the owner, while
  the owner is a member, counts only as the owner's consent.
- **Nobody left.** The request stays `pending` for the owner until `expiresAt`; it is never approved by default.
- **Owner proof by link.** A personal request needs an owner who can really answer. The verified
  approval link does so only with `approvals.uiBaseUrl` AND the stored bot token of
  `approvals.permissionTelegramAlias` (`telegram_bot_token_set`); otherwise the request is refused `owner_unknown`.
- **Bot tokens.** Once `approvals.humanTelegramIds` names an owner, storing the token of a bot the approval
  settings use takes the operator proof (the up-to-date CLI or MCP bridge); a paired device is not enough. Any
  other alias is stored as before. After naming a bot in those settings, store its token again with your proof:
  one stored earlier stays in place.
- **The entry and the webhook of those bots.** Creating or changing their `telegram` inbound entry, and
  `telegram_bot_set_webhook` for them, take the operator proof or a paired device, and so does deleting the
  entry. `ingress.publicUrl`, the address the takeover command accepts, takes the operator proof. The approval bridge takes a
  button press from an entry set with it or carried over during the upgrade. You can optionally secure a carried-over entry with
  `agentproto approvals secure-webhook` on the daemon's machine: it sets a new secret at Telegram and on the
  entry, keeps waiting messages, and puts the old state back if a step fails. A webhook set before a bot is
  named stays where it points: set it again with your proof.

## Rules at the call sites (`approvals.rules`)

Every place the daemon lets a tool through, asks about it or refuses it asks one
gate (`approvals/call-gate/`): app tools, imported MCP tools, the harness's own
permission prompt, the daemon's own tools (`agentproto/<tool>`) and the
requestable targets of `approval_request`. Without an `approvals.rules` block the
gate resolves nothing and every site follows the path it always did, with one
change: a `deny` of `.agentproto/hooks.json` refuses the call (it no longer opens
a card).

- **Verdicts.** `allow` lets the call through (one journal line naming the rule;
  nothing is opened). `notify` lets the call through without a question, after a
  notice is written for the person (see below). `ask` opens one request for the call with the rule's
  responders (`facts.responders`), under the call's own `operationId`: the action
  gate's `ask` and the rule's `ask` land on one card. `deny` refuses. From the
  strictest: `deny`, `ask`, `notify`, `allow`.
- **`notify`.** The call goes through only once the notice is on disk. If it cannot
  be written, the call becomes a question to the owner: it never goes through as
  `allow`. Its `reason` is `unknown`, and the card says the notice could not be written. It opens no request, signs nothing, and proves and approves nothing: an
  app-call proof, a workflow approval step and `approval_consume` take no `notify`.
  A content a human refused stays refused. A `notify` of the unsealed copy is
  ignored and reported (`unsealed_notify_ignored`). Where an `allow` does not count (a
  category that is only declared, a part of a command not read with certainty, the
  own layer of an agent whose operator was not proved), a `notify` counts only when
  it makes the result stricter. Notices are kept in `notices.json` in the approvals
  directory: identical calls only are grouped, the last 500 are kept and the unread
  ones dropped beyond that are counted. **Nothing shows them yet**: no inbox, page
  or tool reads them, and no message is sent.
- **Conditions (`when`).** The value of a pattern may be a list of rules, and only an
  entry of a list may carry `when`; at most one entry has none. The grammar is
  `allOf`, `anyOf`, `not`, and `{ field, eq|neq|contains }` over the facts AIP-7
  names, read as `true`, `false` or `unknown`. One fact is computed today,
  `server.identity` (see the next point); every other one is unknown on a live
  call: a conditional `allow` or `notify` does not apply, a conditional `ask` or
  `deny` asks (the owner alone for a `deny`, which stays `deny` under
  `exception: none`). A harness is given a question for a
  conditional rule. The draft gestures do not edit or remove a pattern that holds a list.
  A rule whose condition is `false` is as if not written. Under one pattern, the
  entries whose condition is `true` pass before the one without, the strictest
  first. When another answer is also `ask` with other responders, the owner
  answers. In a compound command, the `git.*` and `review.*` facts are unknown
  from the second part on, and from the first when there is a `|` or `&`.
  `git.push_protected` is never read as `false` in a compound command, the first
  part included.
- **`server.identity`.** For a call to an imported MCP tool, the host computes
  an HMAC-SHA-256 of the connection the import resolves to, under a random key
  of this installation: for a stdio server the command, its arguments in order,
  the folder it runs in and its environment; for an http or sse server the whole
  address, path and query included, and its headers. The alias and the import id
  are not part of it, so one server has one value however it is called. What a
  variable, an argument or a header holds is part of it too, under that key: the
  value is never shown, logged or returned, and a weak secret that slipped into an
  argument or a variable cannot be found again by hashing candidates. A value a
  `secretRefs` entry fills enters as the reference itself, so rotating a secret
  changes nothing and pointing the reference elsewhere does. The key is created
  once, in a `0600` file of the daemon home, by one `link` of a complete file so
  that no process starting at the same time reads a half-written one; it is never
  shown and is kept across restarts. A key that cannot be read, is damaged or is
  readable by another account leaves every identity unknown, never a new key in
  its place. The fact takes `eq` or `neq` only, and its value is `hmac-sha256:`,
  the id of the key it was made under and 64 lowercase hexadecimal digits;
  anything else is a rule that cannot be read. The key id is what makes a rule
  written under a key that has since been replaced read `unknown` rather than
  `false`: the condition is asked again, for `eq` and for `neq`, for `allow` and
  for `deny`. `mcp_imported_list` and `GET /mcps/imports` show the value per
  import, and `permissions_explain` says whether a condition holds for an
  imported target. It is absent when the identity is unknown: a `live` source that
  cannot be read or that no longer matches the snapshot, a connection that no
  longer matches the one its secrets were imported for, a value that hides a
  credential, a call a local-file action handles (it runs a companion program, not
  the server). An unknown identity leaves the condition `unknown`, so a
  conditional `allow` does not apply and the call is asked; there is no fallback to
  the stored snapshot. A call decided with this fact is sent only on the
  connection it was decided for: when the source changes before the call leaves,
  nothing is sent.
- **What that fingerprint does not cover.** The content of the program (an update
  in place does not change it), and the program a `PATH` finds. A variable
  written `${VAR}` is part of it as written, although the launch then expands it
  from the daemon's environment. A value only means something on the machine
  that computed it: another installation has another key, so the same server has
  another value there. Moving an installation, or changing a folder, changes it:
  the rule then no longer applies and the call is asked. The account an import
  authenticates with is not part of it either: two imports of one address that use
  two OAuth accounts share one value.
- **A rule that cannot be read** (an unknown fact, verdict or field, a malformed
  `when`, a `when` outside a list, two entries without `when`) is
  rejected alone and reported (`rule_rejected`). A call its pattern matches asks the
  owner at least, or stays `deny` when the entry says `deny`. Proposing, sealing and
  drafting refuse a block that holds one. A pattern that cannot be parsed, a
  malformed responder, exception or timeout, and an empty list still make the whole
  block unreadable.
- **Refusals** are stable: `rule_denied`, `hook_denied`, `refused_content` or
  `unknown_space`, with the rule, who may admit an exception (`exception`) and, when
  one can be asked for, `request`: the input to give `approval_request`
  (`{ exception: { refusal } }`). A refusal the host already holds (the action gate's
  `deny`, a `toolDenyGrants` entry) is answered by each site first, with its own pre-gate answer, before any rule is read
  and with or without a block: no rule and no exception lifts it. The gate's `explicit_denial` code is only its second
  protection, for a site that passes it one. An unknown target space is final too.
  A caller the daemon cannot recognise is offered none.
- **An exception** is a request of its own class, answered by the responders of the
  rule's `exception`; a yes lets the next identical call (same requester, target and
  content) through once, then the rule refuses again. A no binds that content
  (`refused_content`) until it is reopened.
- **Never the owner by default.** A call with no attested agent is an unknown agent
  (the strictest answer over all layers, the owner alone answers); it is never read
  as the owner.
- **What does not change.** A written `allow` or `notify` never loosens a refusal that
  already holds; `bypass` of `tools.modes` reads `allow` once a block exists, and a
  closer or more precise rule wins. A created tool (`created_tool_call`) is always
  asked: a rule may only refuse it. The tools that ask for, wait on and answer
  approvals (`approval_*`, `permissions_respond`, `workflow_escalation_resolve`) are
  never held by a rule, so no approval can wait on another.
- **Unreadable.** A configuration that cannot be read, or a seal file that is gone
  while the journal records `approval.rule_changed` (the spec's `approval:rule-changed`, in the audit grammar), asks the owner;
  so does a seal that cannot be read (`seal_corrupt`: unreadable JSON, a missing field, a wrong hash), journal trace or not.
  A refusal stays a refusal. It is never read as "no rules".
- **Harness prompts.** Only a session that holds its permission requests
  (`permissionHold`) can be answered by the daemon: elsewhere the ACP client answers
  the harness by itself before the daemon looks, so a rule cannot apply and the
  session says so (`rules could not apply … does not hold its permission requests`);
  nothing is parked and nothing is called refused. On a held prompt a rule `allow`
  approves it, a `notify` approves it the same way once its notice is written (when the
  prompt offers no plain "allow once", or the tool's name is not proved, no notice is
  written and the prompt stays held for the owner), a `deny` (a rule, or a `deny` of hooks.json) refuses it, an `ask` keeps
  the prompt held and opens the request that goes with it (see below); the translation into
  each harness is not enforced yet. An exception is bound to the exact input of the call by its digest, never
  stored in clear: the same tool with other content is refused again. An error while
  checking never approves: the prompt stays held and the error is written in the
  session. A tool the daemon serves itself is recognised by two things that must agree: the server the
  daemon mounted for this session (the entry its launch, resume or restart wrote, on the daemon's own gateway and naming
  this session) and the way the harness spells that tool's name (verified for `claude-code`: `mcp__<server>__<tool>`).
  A server name a caller chose is no proof, and a harness whose form is not verified is never recognised. When a rule
  written for the daemon's own target (`agentproto/<tool>`) allows (`allow` or `notify`), asks about or refuses such a tool, the harness's
  question is answered yes for that call and the call meets the daemon's rule at its own door, in the same session. Any
  doubt keeps both questions: no rules block, no rule naming the tool, a rule of hooks.json on the prompt, a tool that
  answers approvals, an unverified harness. A rule written for `harness:<harness>/mcp__agentproto__<tool>`, by name or by prefix, keeps its own
  effect and is applied first; a harness question that only the `"*"` fallback (or no rule) asks is answered when the daemon's rule is sealed and written, so the owner is asked once, not twice. A refusal, even by `"*"`, stays a refusal; unsealed or unreadable rules keep the harness's question. The answer is the plain "allow once" option sent by its id: without one the prompt stays held. Its exceptions and the daemon target's are distinct: an exception for one consumes nothing for the other. Calls on the root
  `/mcp` with no session are not gated yet.
- **The request of a held prompt.** A held prompt a rule says `ask` about opens one request on the approvals engine
  (target `harness:<harness>/<tool>`, control `harness`, the call's content frozen by its digest, secrets masked in the
  preview). The prompt and the request are two doors to one answer: whichever is answered first wins, and the other
  closes without effect (`answered_elsewhere`, or `delegated` when an orchestrator answered). An approved request is sent
  to the harness as the plain "allow once" option only, never an "always" option and never an option whose meaning is unclear;
  the approval is used up only once the harness really received it. Its state says what became of it: `transmitted`, or
  `not_applied` with a reason (`session_gone`, `expired`, `already_resolved`, `no_allow_option`, `restart`), and a
  `not_applied` approval can never be consumed. A refusal is sent as the reject option. When the session ends the request
  is withdrawn (`session_gone`). A daemon that restarts closes what it left: the harness question no longer exists, so a
  pending request is cancelled (`restart`) and an approval never sent is marked `not_applied`; nothing is answered later.
  The request lives as long as any request does on this engine (the default lifetime); if it lapses anyway the prompt stays
  held and answerable, as the harness's own wait has no limit. Only the request announces itself on the owner's channels: the
  prompt's own card is sent only when no request exists for it (no rule, or a request that could not be opened). Two identical
  prompts at once (same session, tool and input) each get their own request, one after the other: the second reads the rules
  again once the first is closed, and one yes is never taken for both.
  The yes of such a request answers its own prompt and no other call: a repeat of the call never finds it (not at the door, not
  by reuse), so it opens a request of its own, even while the first yes is still being sent. A request still open is found, as
  are voluntary requests and exceptions, which are unchanged.
  A prompt that waits behind an identical one has no request yet and is not announced meanwhile. When its turn comes the rules are
  read again: if its request opens, the request announces itself; if it cannot open, or no rule asks any more but the prompt stays
  held, the prompt is announced as it always was. Never two cards for one question, never none; a prompt answered while it waits is
  never announced.
  No request is opened for a question, for a `gate` or `hold` of hooks.json alone, for a `deny`, an `allow` or a `notify`, or when no rules block
  exists: those behave as before. `permission:<id>` keeps answering the prompt.
- **A `gate` of hooks.json only hardens.** A failing command refuses; a passing one approves nothing by itself. One rule covers every case: while a `gate` command runs, the prompt is marked
  `checking` from the start to the end of the command, whatever the rules say, so a delegate answering through
  `permissions_respond` is told to `retry` (this includes a prompt no rule names: a delegate now waits for the command
  there too, a deliberate hardening). The first reading of the rules only serves to refuse at once (`deny`); any other
  answer waits for the command. A command that fails or says nothing refuses the prompt, with nothing consumed, even
  where a rule or an exception allows it. A command that passes is followed by a second reading, the only one that
  counts: `refuse` refuses; `ask` reserves the prompt for the responders it names (or for the owner alone when it names
  nobody) and keeps it held, the session saying why; `pass` approves; an exception is consumed and approved only when it is
  the one the first reading found, otherwise the prompt stays held for the owner alone; with no rule left, the
  prompt stays held for an answer, as any held prompt. A reading of the rules that fails leaves the prompt held for the owner alone, and a failing command still
  refuses. The owner (a human, through `POST /permissions/:id` or a reach channel) can answer at any time, during the
  command too: that is deliberate, and the command then settles nothing.
- **Who answers a held prompt under an `ask`.** An orchestrator answering through
  `permissions_respond` inside its delegation may approve it only if the rule named
  `delegate`, `supervisor` or its own `operator://<ref>` as the current responder
  (`owner` and joint groups are never a delegate's: `not_a_responder`); a no stays
  allowed. Without a rule asking, nothing changes. What an answer does is read from the
  option that is sent, never from the word beside it: `{ decision: "deny", optionId: <an
  option that allows> }` is refused as `invalid_input` (and is recorded as the approval it is
  if it reaches the registry another way); only a `reject*` / `deny*` option or a
  cancellation counts as a refusal; anything else, including an option with no `kind`,
  counts as an approval. A delegate grants a
  reserved prompt once only: "always" (`scope: "always"`, or an `allow_always` option, or a
  request that offers nothing else) answers `once_only`, because the harness would stop asking
  and the rule would not be read again. The owner may still choose "always"; that is a limit
  of this version. A local call to `POST /permissions/:id` with no identity is read as the
  operator's today, which is not enforced yet.
- **A content a human refused** still binds a call a rule lets through
  (`refused_content`): the rule says who may call, not that refused content may be sent.
- **Limit.** The daemon's own tools are gated for a session. A call
  on the root `/mcp` with no session (the CLI, the interface) is not gated: it is the
  operator's call until an operator proof exists; once it does, a call with proof stays
  ungated and one without it becomes an unknown agent.

- **A call no rule names.** Once an `approvals.rules` block exists, an imported tool that no rule and no `"*"`
  names asks the owner (AIP-7, step 5: no declared default, then `"*"`, else `ask`); a `hooks.json` `allow` does not
  loosen it, because that file lives in the workspace and an agent can write it. Write a `"*"` or a rule to change
  this. A harness prompt that no *written* rule names keeps the path it has today (the harness already asks).

### One card under an `ask` rule

The tool that acts (B) has an `ask` rule; another tool of the app (A) opened the
request about B's target and a person said yes. B's call then names that
approval so the daemon does not ask a second time:

- The call passes `approvalId` as a **top-level argument** of the tool, by
  convention. The daemon never guesses: with no name, or an approval that does
  not fit, it opens its own card as before, even when exactly one valid
  approval exists. The name gives no right by itself.
- The named approval must be approved, unconsumed, unexpired and unreserved;
  the same app; the tool's own target (the app opens its request with it);
  control `service`; opened with a call token (a verified source of this very
  app); requested by the session proved for this call; an ordinary request; and
  carry the same rule ids and responders as the rule gives today
  (a rule that changed since is no link).
- **The tool must declare `approvalId` as a top-level input** (its zod
  `inputSchema` or its JSON Schema `inputs`; an absent or unreadable schema
  counts as not declared). A tool that declares it commits to consume the named
  approval, with the content it is about to run, **before acting**, and to
  refuse to act otherwise: the daemon does not compare the content, and a tool
  that ignores the argument would run any content with no card. Declaring the
  call token alone is not enough (a tool may take it only for the proof of a
  written rule).
- It only applies when B's driver lists `AGENTPROTO_APP_CALL_TOKEN` (the app
  must be able to consume) and the session of the call was proved at launch. An
  unproved session keeps the daemon's card.
- The daemon holds the approval for that call: `reservedFor` is written to disk
  before the call starts, so a restart releases nothing. The call token carries
  `reservedApprovalId`, and a consume with any other token is refused
  (`403 approval_reserved`). The app consumes it, with the content it judges.
- The hold is kept by the engine itself, on every way of consuming: the
  `approval_consume` tool, `POST /approvals/:id/consume` and the call gate
  refuse a held approval (`403 approval_reserved`) unless the consume carries
  the call's own `reservedApprovalId` binding. A held approval is also left out
  of the lookups that hand an existing request or approval back, so an
  identical request opened while it is held creates a new card.
- The hold is given back when the call stops before the tool is launched:
  cancelled, the session retired, or an input the tool's own schema refuses
  (no driver process can have started). Once `runTool` is entered for a valid
  input, the approval is the call's: a driver that cannot be found or that
  fails keeps it held until it expires, and a later call opens a new card.
- A `deny` is unchanged and is checked first; a rule that became `allow` or `notify` lets
  the call through and the approval stays unspent.

### Writing and reopening (`approval_rules_propose`, reopening a refusal)

- **Proposing rules.** A session whose operator the daemon attested calls `approval_rules_propose { rules }`
  with the whole `approvals.rules` block (never a patch). It opens one request for the owner in person
  (`personal`, category `authority`, never a delegate's, never covered by an `allow`); one identity has one
  proposal open (`proposal_open`). No call an agent can make writes the seal.
- **What the owner reads.** The request carries the exact block and what it loosens, tightens, or changes in
  who answers, plus the lines that reach every agent or a group. A yes is taken only on a surface that shows all of
  it (the approval page); a short card answers `full_view_required` and points to the page. A no can come from
  anywhere. The page says what it showed: its decision carries `viewedPayloadHash`, the hash of the content it
  displayed, and the daemon counts it as a full view only when it equals the request's own `payloadHash`. A page
  that sends none, or another, gets `full_view_required`. Only the decision by the approval link carries this field,
  because only the link brings a verified person: the `web_click` route (an origin and a bearer token, no person) ignores
  it, never proves the owner, and a personal request such as this one is refused there whatever it sends. No page in this repository does yet (the approval
  components show a generic preview and say what they left out), so a proposal cannot be approved until a page that
  shows `preview.block`, `changes` and `lostFromUnsealedCopy` in full sends the hash: this is on purpose. The names
  and patterns in the summary come from the agent and are shown as escaped JSON strings (control characters,
  invisible spaces and writing-direction marks written out), and the agent's `reason` travels as `agentText`,
  marked as the agent's own unchecked words.
- **Only the daemon opens it.** The kind `rules_change` is reserved, like the sudo kind: `approval_request` and
  `POST /approvals` cannot open it, because it opens only with a mark in memory that no caller can send. The
  engine also remembers which proposals it opened, so one that survived a restart writes nothing and says
  `not_opened_by_daemon`: propose again.
- **What the summary says.** Only a `deny` that is added, or a verdict raised in the same place, tightens. A new
  `allow`, `notify` or `ask` (an agent's `ask` under a common `deny` loosens it), a lowered verdict, or a removed
  `deny`, `ask` or `notify` loosens. A removed `allow`, or a changed `extends`, `approver` or `exception`, depends on the rest of the
  block and is listed apart, as such. The unsealed rules in the configuration that the yes replaces are listed too,
  and the request is bound to them: if that copy changes before the yes, nothing is written (`copy_changed`).
- **What a yes writes.** The block comes from the pinned payload, never from the preview, and starts from the
  hash of the seal the proposal saw: if the seal moved, nothing is written and the record says
  `rulesOutcome: { applied: false, reason: "seal_changed" }`. Otherwise the seal is written, then the copy in the
  configuration, so both say the same; a stop between the two leaves `rules-apply.json`, and the next read
  finishes the copy only if it is still the one the owner saw (the marker holds its hash); a copy that already says
  the same just drops the marker, and a copy someone changed since is left alone, reported, and the marker goes
  (the seal decides; an unsealed copy can only tighten). The marker is also dropped when the seal never moved. A proposal approved but never applied before a
  stop is settled at the next start, never applied late: `applied: true` when the seal already holds that block,
  otherwise `applied: false, reason: "interrupted"`.
- **Reopening.** The owner reopens a refusal from the approval page (`decision: "reopen"` on the link's decide
  route, with the verified actor); the engine checks that actor is the owner. It lifts the refusal for that
  content only: the rule still applies at the next call. A final refusal (action gate, `toolDenyGrants`,
  AIP-38/42 `deny`) is not a request and cannot be reopened.
- **Limit.** A messaging adapter's own button cannot reopen yet: its actor proof is bound to approve and deny only.

### The operator of a session is proved at its launch

`agent_start` accepts an `operator`, but naming one is not proving it. A session row records `operatorProved: true` only when the launch carried the operator proof (no session calling), or when the caller is a session the daemon verified (a scope token or session credential, not an id the request only declared) whose own operator is proved and is the very operator named. The `paired` proof and every other kind never prove an operator.

A launch is never refused for lacking the proof. The session starts, and the response carries a warning. Its identity then has three states:

- **unidentified**: no operator. Unchanged.
- **identified, not proved**: an operator was named without proof, or the row predates the proof (a row without the flag counts as not proved). The `ask` and `deny` rules written for that agent still apply. Its own `allow` rules, including its own `"*": allow`, are read as not written: the resolution goes on with the inherited rules and the defaults as if they did not exist, so it is never more closed than an agent with no operator, except by its own `ask` and `deny`. Its own `notify` rules are read the same way, unless reading them makes the result stricter. `permissions_explain` names the ignored rules (`ignoredOwnAllow`) and says why. It also holds no delegation, and as a delegate it cannot answer: the request stays open for the next responder.
- **identified and proved**: the rules apply as written.

A restart, resume or continue-fresh copies the flag from the row it replaces and never sets it, even when the caller carries the operator proof. Proving an operator takes a new launch that names it with the proof. Changing or clearing `operator` on a row without passing the flag resets it. `session_list` shows `operatorProved`, `permissions_explain` shows the identity and why it is unproved, and the daemon logs one line at startup with the number of rows whose operator was not proved.
