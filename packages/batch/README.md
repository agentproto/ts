# @agentproto/batch

One contract over provider batch-inference APIs — submit N Anthropic
Messages-shaped requests, poll, and collect results keyed by `custom_id`,
without caring which provider runs them. No SDK deps: raw `fetch` + zod.

## Why

Batch APIs accept groups of requests for asynchronous processing, often
with dedicated throughput limits and token rates. The `BatchDriver`
contract gives callers one way to submit requests, follow a job, and
retrieve results across providers.

## The contract

```ts
interface BatchDriver {
  readonly id: string
  submit(requests: readonly BatchRequest[], opts?: BatchSubmitOptions): Promise<BatchHandle>
  status(handle: BatchHandle): Promise<BatchStatus>
  results(handle: BatchHandle): AsyncIterable<BatchResult>
  cancel(handle: BatchHandle): Promise<void>
}
```

- `BatchRequest = { customId, body: MessagesBody }` — `body` is the same
  Anthropic Messages shape you'd send synchronously.
- `BatchHandle.id` is ours (`b_<ulid>`), stable across process restarts;
  `provider.batchIds` is whatever the underlying API assigned (a driver may
  fan out to several — see OpenRouter below).
- Read results by `customId`. Providers may return results in arbitrary order.
- `expired` identifies an item that missed the provider's completion window.
  Use `expiredCustomIds(results)` to find the items eligible for resubmission.

```ts
import {
  anthropicBatchDriver,
  pollUntilEnded,
  collectResults,
  expiredCustomIds,
} from "@agentproto/batch"

const driver = anthropicBatchDriver({ apiKey: process.env.ANTHROPIC_API_KEY! })
const handle = await driver.submit([
  { customId: "doc-1", body: { model: "claude-sonnet-5", max_tokens: 1024, messages: [...] } },
])
await pollUntilEnded(driver, handle, { onTick: s => console.error(s.counts) })
const results = await collectResults(driver, handle)
const toResubmit = expiredCustomIds(results.values())
```

Persist `toBatchReference(handle)` when you only need a versioned identity
for a stored handle. `normalizeBatchStatus(status)` exposes
`pending`, `completed`, and `failed` and keeps expired and canceled items
separate in `requestCounts`. The built-in drivers report these fields
alongside the original status fields. Check `driver.capabilities` for
optional operations such as listing and submitting with `webhookUrl`.
When all items share an output schema, pass each successful result to
`parseBatchOutput(result, schema)` to read `output` or `outputError` without
losing the original response.

## Pre-submit validation

`validateForBatch(request)` rejects fields a batch envelope can't carry —
`stream`, `speed`, `fallbacks`, `max_tokens < 1`, and a forced `tool_choice`
of `any`/`tool` — naming the offending `customId`. `validateBatchRequests`
also rejects duplicate `customId`s across a submit (results would be
ambiguous otherwise). Every driver's `submit()` runs this before talking to
a provider.

## Durable store

`BatchStore` persists a batch to `<stateDir>/batches/<id>/{manifest.json,
requests.jsonl, results.jsonl}` so it outlives the process — anyone with the
id can re-attach via `store.load(id)`. `stateDir` is an explicit constructor
option; this package never defaults to a real home directory.

```ts
import { BatchStore } from "@agentproto/batch"
const store = new BatchStore({ stateDir: "/path/to/workspace/.batch" })
```

`store.registry(schema)` persists job metadata as
`<stateDir>/batches/<id>.json` alongside the item stores. It supports
reading an optional legacy directory and pruning records by age.
`BatchJob` and `CompletionSink` describe the job metadata and completion
destination an orchestrator can record. Executing a sink is the
orchestrator's responsibility.

## Drivers

### `anthropicBatchDriver({ apiKey, baseUrl?, fetch? })`

One provider batch per submit. `results()` streams `results_url`'s JSONL
line by line. `cancel()` posts the documented cancel endpoint.

### `openrouterBatchDriver({ apiKey, baseUrl?, fetch? })`

OpenRouter's batch API (beta) scopes one provider batch to one model, so a
submit with mixed models fans out to N provider batches — grouped by
`body.model`, one POST per group with `endpoint: "/v1/messages"` (Anthropic
body shape, passed through as-is). The request body's key order
(`endpoint`, `model`, `requests`) is intentional — OpenRouter stream-parses
it. `cancel()` throws `BatchUnsupportedError` rather than pretend it
works — OpenRouter's beta docs don't document one.

Status/count aggregation across a submit's provider batches is exact when
the driver instance that submitted is still resident (its per-group
`customId` lists are cached in memory); across a process restart the handle
carries the same per-group `customId` map in `provider.groups`, so `status()`
and `results()` still map terminal batches without inline results to their
items.

### `openaiBatchDriver({ apiKey, baseUrl?, fetch?, outputExpiresAfterSeconds? })`

Uploads JSONL to the OpenAI Batch API for `/v1/chat/completions`. The driver
streams the output and error files and supports cancellation. Use
`outputExpiresAfterSeconds` to set retention from 3,600 to 2,592,000
seconds from output file creation.

### `geminiBatchDriver({ apiKey, baseUrl?, fetch?, inputMode? })`

Submits one model per `batchGenerateContent` job. `inputMode` defaults to
`auto`, which uses inline requests below 20 MB and uploads a JSONL file
otherwise. Use `inline` or `file` to choose a transport explicitly. The
driver supports cancellation and collects results from the inline response
or the output file.

### `mistralBatchDriver({ apiKey, baseUrl?, fetch?, inputMode?, timeoutHours? })`

Submits one model per `/v1/chat/completions` batch job. The default `auto`
mode uses inline submission for fewer than 10,000 requests and at most
2.5 MiB. Larger jobs use a JSONL file. `timeoutHours` defaults to 24 and
accepts whole hours from 1 to 168. Timed-out items without a result are
reported as `expired`.

All three drivers accept the text subset of Messages, including system
text, user and assistant messages, output limits, and optional
`output_config.format` with `{ type: "json_schema", schema }`. They reject
tools and non-text input blocks before submitting. Pass a Zod schema to
`parseBatchOutput` to validate the returned JSON per item. These driver
options expect provider API keys.

### `localQueueDriver({ complete, concurrency?, store, retry? })`

Emulation for routes without a native driver. Runs every request through the injected
`complete(body)` with bounded concurrency, retrying a thrown
`RetryableCompletionError` (the signal a `complete` implementation uses for
a 429/5xx from its underlying provider) with backoff up to `retry.max`
attempts before recording a permanent `errored` result. Every result is
appended to `store` as it lands. The provider bills these requests at
standard token rates.

`submit()` runs every pending item to completion before resolving (there's
no external service to poll). If the process crashes mid-run, a fresh
`localQueueDriver` pointed at the same store can call the extra
`resume(handle)` method — not part of the shared `BatchDriver` contract — to
reload the original requests and re-run only the ones still missing a
result.

## Helpers

- `pollUntilEnded(driver, handle, { intervalMs?, timeoutMs?, onTick? })` —
  polls `status()` until `ended`/`failed`. Its default timeout is 24 hours.
  Set `timeoutMs` when waiting for a provider with a longer window.
- `collectResults(driver, handle)` — drains `results()` into a
  `Map<customId, BatchResult>`.

## What this package deliberately doesn't do

Daemon MCP/CLI tools and scheduled polling live outside this package.
`MessagesBody` uses the Anthropic Messages request shape.

## License

Apache-2.0
