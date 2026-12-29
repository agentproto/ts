# @agentproto/reach-telegram

## 0.4.0

### Minor Changes

- e27cbea: Register the `agentproto reach` CLI verb in the skill coverage manifest (as an exception pointing to `docs/cli/verbs/reach.md`), alongside the local REACH connect workflow and `agentproto reach connect|status|test`.
- e27cbea: Add the local REACH connect workflow and `agentproto reach connect|status|test`: the `connect/v1` descriptor contract in `@agentproto/reach`, the Telegram descriptor (getMe and getWebhookInfo check, polling with persisted cursor, private-chat pairing code, test card with required message-id binding and callback acknowledgement), the runtime orchestrator and `/reach` loopback routes (explicit consent before generating a code on the Linux plaintext file fallback, the announced storage backend frozen for the pairing write with refusal on change, journal recording the backend used so cleanup targets it, exclusive store lock using a complete temp file and atomic hard link with stale-lock and pid-reuse checks, unreadable-index suspension, pending staging cleanup retried until confirmed, cursor and test result persisted before announcing, bounded secret-store calls, bounded stop with deferred lock release after in-flight writes or live guard contention, and retry of timely test answers after transient save failures, one poller per bot, restart-safe status and test results), and the CLI verb with the masked credential prompt and plaintext-storage question or dedicated flag. `@agentproto/auth` tightens the Linux file fallback write (0600 temp file renamed into place, 0700 directory), adds forced-backend Linux operations, bounds Keychain / secret-tool calls with a timeout and abort signal, and refuses the macOS Keychain command-argument fallback on request.
- d5e2b6b: Approval previews of a free-form shape (a list of objects, a plain object, invented keys) now render as readable text instead of raw JSON: one block per list item with its first short field as a bold title and `label: value` lines, long texts as paragraphs with real line breaks, and literal `\n` sequences shown as real breaks. A free-form preview too long for one Telegram message becomes a short card (title, summary, one title per item, an honest cut count) with the button to the approval page; the approval page renders the same free-form preview as readable text. The Telegram card shows expiry as a readable date in the host machine's time zone with its abbreviation instead of an ISO timestamp, no longer prints the session id in the body, and lays deferral buttons one per row with long labels visibly shortened. Legacy `approvals.telegramApprovalCards` conversion keeps every channel of a mixed route in route order (with a load warning) instead of silently narrowing it to the Telegram entries. `approval_request` still accepts a preview outside `{ summary, sections }` and adds a `warning` naming the expected shape; the pinned payload and its hash are unchanged.

### Patch Changes

- 827cf87: A Telegram approval that must be reviewed on the approval page
  (`presentation: "webview"`, or files the chat does not receive) no longer gets
  an Approve / Refuse button when no page address is configured: the chat shows a
  notice to open the page, and the request stays pending for another channel.
  The full-text fallback offers a decision only when the whole request reached the
  chat: a fragment that failed to send, or text left out by the message cap,
  leaves the last message without Approve / Refuse and says so.
- Updated dependencies [e27cbea]
- Updated dependencies [e27cbea]
- Updated dependencies [d5e2b6b]
  - @agentproto/reach@0.6.0

## 0.3.4

### Patch Changes

- Updated dependencies [46e13c1]
  - @agentproto/reach@0.5.0

## 0.3.3

### Patch Changes

- 50cdba7: Device grants get their three routes, on the own origin of an app served on its own origin only: `POST /apps/<id>/device-grant/request`, `exchange` and `revoke`. The edge lets them through with POST and that origin's `Origin` only, and refuses them on the usual host; an app not served on its own origin gets `device_grant_app_not_isolated`. A request opens one approval of a new reserved kind, `app_device_grant`, that only the daemon's routes can open (an in-memory mark, like `rules_change`) and only the owner in person can answer: no rule, delegate, timer or session answers it. Its requester is a new kind, `{ appDevice: { appId, deviceId } }`: the page that asked, never the operator or a session, and it opens no other kind. The operator cannot consume or withdraw such a request (not even with its override), an operator's call never finds its yes, and its no binds no one else; the approval card names it as a page of the app, not the operator. Its card shows the app, the short key fingerprint and the 12-hour duration in the preview's `summary` and `sections`, the format every approval surface reads, with no other key; the page's label is cleaned, bounded and shown in a section titled as not verified. One request open per app, at most one a minute. The grant is written only on the owner's yes, once. `exchange` checks the grant before the signature and its nonce, and returns a short in-memory token (at most 15 minutes, never past the grant). A request that carries the `x-agentproto-app-device` header and is not a valid device caller of the app it is addressed to is refused with 403 `device_token_refused`, in one place, for every route and `/mcp`. Requests, creations, exchanges, refusals and revocations are logged with public ids and the short fingerprint only. The standalone bridge never tries an operator session on an app's own host. The request lives 5 minutes and is kept apart on disk (an `apd_` id under `.ephemeral/`, a folder no loader reads, pruned after a day): a restart closes it, it is never reused, and a daemon that predates this kind never loads it. Every reading that tells the operator apart from other requesters (the approval card, the readable card, the requester checks, the wake target, the audit actor) now goes through one exhaustive switch (`approvals/requester.ts`), so none of them infers the operator from a missing session id; the readings that only look for a session are left as they are. The approval panel names a device requester as a page of the app, not the operator, and offers no Approve button for a requester it does not recognise, for a request that names no requester, or for one whose content is withheld; the phone card does the same in its footer. A valid device token is refused for now, with 403 `device_token_not_supported_here`, on the routes that act (`tool-call`, `link-auth`, `external-blob`), and nothing is called. After a no or an unanswered request, the app waits 15 minutes before asking again, with any key, doubled each time, up to 12 hours; a yes starts the count afresh. What the daemon keeps in memory for a request or a grant is dropped once it ends (a decision, an expiry, a withdrawal, a revocation, the end of the grant), at the next call or within a minute.

