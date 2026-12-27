# Batch jobs: a durable batch service in the daemon

Date: 2026-12-27

Status: **implemented without MCP tools yet.** The service is wired into the
daemon; the `batch_*` tools, the cost guard and wake-up delivery follow in
their own changes. Scope: agentproto daemon (`packages/runtime`), English docs.

## 0. Why

`@agentproto/batch` already speaks the provider batch APIs and has a durable
item store (`BatchStore`). What the daemon lacked is an orchestrator: a place
that accepts a group of Messages-shaped requests on an API-key auth profile,
keeps the job's identity and state across daemon restarts, polls the provider
on the caller's behalf, and closes the job with counters and a results path.

A batch is a job, not a boolean on a synchronous call. It can take hours, so
it must not depend on the process or session that submitted it.

## 1. Contract

`BatchService.submit(input)` takes:

- `requests` (inline `BatchRequest[]`) or `requestsFile` (a JSONL file of
  `BatchRequest`, one per line — the form an agent uses for thousands of
  items). The file is capped (20 MB / 100 000 lines by default) and, when the
  daemon configures `requestsFileRoots` (the workspace and the agentproto home
  in the gateway), it must resolve inside one of those directories;
- `profileRef`: an API-key auth profile id (or `slot:<name>`), resolved like
  `model_complete`. Subscription (`oauth-bearer`) profiles are refused with
  `unsupported_for_batch`: their token is bound to its harness and provider
  batch APIs do not accept it. The profile's model allow-list is enforced per
  distinct request model;
- `onComplete`: the completion sink recorded on the job. Only `inbox` and
  `task` are accepted today; the other sink kinds are refused at submit until
  a delivery path exists;
- `maxCostUsd` (optional until the cost guard lands; the guard will make it
  mandatory), `label`, `idempotencyKey`, `resubmitExpired` (0 or 1, default 1)
  and `allowEmulation` (default false).

The driver is chosen from the profile endpoint: `anthropic` → Anthropic,
`openrouter` → OpenRouter, `openai` → OpenAI, `google`/`gemini` → Gemini,
`mistral` → Mistral. Any other endpoint is refused with
`unsupported_for_batch` unless `allowEmulation: true`, which runs through the
local queue at full price — never as a silent fallback pretending to be a
batch discount. The emulation still requires a stored credential at submit,
accepts only the text subset it can carry faithfully (no tools, non-text
blocks or output-altering fields: they are rejected as `invalid_input`), runs
in the background so `submit` returns immediately, and exposes `resume()` so
the service continues an interrupted emulated batch after a restart. The work
it starts is bounded by an explicit lifecycle: `cancel()` records the batch as
canceled, `abort(handle)` stops one batch's workers without recording anything
(the batch stays resumable), and `abortAll()` waits for every run — the service
calls the last two from `closeJob()` and `stop()`.

`submit` never throws: validation, profile/credential, driver and persistence
failures all return an explicit failure result, and a provider batch whose
record cannot be persisted after submit is cancelled and removed.

The result of a successful submit is a job id plus `requestCount`,
`estimatedCostUsd` (once the guard exists), `deadlineAt`, `createdAt`, `state`
and `created` (false when an idempotency key returned an existing job).

## 2. Durability and layout

Under `<agentprotoHome>/batches/`:

- `<jobId>.json` — the job record (`BatchStore.registry()`): profile, driver,
  models, request count and customIds, deadline, resubmission budget, batch
  handles, counts, completion sink and results path;
- `<jobId>/manifest.json`, `requests.jsonl`, `results.jsonl` — the primary
  batch's item store (`BatchStore`). Every result, including results of a
  child resubmission batch, is appended to this one `results.jsonl`; the store
  dedupes by `customId` last-write-wins, so a resubmitted item's final result
  replaces its earlier `expired` line;
- `<childHandleId>/…` — the child batch's manifest and requests are kept too
  so the provider handle is inspectable, but the job's result stream is the
  primary `results.jsonl`.

The handle id minted by the driver is the job id. The record is persisted
before `submit()` returns it to the caller. At daemon boot, `BatchService.start()`
reads every open job and resumes polling it; a daemon restart loses nothing,
unlike a tool job. A resumable driver (the local-queue emulation) gets
`resume()` called for its open batches after a restart; the OpenRouter driver
persists each provider sub-batch's `customIds` on `handle.provider.groups` so
a fresh process can still map a terminal batch without inline results to its
items.

Who starts and who stops is one place: `start()` arms the poller when an open
job exists, `stop()` disarms it, waits for the tick in flight, then aborts every
emulation run it holds and waits for their in-flight completions — nothing
appends to a results file or bills a provider after `stop()` resolves. The
aborted batches are left unfinished, so the next daemon resumes them instead of
closing them `failed/deadline`. A tick or a submit requested after `stop()` does
nothing (a submit answers `upstream_error`), and `start()` after `stop()`
re-arms the poller.

`stop()` is also a barrier over the caller mutations it admitted: a `submit()`
or `cancel()` that started before it is drained, not abandoned. A submit that
reaches the provider while the daemon is going down answers the shutdown error
and gives the batch back — its emulation run is aborted, the provider batch is
cancelled and whatever the store wrote for it is removed — because the caller
never learns the job id. A submit that notices the stop before it gets that far
does nothing at all. `cancel()` answers the same shutdown error once the service
is stopped.

That barrier is unconditional, on purpose: a provider call already in flight is
awaited rather than abandoned, so `stop()` (and the daemon teardown that awaits
it) waits for that call to return or to hit its own client timeout. Anything
weaker would let a batch keep writing under `<agentprotoHome>/batches/` after the
daemon considers itself gone.

