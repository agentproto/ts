# @agentproto/reach

## 0.6.1

### Patch Changes

- 8aef758: Approval cards show every field of the request, or say that part of it is missing.

## 0.6.0

### Minor Changes

- e27cbea: Register the `agentproto reach` CLI verb in the skill coverage manifest (as an exception pointing to `docs/cli/verbs/reach.md`), alongside the local REACH connect workflow and `agentproto reach connect|status|test`.
- e27cbea: Add the local REACH connect workflow and `agentproto reach connect|status|test`: the `connect/v1` descriptor contract in `@agentproto/reach`, the Telegram descriptor (getMe and getWebhookInfo check, polling with persisted cursor, private-chat pairing code, test card with required message-id binding and callback acknowledgement), the runtime orchestrator and `/reach` loopback routes (explicit consent before generating a code on the Linux plaintext file fallback, the announced storage backend frozen for the pairing write with refusal on change, journal recording the backend used so cleanup targets it, exclusive store lock using a complete temp file and atomic hard link with stale-lock and pid-reuse checks, unreadable-index suspension, pending staging cleanup retried until confirmed, cursor and test result persisted before announcing, bounded secret-store calls, bounded stop with deferred lock release after in-flight writes or live guard contention, and retry of timely test answers after transient save failures, one poller per bot, restart-safe status and test results), and the CLI verb with the masked credential prompt and plaintext-storage question or dedicated flag. `@agentproto/auth` tightens the Linux file fallback write (0600 temp file renamed into place, 0700 directory), adds forced-backend Linux operations, bounds Keychain / secret-tool calls with a timeout and abort signal, and refuses the macOS Keychain command-argument fallback on request.
- d5e2b6b: Approval previews of a free-form shape (a list of objects, a plain object, invented keys) now render as readable text instead of raw JSON: one block per list item with its first short field as a bold title and `label: value` lines, long texts as paragraphs with real line breaks, and literal `\n` sequences shown as real breaks. A free-form preview too long for one Telegram message becomes a short card (title, summary, one title per item, an honest cut count) with the button to the approval page; the approval page renders the same free-form preview as readable text. The Telegram card shows expiry as a readable date in the host machine's time zone with its abbreviation instead of an ISO timestamp, no longer prints the session id in the body, and lays deferral buttons one per row with long labels visibly shortened. Legacy `approvals.telegramApprovalCards` conversion keeps every channel of a mixed route in route order (with a load warning) instead of silently narrowing it to the Telegram entries. `approval_request` still accepts a preview outside `{ summary, sections }` and adds a `warning` naming the expected shape; the pinned payload and its hash are unchanged.

## 0.5.0

### Minor Changes

- 46e13c1: Add the CONVERSE contract (`converse/v1`) next to REACH: `ConverseInbound`, `ConverseOrigin` (with `author.verifiedBy`), `ConverseReply` with its audience, `ConverseCapabilities`, the normalized `undelivered` reasons, and strict parsers (`parseConverseInbound`, `parseConverseReply`, `parseConverseCapabilities`) plus origin-matching and capability checks. `ReachCapabilities` is unchanged.

## 0.4.0

### Minor Changes

- c15c118: New browser-safe sub-path `@agentproto/reach/preview`: the approval preview parser (`reachContentFromPreview`, `isBareFileName`, `attachmentNameOf`) on its own, with no `node:` import, so a web UI can read a preview with the same rules as every channel. The main entry is unchanged.

## 0.3.1

### Patch Changes

- 282c2f0: Docs sync with current behavior: the REACH README documents the `ordinal` envelope field and the `ordinal?` field on the webhook `close` body; the `@agentproto/secrets-broker-local` README documents `openSession`'s optional `secrets` name list and `allowHosts`.

## 0.3.0

### Minor Changes

- 2ae5636: An approval nobody decided is presented to the human again, on a schedule the host configures, instead of waiting in silence. New `followups.represent` daemon config (off until the block is present; generic example defaults for what it omits): `steps` (delays after the previous presentation), `maxPerDay` (reminders per human per local day; the first presentation is never held back or counted), `quietHours` with an IANA `timezone` (nothing is sent inside it), `snoozes`, `maxSnoozes`, `dropLabel`. Each reminder replaces the previous presentation (closed `superseded`), says how old the request is and what it blocks, and keeps routing the answer to the approval's own judge. The human can also answer "later" (`snooze:<id>`, bounded per wait; re-dates the next presentation) or "drop it" (`drop`: closes the wait `dropped` and cancels the approval, never denies it); both come from the channel only, never from a tool an agent can call. When the calendar is used up the wait is listed in the review (`represent.review` in `followup_list`) and stays open: nothing closes it on silence. `@agentproto/reach`: `ReachEnvelope.ordinal` (dedupe identity is `(dedupeKey, ordinal)`) and the `superseded` close outcome. `@agentproto/reach-telegram`: the approval bridge gains `waitActions` (later / drop buttons carrying the wait id), `announce(id, { ordinal, preface })` and `supersede(id)`; a tap on a replaced card still reaches the same approval.

## 0.2.1

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.2.0

### Minor Changes