## 0.3.2

### Patch Changes

- Updated dependencies [c15c118]
  - @agentproto/reach@0.4.0

## 0.3.1

### Patch Changes

- Updated dependencies [282c2f0]
  - @agentproto/reach@0.3.1

## 0.3.0

### Minor Changes

- 2ae5636: An approval nobody decided is presented to the human again, on a schedule the host configures, instead of waiting in silence. New `followups.represent` daemon config (off until the block is present; generic example defaults for what it omits): `steps` (delays after the previous presentation), `maxPerDay` (reminders per human per local day; the first presentation is never held back or counted), `quietHours` with an IANA `timezone` (nothing is sent inside it), `snoozes`, `maxSnoozes`, `dropLabel`. Each reminder replaces the previous presentation (closed `superseded`), says how old the request is and what it blocks, and keeps routing the answer to the approval's own judge. The human can also answer "later" (`snooze:<id>`, bounded per wait; re-dates the next presentation) or "drop it" (`drop`: closes the wait `dropped` and cancels the approval, never denies it); both come from the channel only, never from a tool an agent can call. When the calendar is used up the wait is listed in the review (`represent.review` in `followup_list`) and stays open: nothing closes it on silence. `@agentproto/reach`: `ReachEnvelope.ordinal` (dedupe identity is `(dedupeKey, ordinal)`) and the `superseded` close outcome. `@agentproto/reach-telegram`: the approval bridge gains `waitActions` (later / drop buttons carrying the wait id), `announce(id, { ordinal, preface })` and `supersede(id)`; a tap on a replaced card still reaches the same approval.

### Patch Changes

- Updated dependencies [2ae5636]
  - @agentproto/reach@0.3.0

## 0.2.1

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/reach@0.2.1

## 0.2.0

### Minor Changes

- 7de42f8: Extract the Telegram reach adapter into `@agentproto/reach-telegram`. The approval card bridge, the pending-permission bridge and the attachments classifier move out of the runtime behind `ReachAdapter` seams (moved, not rewritten), while the runtime keeps only the approvals registry and ids. The engine's open-card state becomes generic per adapter (`putAdapterState`/`getAdapterState`; existing `telegram-card.json` files on disk are still read), and `decideByChannel` + `adapterChannels` replace `decideTelegram`: a decision is taken as a channel the request declared, with the same AIP-7 signature and single consumption, and the engine keeps refusing channels the host has not enabled. A new inbound path (`applyReachAnswer`) applies an adapter's answer to the judge of its subject: an approval is decided by the engine only through a declared surface, a parked permission is resolved by `respondPermission`, and anything unrecognized fails closed and leaves the subject pending. The shared attachment core (reading, resolution, the 50 MB limit) moves to `@agentproto/reach` so the files HTTP route and the adapter use one implementation.

  Note for release notes: on `GET /approvals/:id`, the decision record's `telegramUserId` field is generalized to `actorId` (the verified user id of whoever decided, whatever the surface). The AIP-53 approval-link claim keeps its `telegramUserId` wire name.

- 617bfd1: A parked tool permission is now a REACH `ask` (`ref` = the permission id, options = the driver's, preview built by the host: tool, session, input). With a `reach.routes.owner` route on, the router sends it down the same route and the same Telegram adapter as an approval, and a tap is applied to the permission judge through `applyReachAnswer`; a surface the host did not declare for permissions (`ReachAnswerJudges.permissions.channels`, now required) decides nothing. Fail closed is unchanged: no ask, no answer, or an unknown option leaves the permission parked until its own timeout, and no AIP-7 signature is involved. `createPermissionTelegramBridge` gains `announce(permissionId, content?)`, `announceOnRequested` and an `answer` hook; without a route the bridge announces on its own as before.

### Patch Changes

- b1a0a76: Approvals: new transition `pending -> cancelled` (AIP-7 reach amendment). The producer of a request cancels its own pending request, optionally naming the replacement with `supersedeBy`, through `engine.cancel`, the `approval_cancel` MCP tool and `POST /approvals/:id/cancel`. A cancel is never a signature and never consumable (`approval_consume` answers `approval_not_approved`); it appends an `approval.cancelled` audit event and emits the event of the same name, and a request that is not pending is refused with `approval_not_pending`. The REACH router closes announced cards with the new outcome `cancelled` (`ReachCloseOutcome`), and the Telegram bridge shows the card as cancelled. Older records read unchanged.
- 5810205: Telegram approval cards no longer print `preview.presentation` as a text line (it is a presentation preference, read only to choose the card form), and sections written with `body` are accepted as an alias of `text` by the shared preview parser, so the card and the approval page agree.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [b1a0a76]
- Updated dependencies [31c4639]
- Updated dependencies [7de42f8]
- Updated dependencies [5810205]
- Updated dependencies [d4fc593]
  - @agentproto/reach@0.2.0