The poller is disarmed last, behind a bumped generation. Two things arm it
without reading the registry: `stop()` never does, and `submitNew()` arms it
directly from the job it just saved (a read there can fail transiently and leave
an open job unpolled). Both bump the generation, so an open-jobs read still
pending from `start()`, from the last tick or from a `closeJob()` cannot arm or
disarm the poller behind them.

`idempotencyKey` is scoped to the resolved profile and to a fingerprint of
the requests and completion sink; it is checked against stored jobs and
in-flight submissions. A replay with the same inputs returns the existing job
without another provider call; a reused key with another profile, requests or
sink is refused as `invalid_input`.

## 3. Polling, expiry and deadline

One `BatchPoller` serves the whole daemon and only runs while an open job
exists (default tick 15 s; ticks never overlap). A provider/network error on a
tick leaves the job state untouched and is retried on the next tick; a
transient error on the deadline tick also leaves the job open for one more
poll instead of failing it. Poller activity updates are generation-guarded so
a stale open-jobs snapshot cannot stop the poller after a concurrent submit
saved a new job.

Mutations of one job are serialized by a per-job lock taken before the fresh
record is loaded: a poll tick and `cancel()` cannot interleave, and a canceled
job stays terminal. Idempotent submissions are serialized from the synchronous
entry (before any await), so concurrent replays with the same key reach the
provider once. The emulation driver keeps a cancellation token per run: cancel
marks it and appends the canceled results, workers check it before starting an
item, and every append goes through a per-batch lock that re-checks the token —
so a worker that completed while cancel was running either lands first (and is
then seen by cancel) or is dropped, never both. A job that reaches a terminal
state aborts its batch runs first, including the one a cancel just marked
ended, so no late result can arrive after the record is saved.

When a provider batch ends:

- results are drained and appended to the job's `results.jsonl`;
- items with outcome `expired` are resubmitted once (`resubmitExpired`,
  default 1) as a child batch attached to the same job, using the original
  request bodies; if persisting the child fails after the provider accepted
  it, the child is cancelled and its partial record removed, and the next tick
  retries;
- after the budget is spent, whatever expired remains stays counted as
  `expired` and the job closes `completed` with `missingCustomIds` listing
  those items.

The deadline is the provider window from `driver.capabilities.windowMs`
(24 h when the driver does not publish one) times `1 + resubmitExpired` — 48 h
by default. The deadline is applied only after a final poll/drain of the open
batches: a batch that settled at the deadline closes with its results, and
only items still unsettled close `failed` with `failureReason: "deadline"` and
`missingCustomIds`; results already received stay readable.

`cancel` asks the driver to cancel each open batch. A driver whose provider
does not support cancellation (OpenRouter) answers `unsupported` without
changing the job. A successful cancel closes the job `canceled` and records
cancelled results for items the provider had not settled.

## 4. Costs

`maxCostUsd` is mandatory: there is no batch without a ceiling. Before any
credential read, job write or provider call, `guardBatchCost` makes a high
estimate — input tokens from the text size at a generous 3 characters per
token plus per-request overhead, output counted at `max_tokens` — priced
through `calculateLLMCost(modelId, usage, { billing: "batch" })`. No tariff
lives in the daemon. A model without a published batch rate is refused with
`unpriced_route` unless `allowUnpriced: true`; an estimate above the ceiling
is refused with `cost_ceiling` and both amounts. A refusal writes no job and
calls no driver.

An expired resubmission goes through the same guard against what remains of
the ceiling (ceiling minus actual spend of the results received so far). A
refusal is recorded on the job as `resubmitRefusal` (`code`, `message`,
`estimatedCostUsd`, `remainingUsd`) and the job closes with the expired items
still listed.

When a job closes, the real cost is computed from the returned usage (input,
output and cache tokens per succeeded result) at the batch tariff, stored as
`actualCostUsd`, and appended to the usage journal as one line with
`billing: "batch"` and `source: "batch"`, keyed by `batchJobId` and grouped under
the job id where a session id would sit (a batch has no session of its own, and
its single line is its own cumulative reading). The journal reader and the
rollup accept both values, so the spend is visible to `readUsageJournalSessions`
and to the usage rollup: a rejected line would be a spend no report can see, and
it would also count as a torn write, which forces every session back to its
transcript. The line names a `model` only when the batch used exactly one — a
mixed-model batch has no single model, and a comma-joined key would land a bogus
row in the rollup's per-model grouping.

The append itself is **at-least-once**: it happens before the record carrying
`usageJournaled` is saved, so a process death between the two makes the retry
append the same `eventId` again. Readers dedupe by `eventId` (last write wins),
so totals are never doubled and the file can simply hold two identical lines.
Writing the flag first would lose the line on a crash, which is worse than a
duplicate the reader folds away.

## 5. Tools

`batch_submit`, `batch_status`, `batch_results`, `batch_cancel` and
`batch_list` are registered on the `/mcp` surface and belong to the `full`
profile (classified full-only, like `model_complete`). `batch_submit` is in
the detach floor (`job-submit`): it answers quickly with an id, so it is
never detached itself. Inline `requests` are capped at 200 items or 1 MB;
above that the tool requires `requestsFile`. `onComplete` defaults to the
calling session's inbox; only `inbox` and `task` are accepted. The hint tells
the caller not to poll and to finish its turn. Tools return named errors
(`invalid_input`, `profile_not_found`, `unsupported_for_batch`,
`credential_missing`, `cost_ceiling`, `unpriced_route`, `upstream_error`,
`unsupported` for cancellation). Existing tools, `model_complete` included,
gain no argument and change no behaviour.

## 6. Wake-up delivery (next change)

`onComplete` is persisted now and executed later: inbox/task delivery through
the existing report delivery path (`enqueuePrompt`).