- b1a0a76: Approvals: new transition `pending -> cancelled` (AIP-7 reach amendment). The producer of a request cancels its own pending request, optionally naming the replacement with `supersedeBy`, through `engine.cancel`, the `approval_cancel` MCP tool and `POST /approvals/:id/cancel`. A cancel is never a signature and never consumable (`approval_consume` answers `approval_not_approved`); it appends an `approval.cancelled` audit event and emits the event of the same name, and a request that is not pending is refused with `approval_not_pending`. The REACH router closes announced cards with the new outcome `cancelled` (`ReachCloseOutcome`), and the Telegram bridge shows the card as cancelled. Older records read unchanged.
- 7de42f8: Extract the Telegram reach adapter into `@agentproto/reach-telegram`. The approval card bridge, the pending-permission bridge and the attachments classifier move out of the runtime behind `ReachAdapter` seams (moved, not rewritten), while the runtime keeps only the approvals registry and ids. The engine's open-card state becomes generic per adapter (`putAdapterState`/`getAdapterState`; existing `telegram-card.json` files on disk are still read), and `decideByChannel` + `adapterChannels` replace `decideTelegram`: a decision is taken as a channel the request declared, with the same AIP-7 signature and single consumption, and the engine keeps refusing channels the host has not enabled. A new inbound path (`applyReachAnswer`) applies an adapter's answer to the judge of its subject: an approval is decided by the engine only through a declared surface, a parked permission is resolved by `respondPermission`, and anything unrecognized fails closed and leaves the subject pending. The shared attachment core (reading, resolution, the 50 MB limit) moves to `@agentproto/reach` so the files HTTP route and the adapter use one implementation.

  Note for release notes: on `GET /approvals/:id`, the decision record's `telegramUserId` field is generalized to `actorId` (the verified user id of whoever decided, whatever the surface). The AIP-53 approval-link claim keeps its `telegramUserId` wire name.

### Patch Changes

- 31c4639: Use a generic example name in comments, tests and docs. No behavior change.
- 5810205: Telegram approval cards no longer print `preview.presentation` as a text line (it is a presentation preference, read only to choose the card form), and sections written with `body` are accepted as an alias of `text` by the shared preview parser, so the card and the approval page agree.
- d4fc593: Weekly dependency refresh (minor-patch).

## 0.1.0

### Minor Changes

- d1b04e3: One rule for an attachment's name (`attachmentNameOf`, exported from reach): a string, or an object's first non-empty `name`, `filename` or `fileName`. The REACH preview parser and the Telegram approval card now read the CRM app's `{ filename, mimeType }` attachments, so the `Files:` line appears.
- 8e5c9a8: New REACH adapter kind `chat-sdk`, in the new optional package `@agentproto/reach-chat-sdk` (Chat SDK `chat`, `@chat-adapter/whatsapp` and `@chat-adapter/state-memory`, all pinned to 4.44.0). First platform: WhatsApp Cloud API, `tell` only, outbound only. A route entry `{ id, kind: "chat-sdk", platform: "whatsapp", to, whatsapp: { phoneNumberId, accessToken }, timeoutMs? }` posts one text (the summary, then each link on its own line, capped at 4096 characters) and answers `delivered`, `deduped`, `undelivered(outside-24h-window)` on Meta error 131047, `failed(maybe-sent)` once the post started, `failed(send-failed)` before it, or `failed(timeout)` (default 10 s). An `ask` answers `undelivered(ask-not-supported)` with no request, so the route goes on to the floor. No token, phone number id, recipient or Meta error text is put in a receipt or a log line.

  `@agentproto/reach` adds `ReachChatSdkRouteEntry` to the `ReachRouteEntry` union. `@agentproto/runtime` accepts the entry in `reach.routes.*`, redacts `whatsapp.accessToken` to `{ set: true }` in `config_get`, lists the package under `optionalDependencies` and imports it only when the owner route names a `chat-sdk` entry (otherwise such an entry is skipped `chat-sdk-not-installed`). A route made only of `chat-sdk` entries cannot acknowledge an approval, so it starts no router and the Telegram bridge keeps announcing on its own.

- af8e0db: New package `@agentproto/reach`, the REACH contract (`reach/v1`) with zero runtime dependency. It has the `ReachMessage`, `ReachReceipt`, `ReachAdapter`, `ReachCapabilities`, `ReachRouteEntry` and `ReachAnswer` types, `reachContentFromPreview` (approval preview to message content), a strict `parseReachReceipt`, and `runReachConformance`, a check a webhook receiver can run in its own tests.

  The daemon gets an opt-in REACH router. With `reach.routes.owner` set, each `approval:requested` becomes one message that goes to the route's adapters in order (`webhook`: a signed POST answered by a receipt; `telegram`: the existing approval card bridge) until one answers `delivered`, `deferred` or `deduped`. Every attempt is appended to the approval's `reach.json`. If no adapter acknowledges, the daemon emits `reach:undelivered` and logs `reach: undelivered <id>`. A watchdog sends any pending approval that has no acknowledgement after 60 s through the last `telegram` entry and logs `reach: MISSING <id>`. A decided or expired approval closes the webhook that acknowledged it. `POST /approvals` and `approval_request` accept `reach: false | { urgency }`, and the MCP tool does not accept `urgency: "now"`. `config_get` never shows the webhook `secret`. Without `reach` config the behaviour is unchanged.
