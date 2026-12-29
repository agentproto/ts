# @agentproto/batch

## 0.3.1

### Patch Changes

- 912dc41: The daemon gains the batch job service that turns `@agentproto/batch` into durable work an agent can submit and walk away from. `BatchService` accepts inline `BatchRequest`s or a JSONL `requestsFile` on an API-key auth profile (subscription profiles are refused with `unsupported_for_batch`), picks the native driver from the profile endpoint (Anthropic, OpenRouter, OpenAI, Gemini, Mistral) and refuses the full-price local queue unless `allowEmulation: true`. The job record, exact requests and results live under `<agentprotoHome>/batches/` through `BatchStore`, so a daemon restart re-attaches to open jobs instead of losing them; an `idempotencyKey` replayed returns the existing job without a second provider call. One poller for the whole daemon runs only while a job is open, retries provider errors on the next tick without changing state, resubmits `expired` items once in a child batch, and closes a job past its 48 h deadline as `failed` (`deadline`) with the list of missing `customId`s while received results stay readable. Results are read back paginated and keyed by `customId`; cancel reports `unsupported` cleanly for providers that do not support it. No MCP tool is registered yet: the `batch_*` tools, the cost guard and completion delivery come in the next changes. Design notes in `docs/design/batch-jobs.md`. The OpenRouter batch driver now also records each provider sub-batch's `customId` group on `handle.provider.groups` so a fresh process can still read terminal outcomes after a restart, and the local-queue emulation path validates its text-only subset instead of dropping unsupported fields, stops in-flight workers on cancel, and the service serializes per-job poll/cancel mutations and concurrent idempotent submits, retries transient errors on the deadline tick, and compensates failed child-batch persistence.

## 0.3.0

### Minor Changes

- 2389830: Add native text batch drivers for OpenAI, Gemini, and Mistral with job polling, cancellation, and per-item results. Support OpenAI output-file retention, Gemini and Mistral inline or file input, and configurable Mistral job timeouts.

  Document which routes the inference endpoint serves through its local queue and where to find the native drivers.

- f14cc9f: Expose batch capabilities, versioned references, normalized status, and per-item structured output errors. Add native batch metadata and usage pricing to the model catalog. Store inference endpoint batch records in the shared batch registry with fallback reads for existing records.

## 0.2.5

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.2.4

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.2.3

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.

## 0.2.2

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.2.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.2.0

### Minor Changes

- 4fb28be: Introduce `@agentproto/batch` — a unified batch-inference contract over provider Batch APIs (Anthropic Message Batches, OpenRouter Batch) plus a local-queue emulation for providers without native batch support. Supports submit, status polling, result collection, and cancellation with a driver-agnostic `BatchDriver` interface; includes durable filesystem store with resumption after crashes.

  Add optional `DistillBatchPort` capability to `@agentproto/corpus` for multi-item distillation in a single call, and implement batch distiller in `@agentproto/corpus-cli` with new `anthropic-batch` and `openrouter-batch` engines for the `corpus distill` command. Both existing `DistillPort` single-item and new batch paths are fully supported and tested.
