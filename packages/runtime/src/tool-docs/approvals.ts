import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `approvals/tools.ts` (schemas and descriptions), `approvals/engine.ts`
 * (consume, cancel, wait, expiry), `approvals/canonical.ts` (the digest),
 * `approvals/types.ts` (statuses, error codes), `tool-profiles.ts` (profile),
 * `docs/reference/approvals-aip7.md` (who may decide).
 */
export const approvalsToolDoc = defineToolFamilyDoc({
  family: "approvals",
  title: "Human approvals (AIP-7)",
  summary:
    "Ask a human to approve an exact payload before an irreversible action, wait for the answer, then consume the approval once.",
  whenToUse: [
    "Before an action you cannot undo (send, spend, publish, delete) when a human must say yes first.",
    "To wait, for a bounded time, for the human's decision on a request you raised.",
    "To withdraw a pending request you raised, usually because a newer one replaces it.",
  ],
  workflow: [
    "Call `approval_request` with the exact `payload` the action will run with; keep the returned `id`. Status is `pending`.",
    "Call `approval_wait` with that `id`. It blocks for a few seconds at most, then (when the host detaches it) returns a detached result and you are prompted with the final state as soon as the approval is approved, denied, expired or cancelled: do not loop on it, carry on with other work.",
    "On `approved`, call `approval_consume` with the same `id` and a byte-identical `payload`; run the action only if it succeeds.",
    "A request an app tool or an imported tool raises carries a readable card (title, type, the tool and its verified source, why, the arguments with labels, effect, who asked, control; what it leaves out is named under `Not shown` or `Cut`) that the daemon writes into `preview.summary` and `preview.sections`; an app tool shapes it with the `agentproto.approvalCard` metadata of its TOOL.md (`title`, `subject`, `effect`, and per argument `label`, `template`, `one`, `absent`, `hidden`), and a tool without it shows its arguments as `Label: value` lines, never as JSON. An app declares the category of its own requests, and which of them are a control, in the `approvals:` block of APP.md (`categories` by kind or target, `controls`).",
    "To replace a pending request, raise the new one with `supersedes` set to the old `id`: the old card is closed with `supersedeBy` set to the new id. `approval_cancel` on the old `id` with `supersedeBy` remains for a manual withdrawal.",
  ],
  cliCommands: [
    {
      verb: "approvals",
      command: "agentproto approvals routing explain app:example-books/post-entry",
      note: "Routing writes are operator-only over the CLI: `approvals routing set|unset <target>`. There is no write from this tool.",
    },
  ],
  seeAlso: ["sudo", "ap-approvals", "permissions"],
  tools: {
    approval_request: {
      effect: "write",
      examples: [
        {
          label: "Gate an outbound message (the answer re-prompts you)",
          args: {
            kind: "send",
            title: "Send the release announcement to the customer list",
            preview: { to: "customers@example.com", subject: "Release 2.0" },
            payload: { to: "customers@example.com", subject: "Release 2.0", body: "Release 2.0 is out." },
          },
          outcome:
            "Returns the record with `id`, `status: \"pending\"`, `payloadHash` and `channels`, plus `_meta.ui.resourceUri` for the approval card. Returns at once.",
        },
        {
          label: "Replace a pending request with a corrected one",
          args: {
            kind: "send",
            title: "Send the corrected release announcement",
            preview: { to: "customers@example.com", subject: "Release 2.0" },
            payload: { to: "customers@example.com", subject: "Release 2.0", body: "Release 2.0 is out." },
            supersedes: "apr_0123456789abcdef0123",
          },
          outcome:
            "Returns the new pending record with `superseded: \"apr_0123456789abcdef0123\"`; the old card is cancelled with `supersedeBy` set to the new id.",
        },
        {
          label: "Gate a spend that auto-expires and may be grouped in the owner's digest",
          args: {
            kind: "spend",
            title: "Buy 10 build-box hours",
            preview: { amount: 40, unit: "USD" },
            payload: { vendor: "build-box", hours: 10 },
            expiresAt: "2026-12-31T23:59:59Z",
            reach: { urgency: "digest" },
          },
          outcome:
            "A pending record with `expiresAt`; once that time passes it becomes `expired`, and a session waiting on it is told.",
        },
      ],
      returns:
        "`id` (for every later call), `status`, `payloadHash` (sha256 hex of the canonical payload), `channels` (who may decide), `expiresAt` (yours, or one the daemon sets when you give none: 7 days after the request by default, `approvals.defaultTtlMs`), `operationId` (the daemon's, never yours), `reused: true` when a repeat of your call found the request or the approval you already had (nothing new opens), `warning` when a free-form `preview` did not follow the `{ summary, sections }` convention (the request is still accepted and its preview rendered as readable text), `wakeSet` (always, unless you passed `wake: false`: `false` with a `wakeReason` of `shared_identity`, `unidentified` or `reused_request_not_waking_this_session` when the stored request will not wake you), and `_meta.ui.resourceUri` while pending. With `exception: { refusal }` (send nothing else, `wake` included: an exception always wakes the session that asked, and the answer carries `wakeSet`; it is the ready request that a refused call gave you) it opens one request to let one identical call through despite the rule that refused it, answered by the responders that rule names; `exception_closed` when the rule admits none, `refusal_unknown` when the refusal is not yours or is gone (make the call again for a new one); a yes lets your next identical call through once. With `supersedes: <old id>`, the new request replaces the old pending one: the answer carries `superseded: \"<old id>\"` when it closed it, `supersedeSkipped: \"same_request\"` when a repeat returned the old card itself (nothing cancelled), or `supersedeFailed` (with the old id and how to close it via `approval_cancel`) when the new card exists but the old one is still open. From a daemon-spawned session, also `originSessionId` (always your own session) and, when the daemon knows it, `origin` (your parent and root sessions, the workflow run or cron job you run for).",
      pitfalls: [
        "`payload` is required, except with `exception` (the daemon kept the content of the refused call): any other request without one is refused as `payload_required` and nothing is opened; an explicit `null` is a payload. A repeat (same requester, same target, same `payload`) returns the open request or the approval not yet consumed with `reused: true`; a different payload opens a new request. A requester is a session or the operator the daemon attested at launch, never a label: the shared `claude-desktop` name never finds a request. After a human said no, the same content is refused (`refused_content`, with `refusedRequestId`) until the owner reopens it or you send `reopens: <refused id>` with a new `reopenReason` (same content; it goes to whoever said no; `reopen_invalid` when it does not name a refusal that still binds your content). A retry of a reopening returns its request, also after a yes; once a call has consumed that approval the retry is refused as `approval_already_consumed` (one use is one use). A request or approval past its `expiresAt` is never returned by a repeat. `personal: true` asks for the owner in person: no delegate, rule or other human answers it, and a repeat without it finds the same request. It cannot be waived (`personal: false` is refused as `field_not_allowed`), and it is refused as `owner_unknown` unless the configuration declares exactly one human (`approvals.humanTelegramIds`) who can really answer on the Telegram approval channel (a tap on a card, their id being in `approvals.permissionTelegramUserIds` with the cards on; or the verified approval link, which needs `approvals.uiBaseUrl` AND the stored bot token of `approvals.permissionTelegramAlias`, since the link is verified against it): the request is then opened and announced on that channel only, and answered only by that human's own verified Telegram identity (a daemon token alone, or a request body, never proves the owner; the answer is `personal_only`). `operationId`, `subjects`, `voluntary`, `policyRuleId`, `policyRuleIds`, `control` and `reason` are written by the daemon: passing one is refused as `field_not_allowed`. `supersedes` uses the same right as `approval_cancel` (never the operator override) and is checked before anything is created: unknown id `approval_not_found`, another caller `not_requester`, a card not pending (approved, denied, expired, cancelled) `approval_not_pending`, leaving no new card. A creation failure leaves the old card untouched; after creation the old card is cancelled with `supersedeBy` set to the new id and keeps its normal cancellation traces. The old card is never cancelled by itself. `supersedes` cannot be combined with `exception` or `reopens` (`field_not_allowed`). `POST /approvals` does not take `supersedes` yet.",
        "`preview` follows `{ summary, sections: [{ title, text }] }` (optional https `links` and `attachments`) so every card and approval page renders it the same way; any other shape is accepted, rendered as readable text (no JSON), and answered with a `warning` naming the expected shape. Only `payload` is pinned and hashed: `title` and `preview` are display text and are not covered by the digest, so put everything the action depends on in `payload`. `payload` is hashed as canonical JSON (object keys sorted, array order kept), so key order does not matter but values and array order do.",
        "The wake is on by default (`wake: false` opts out; it is refused beside `exception`): it prompts you on every end of the approval (decided, expired, cancelled by someone else), once, in the conversation that asked or its proven continuation (a stopped conversation is restarted only when its conversation can be loaded again; otherwise nothing is sent and the daemon logs it), and only has an effect when the call comes from a session the daemon proves: a daemon-spawned session, or a Claude Desktop conversation whose proven `cc:<id>` the daemon reads from the bridge header. From the operator, an unidentified client or the shared `claude-desktop` name no wake is stored: the answer carries `wakeSet: false` and a `wakeReason` (`shared_identity`, or `unidentified` without a caller session). `consumableByAgent: true` lets a LATER session carrying your same operator-assigned label consume the approval once your own session is gone (never another agent; a session with an attested operator is already covered by its operator, so this serves sessions without one); it is refused as `no_agent_identity` when your session has no operator-assigned label. The answer is delivered durably: the daemon writes it to disk before sending (a restart in between replays that one delivery, never an older record), and the record's `resumption` says how far it got: `decided` (answer recorded, not yet handed over), `delivered` (accepted by the conversation's transport) and `resumed` (the conversation took it up: its turn started, or you read it back with `approval_get`, or a blocking `approval_wait` returned it). A delivery repeated after a crash carries the same `Delivery key`; read the approval again and do nothing if you already acted on it. When the conversation cannot be reached (gone, retired, stopped for a limit, or the send keeps failing) `resumption` shows `manual: true` with a `reason`: read the approval yourself with `approval_get`. An `approval_wait` that is still blocking when the answer comes is the answer: no second message follows. Expired or cancelled answers only reach a conversation that is running or reachable; a stopped one is not restarted for them.",
        "`category` and `source` are computed by the daemon and refused if you pass them; the record carries them with `categoryVerified`, `control`, `reason` and `voluntary: true`. `reach.urgency` accepts `normal` or `digest` here; `false` makes the daemon send no announcement, so the owner is not told unless they open the card themselves.",
        "A request whose `kind` is the created-tool class gets its title and preview rewritten by the daemon from the tool's files, and is refused when the surface has no workspace. With `target: \"action:pull-request:merge\"` the `payload` must be exactly `{ repo: \"owner/name\", number, headSha }` (a 40-hex sha); anything else, and any other `target`, is refused. The daemon writes `kind`, `title` and `preview` itself (yours are ignored), ignores `reach: false` and caps `expiresAt` at 2 hours. Who may decide comes from the operator's `tools.modes` pin on that target, never from you: a pin of `approve` with approver `agent` or `any` hands the request to an agent holding an `approval:decide` grant for it (never your own session or operator); a missing, `auto` or `bypass` pin leaves it to a human. `POST /approvals` takes the same requestable targets by the same path (`kind` and `title` are then optional), and an `app:<appId>/…` target only with an equal `appId`; any other target is refused, and it ignores `approver`.",
      ],
      humanGate: {
        when: "always, unless a `tools.modes` pin on a requestable `target` names an agent approver",
        action:
          "A human decides it through one of the channels listed in the record's `channels` (the approval card's Approve or Deny, a messaging adapter the operator enabled, or an approval link opened by a listed human). Until then it stays `pending`; nothing the agent can call approves or denies it.",
      },
      aip: [7],
    },
    approval_get: {
      effect: "read",
      examples: [
        {
          label: "Read the current state of one approval",
          args: { id: "apr_0123456789abcdef0123" },
          outcome:
            "Returns the record (`status`, `decision`, `consumedAt`, `cancelledAt`, `supersedeBy`), the exact pinned `payload` and its `contentSha256`, or `{ error: \"approval_not_found\" }`.",
        },
      ],
      returns:
        "`status` (`pending`, `approved`, `denied`, `expired`, `consumed` or `cancelled`) and, once decided, `decision.decision`, `decision.channel` and `decision.decidedAt`. Also `payload` (the exact content a human approves) and `contentSha256`.",
      pitfalls: [
        "A payload over 64000 characters comes back as a cut string with `payloadTruncated: true`; `contentSha256` still covers the full payload. `approval_wait` does not carry the payload.",
        "A pending record past its `expiresAt` becomes `expired` on its own (a timer in the daemon), or the next time anything reads it, whichever comes first.",
      ],
      aip: [7],
    },
    approval_wait: {
      effect: "read",
      examples: [
        {
          label: "Wait for the decision",
          args: { id: "apr_0123456789abcdef0123" },
          outcome:
            "Returns the record as soon as it leaves `pending`. Past the detach threshold (10 seconds) it returns a detached result with a job id instead, and the daemon prompts you with the final record when the approval is approved, denied, expired or cancelled.",
        },
      ],
      returns:
        "The approval's current record, whether or not it was decided: read `status`. An unknown `id` returns `{ error: \"approval_not_found\" }` as a result, not a thrown error.",
      pitfalls: [
        "After the detach threshold the wait is a subscription, not a loop: do not call `approval_wait` again for the same approval, the prompt comes by itself (also when the approval expires or is cancelled, even if nobody reads it). Calling it again only replaces your own subscription.",
        "`timeoutMs` is 0 to 45000 and defaults to 45000. It bounds only the blocking part, never the detached wait; a `timeoutMs` below the threshold keeps the plain synchronous answer. Where the host does not detach, a longer wait is a loop of calls.",
        "Your own `approval_cancel` of the request does not prompt you; a detached wait you left open still ends with its report.",
        "Returning is not deciding: a call that timed out returns a still `pending` record, and `expired`, `cancelled` and `denied` also end the wait.",
        "An `approved` result is not yet permission to act: the action is allowed only after `approval_consume` succeeds.",
      ],
      humanGate: {
        when: "while `status` is `pending`",
        action:
          "The human's decision (Approve or Deny on a declared channel) is what ends the wait with `approved` or `denied`; the agent cannot decide, and without a decision the wait only ends by timeout, expiry or cancel.",
      },
      aip: [7],
    },
    approval_consume: {
      effect: "write",
      examples: [
        {
          label: "Consume an approved request just before acting",
          args: {
            id: "apr_0123456789abcdef0123",
            payload: { to: "customers@example.com", subject: "Release 2.0", body: "Release 2.0 is out." },
          },
          outcome:
            "Returns the record with `status: \"consumed\"` and `consumedAt`. On refusal returns `{ error, message }` and nothing changes.",
        },
      ],
      returns:
        "The record with `status: \"consumed\"`, or `{ error, message }` with `error` one of `approval_not_found`, `not_requester`, `approval_already_consumed`, `approval_expired`, `approval_pending`, `approval_denied`, `approval_cancelled`, `approval_not_approved` (an approved request whose answer was not applied), `approval_reserved` (the approval is held for one call of an app) or `payload_mismatch`.",
      pitfalls: [
        "It succeeds once per approval: a second call returns `approval_already_consumed`, so a retry of the action needs a new request.",
        "Only the requester may consume: the session that raised it, or the operator for an operator-raised request. Any session carrying the same attested operator as the requester may consume an approval the daemon wrote with an `operationId` (every `approval_request` and `POST /approvals` request now has one). `consumableByAgent: true` now only serves a session with no attested operator, by its operator-assigned label, for compatibility; the record then carries `consumedBy: { sessionId, viaAgent }`.",
        "A still pending approval is refused as `approval_pending`, a denied one as `approval_denied`, and a cancelled one as `approval_cancelled`; `approval_expired` is reported for a request that lapsed while still pending, and `approval_not_approved` when its approved answer was marked not applied to the harness. An approved request does not expire.",
        "A payload that hashes differently, even by one value, returns `payload_mismatch` and the approval stays approved and unconsumed.",
        "A tool error does not throw to the model: check the `error` field and do not run the action when it is present.",
      ],
      aip: [7],
    },
    approval_cancel: {
      effect: "write",
      examples: [
        {
          label: "Withdraw a pending request that a newer one replaces",
          args: { id: "apr_0123456789abcdef0123", supersedeBy: "apr_fedcba9876543210fedc" },
          outcome:
            "Returns the record with `status: \"cancelled\"`, `cancelledAt` and `supersedeBy`; the cards announced for it are closed.",
        },
        {
          label: "Withdraw a pending request with no replacement",
          args: { id: "apr_0123456789abcdef0123" },
          outcome: "Returns the cancelled record without `supersedeBy`.",
        },
      ],
      returns:
        "The cancelled record, or `{ error, message }` with `error` `approval_not_found`, `not_requester` or `approval_not_pending`.",
      pitfalls: [
        "Only a `pending` request can be cancelled; an approved, denied, expired or consumed one is refused as `approval_not_pending` and never altered.",
        "From this tool only the requester may cancel, or a session carrying the same attested operator as the requester for an approval the daemon wrote with an `operationId` (every `approval_request` and `POST /approvals` request now has one), or a session on the declared `succeededBy` chain of an ended requesting session, when the card names no operator and carries an `operationId`, the caller's current agent identity matches the card, and every middle link's current and frozen identities all present match it with at least one present: the record then carries `cancelledBySession` and `cancelledBySuccessor: true`. The local operator can also withdraw any pending request over `POST /approvals/:id/cancel`. Another operator, a session launched without a proved operator, an identity that was only claimed, a middle link whose current or frozen identity conflicts or is missing (including an older row with no frozen identity and a cleared label), a live predecessor, a cycle, the shared `claude-desktop` name and an app's device key are all still refused as `not_requester`. Cancelling is not a decision and signs nothing; a cancelled request can never be decided or consumed.",
        "`supersedeBy` is recorded as given and not checked against an existing request.",
      ],
      aip: [7],
    },
    approval_rules_propose: {
      effect: "write",
      examples: [
        {
          label: "Propose a block that denies pushes to main for every agent",
          args: { rules: { defaults: { rules: { "harness:claude/Bash(git push *)": "deny" } } }, reason: "pushes go through the review gate" },
          outcome: "Returns `{ id, status: \"pending\", changes }`: what loosens, tightens or changes who answers. Nothing is written until the owner approves on the approval page.",
        },
      ],
      returns:
        "`{ id, status, changes }`, or `{ error, message }` with `error` `identity_required`, `rules_unreadable`, `seal_corrupt`, `config_unreadable` or `proposal_open` (with `approvalId`); the engine's own refusal code is returned the same way, and `approvals engine not available` when there is no engine.",
      pitfalls: [
        "Send the whole block: there is no partial change. The request is bound to that exact block and to the sealed rules it starts from; if the seal moved before the owner answered, the yes writes nothing and the record says `seal_changed` (or `copy_changed` when the unsealed rules in the configuration changed).",
        "The owner answers in person, on the approval page that shows the whole change; a short card cannot approve it. A delegate, a rule or an `allow` never answers it. The operator can also answer it at the terminal, with `agentproto approvals confirm <id>`, which shows all of it and asks at the keyboard; this works even when no owner is declared on a phone channel. No session can answer by either way.",
        "When nothing is sealed yet, the page says first (in the preview's `notes`) that a first seal changes the answer for every call no rule names: a first block is decided whole.",
        "Only a session whose operator the daemon attested can propose, and one identity has one proposal open: cancel it with `approval_cancel` to replace it.",
      ],
      aip: [7],
    },
    approval_routing_explain: {
      effect: "read",
      examples: [
        {
          label: "Explain how one target's approval would be delivered",
          args: { target: "app:example-books/post-entry" },
          outcome:
            "The line that answers, the priority level that gave it (`user-tool`, `user-action`, `user-prefix`, `app-default`, `user-default` or `none`), the resolved `channels` (empty with `channelsFixed` means the session chat surface only; without it, the whole owner route), the `urgency`, `ttlMs` and `onUndelivered` hints, the level that fixed each field, and the table's load-time warnings.",
        },
      ],
      returns:
        "`principal` (the owner unless named), `target`, `matchedKey` (the key that answered, when one did), `source` (the priority level), `resolved` (`channels`, `channelsFixed`, `urgency`, `ttlMs`, `onUndelivered`), `fields` (per resolved field, the level and key that fixed it), and `warnings` (the same load-time warnings a boot reports, e.g. a channel not present in `reach.routes.owner`).",
      pitfalls: [
        "Read-only, and deliberately the only routing surface reachable from a session: there is no tool that writes the routing table. The operator writes it with `agentproto approvals routing set|unset <target>` (an operator HTTP route under the daemon's bearer token), and `config_set` refuses the key on purpose.",
        "Each field resolves on its own: the first line on the ladder that writes it wins, so a line may pin only the mode, or only the channel. When no line fixes the channels (`channelsFixed` absent), the router falls back to the whole `reach.routes.owner` route; an explicit `channels: []` pins the session chat surface only, never to no control.",
      ],
      aip: [7],
    },
  },
})
