import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `batch/service.ts` (submit, status, results, cancel, list; the
 * cost guard and estimates), `batch/tools.ts` (the five MCP tools),
 * `docs/design/batch-jobs.md`.
 */
export const batchToolDoc = defineToolFamilyDoc({
  family: "batch",
  title: "Batch jobs",
  summary:
    "Submit a group of text requests to a provider batch API, end your turn, and read the job and its results later.",
  whenToUse: [
    "Many independent text-only requests (at least a few dozen) are expected tomorrow, not in the hour.",
    "A batch of work would otherwise occupy several subscription sessions in parallel.",
    "You have an API-key auth profile on a provider with a native batch API (Anthropic, OpenRouter, OpenAI, Gemini, Mistral).",
  ],
  workflow: [
    "Prepare the requests (JSONL `requestsFile` for more than 200 items or 1 MB) and pick an API-key `profileRef` from `auth_profile_list`.",
    "Call `batch_submit` with `maxCostUsd`; it returns `jobId`, `requestCount`, `estimatedCostUsd`, `deadlineAt` and a `hint` to stop polling.",
    "End your turn. The daemon's poller follows the job; no agent needs to poll.",
    "Read `batch_status` and `batch_results` (paginated, keyed by `customId`; results are also in the `resultsPath` JSONL). `batch_list` shows jobs, `batch_cancel` stops one.",
  ],
  cliCommands: [],
  seeAlso: ["model-complete", "auth-profile", "account-health"],
  tools: {
    batch_submit: {
      effect: "external",
      examples: [
        {
          label: "Submit two requests inline",
          args: {
            profileRef: "team-openai",
            maxCostUsd: 0.5,
            requests: [
              {
                customId: "doc-1",
                body: {
                  model: "gpt-4o",
                  max_tokens: 256,
                  messages: [{ role: "user", content: "Summarize this paragraph." }],
                },
              },
            ],
          },
          outcome: "Returns `{ jobId, requestCount, estimatedCostUsd, deadlineAt, hint }`; the job runs on the provider.",
        },
      ],
      returns:
        "`{ jobId, requestCount, estimatedCostUsd, deadlineAt, hint }`. On failure an error result `{ error, message }` with `error` one of `invalid_input`, `profile_not_found`, `profile_disabled`, `model_not_allowed`, `slot_exhausted`, `unsupported_for_batch`, `credential_missing`, `cost_ceiling`, `unpriced_route`, `upstream_error`.",
      pitfalls: [
        "`maxCostUsd` is mandatory; the submission is refused (`cost_ceiling`) when the high estimate passes it, or (`unpriced_route`) when the model has no published batch rate unless `allowUnpriced: true`.",
        "Only API-key auth profiles work: subscription profiles are refused with `unsupported_for_batch`. The full-price local queue needs `allowEmulation: true`.",
        "Inline requests are capped at 200 items or 1 MB; use `requestsFile` above that. Duplicate `customId`s are refused.",
        "The same `idempotencyKey` returns the existing job without a second provider call. `onComplete` defaults to this session's inbox; only inbox and task sinks are accepted today.",
        "A job has a 48 h deadline (provider window plus one expiry resubmit): past it the job closes `failed` with `deadline` and the missing `customId`s.",
      ],
    },
    batch_status: {
      effect: "read",
      examples: [
        {
          label: "Read one job",
          args: { jobId: "b_01J00000000000000000000000" },
          outcome: "Returns the job summary: state, counters, estimated/actual cost, deadline, `missingCustomIds` and `resultsPath`.",
        },
      ],
      returns:
        "The job: `jobId`, `state` (`in_progress`, `completed`, `failed`, `canceled`), optional `failureReason` (`deadline`, `upstream`, `canceled`), `counts` (`processing`, `succeeded`, `errored`, `canceled`, `expired`), cost fields, `deadlineAt`, `missingCustomIds`, `resubmitRefusal` when a resubmission was refused, and `resultsPath`.",
      pitfalls: [
        "Do not poll in a loop: the daemon polls the provider. Read the job when you need its result.",
        "`expired` is not a failure: the service resubmits expired items once in a child batch unless `resubmitExpired: 0` or the remaining ceiling refuses it.",
      ],
    },
    batch_results: {
      effect: "read",
      examples: [
        {
          label: "First page of results",
          args: { jobId: "b_01J00000000000000000000000", limit: 20, offset: 0 },
          outcome: "Returns `{ jobId, state, counts, resultsPath, total, offset, limit, results }` with results keyed by `customId`.",
        },
      ],
      returns:
        "The page and its summary: `jobId`, `state`, `counts`, `resultsPath`, `total`, `offset`, `limit`, optional `nextOffset`, and `results` (one `BatchResult` per `customId`, outcome `succeeded`, `errored`, `canceled` or `expired`).",
      pitfalls: [
        "Results are keyed by `customId`, never by position; pass `customId` to read one item.",
        "Large result sets stay in the JSONL at `resultsPath`; the tool returns one page (default 50, max 200).",
      ],
    },
    batch_cancel: {
      effect: "write",
      examples: [
        {
          label: "Cancel an open job",
          args: { jobId: "b_01J00000000000000000000000" },
          outcome: "Returns `{ ok: true, jobId, state: \"canceled\", cancelled, counts }`; an unsupported provider answers `{ error: \"unsupported\" }`.",
        },
      ],
      returns: "`{ ok, jobId, state, cancelled, counts? }`; on failure `{ error, message }` with `error` `unsupported`, `upstream_error` or `job_not_found`.",
      pitfalls: [
        "OpenRouter's batch API does not support cancellation: `batch_cancel` answers `unsupported` and leaves the job unchanged.",
        "Items the provider had not settled are recorded as `canceled` so the job closes cleanly.",
      ],
    },
    batch_list: {
      effect: "read",
      examples: [
        {
          label: "Completed jobs",
          args: { state: "completed", limit: 10 },
          outcome: "Returns `{ jobs }`: job summaries newest first, without results.",
        },
      ],
      returns: "`{ jobs }`: job summaries newest first. Read one job with `batch_status` and its results with `batch_results`.",
      pitfalls: ["Jobs are kept under `<agentprotoHome>/batches/`; results are not inlined in the list."],
    },
  },
})
