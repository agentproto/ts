import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` (sandbox_list, sandbox_gc, sandbox_checkpoint_gc,
 * sandbox_checkpoint_gc_status), `sandbox-attach.ts`, `sandbox-exec.ts`
 * (limits), `egress-health-report.ts`, `docs/cli/verbs/sandbox.md` (CLI).
 */
export const sandboxToolDoc = defineToolFamilyDoc({
  family: "sandbox",
  title: "Sandbox boxes: inventory, attach, one-shot exec and cleanup",
  summary:
    "List the boxes your sandbox providers hold, attach to one, run a single command in a box, read the egress address pool, and reap orphan boxes and stale checkpoint refs.",
  whenToUse: [
    "Run one test gate or script in a throwaway or existing box without moving the whole agent session into it.",
    "Find out which boxes a provider still holds (and charges for), then reap the orphans.",
    "Get a durable, token-gated MCP descriptor for a box that already exists.",
    "Clean up the `agentproto-checkpoint/*` refs a dead sandbox left on a repo's remote.",
  ],
  workflow: [
    "Call `list_sandbox_providers` (and `setup_sandbox_provider` if one needs credentials) to get a provider slug.",
    "`sandbox_list` shows each box's provider and id; pass that `sandboxId` to `sandbox_exec` or `sandbox_attach`.",
    "`sandbox_exec` without `sandboxId` boots an ephemeral box and always tears it down; with `sandboxId` it leaves the box as found.",
    "Commands on a sandbox with an active operator-managed GitHub grant receive Git and GitHub CLI placeholder credentials in their process environment. The host rejects legacy GitHub credential environment variables while the grant exists.",
    "`sandbox_gc` and `sandbox_checkpoint_gc` are dry runs until `apply: true`; review the candidates first. A long checkpoint sweep returns a `jobId` to poll with `sandbox_checkpoint_gc_status`.",
  ],
  cliCommands: [
    {
      verb: "sandbox",
      command: "agentproto sandbox list --json",
      note: "Prints the daemon's sandbox ledger (boxes it booted, reconnected or paused). `sandbox rm <sandboxId>` forgets an entry and has no MCP tool.",
    },
    {
      verb: "sandbox",
      command: "agentproto sandbox exec e2b --cwd /home/user -- npm test",
      note: "Same as `sandbox_exec`; `attach`, `gc`, `checkpoint-gc` and `egress-health` map to the tools of the same name.",
    },
    {
      verb: "sandbox",
      command: "agentproto sandbox egress-health --probe <model>",
      note: "Re-probes every egress slot by booting one box each. The MCP tool only reads the stored state.",
    },
  ],
  seeAlso: ["worktree", "branch-gc"],
  tools: {
    sandbox_list: {
      effect: "read",
      examples: [
        {
          label: "Every box of every concrete provider",
          args: {},
          outcome: "Returns the deduplicated boxes tagged with their provider, plus `totals`, `notScanned` and `errors`.",
        },
        {
          label: "One provider with usage windows",
          args: { providers: ["e2b"], includeUsage: true, from: "2026-11-30T00:00:00Z", to: "2026-12-01T00:00:00Z" },
          outcome: "Same list for `e2b`, joined with its usage windows; `totals` sums active, vcpu and gib seconds and EUR cost.",
        },
      ],
      returns: "Boxes (`provider`, `id`, state), `totals`, and per-provider `notScanned` / `errors`.",
      pitfalls: [
        "A provider that is unavailable or cannot enumerate its boxes is reported in `notScanned` or `errors`; it never fails the call, so an empty list can mean \"not scanned\".",
        "`totals.costPartial` is true when a window has no cost model: the cost sum is then a lower bound.",
        "With `includeUsage` and no `from`/`to`, the window is the last 24 hours.",
      ],
    },
    sandbox_attach: {
      effect: "write",
      examples: [
        {
          label: "Attach to an existing box and keep it awake",
          args: { provider: "e2b", sandboxId: "<sandbox-id>", keepAlive: true },
          outcome: "Returns `{ descriptor, mcpConfig }`: the box's `mcpUrl`, a `token`, `authHeaders`, `allowOrigin`, plus a paste-ready `.mcp.json` entry.",
        },
      ],
      returns: "`descriptor.mcpUrl`, `descriptor.token` / `authHeaders` and `mcpConfig`. On failure `{ error, code }`.",
      pitfalls: [
        "`keepAlive: true` makes the daemon renew the box's lease (for providers that report one) and resume it if the provider paused it, emitting `sandbox:unexpected-pause`. Nothing caps that spend: call again with `keepAlive: false` to stop.",
        "The descriptor carries a secret: treat `token`, `authHeaders` and `mcpConfig` as credentials and do not log or repeat them.",
        "It resumes the box and never stops or pauses it. A provider that cannot return a token-gated URL is refused with `sandbox_attach_ungated` instead of handing out an open one.",
        "Failure codes: `sandbox_provider_not_found`, `sandbox_no_connect` (the provider can only boot fresh boxes), `sandbox_attach_failed`, `sandbox_attach_ungated`.",
      ],
    },
    sandbox_exec: {
      effect: "external",
      examples: [
        {
          label: "Run a test gate in a throwaway box",
          args: { provider: "e2b", command: "npm test", cwd: "/home/user/repo", timeoutMs: 300000 },
          outcome: "Boots an ephemeral box, runs the command, tears the box down, and returns the exit code with captured stdout and stderr.",
        },
        {
          label: "Run in an existing box with a stored credential and a shipped script",
          args: {
            provider: "e2b",
            sandboxId: "<sandbox-id>",
            command: "bash /home/user/run.sh",
            envProfiles: { API_TOKEN: "team-primary" },
            files: [{ path: "/home/user/run.sh", content: "echo ok\n" }],
          },
          outcome: "Writes the file into the box, runs the command with `API_TOKEN` set from that auth profile, and leaves the box as found.",
        },
      ],
      returns: "The command's exit code, stdout and stderr (each truncated with a marker past 20000 characters).",
      pitfalls: [
        "`cwd` is a path INSIDE the box, never a host path.",
        "The command is limited to 16 KB, at most 32 `files` of 25 MB each are accepted, and env is limited to 32 KB: ship a large script with `files`.",
        "Put secrets in `envProfiles` (an auth profile id per env name), not in `env`, which passes through your context. A name present in both is rejected, and device targets do not support `envProfiles`.",
        "A non-zero exit code is a normal result, not a tool error. Without `timeoutMs` the command runs as long as the box lives. Cancelling the call (or disconnecting) destroys its ephemeral box, never one named by `sandboxId`, where a command already started keeps running.",
        "Not available to a session of an app.",
      ],
    },
    sandbox_egress_health: {
      effect: "read",
      examples: [
        {
          label: "Read the egress pool and the cooldowns for one model",
          args: { provider: "e2b", model: "<model-id>" },
          outcome: "Returns the pool's slots (id, public IP, boxes in use) with the active per-IP model cooldowns narrowed to that model.",
        },
      ],
      returns: "The slots and the active cooldowns; `ok: false` marks an error result.",
      pitfalls: [
        "It boots nothing, so it shows what was last learned. Re-probing every slot is the CLI `--probe` form and boots one box each.",
        "A slot whose address is cooling down for a model is skipped when a box boots with `egressIp: auto`.",
      ],
    },
    sandbox_gc: {
      effect: "external",
      examples: [
        {
          label: "Dry run: list the orphan boxes",
          args: {},
          outcome: "Returns `{ applied: false, candidates, providerErrors, scanned, notScanned, deleted, failed }`; nothing is deleted.",
        },
        {
          label: "Delete the orphans, boxes with a still-attached session included",
          args: { apply: true, includeAttached: true },
          outcome: "Deletes the candidates on their provider (forced) and lists them in `deleted` or `failed`.",
        },
      ],
      returns: "`candidates` (state, age, RAM when known), `deleted`, `failed`, `providerErrors`, `notScanned`.",
      pitfalls: [
        "Only `computer` is swept by default. `e2b` is never swept, even when named, because its account is shared: it is reported in `notScanned`.",
        "A box younger than the 15-minute grace window, or held by a live session, is never a candidate. `includeAttached` lifts only the check on a provider-side attached session.",
        "`apply: true` is irreversible: the box and its data are destroyed.",
      ],
    },
    sandbox_checkpoint_gc: {
      effect: "external",
      examples: [
        {
          label: "Dry run on the active workspace's repo",
          args: { repoRoot: "/path/to/repo" },
          outcome: "Returns the plan: every `agentproto-checkpoint/*` ref classed `safe`, `keep` or `unknown`, with a `summary`.",
        },
        {
          label: "Delete the safe refs, in the background",
          args: { repoRoot: "/path/to/repo", apply: true, wait: false },
          outcome: "Returns `{ jobId, status: \"running\" }` at once; poll it with `sandbox_checkpoint_gc_status`.",
        },
      ],
      returns: "The plan `summary` and refs, `applySummary` (deleted, skipped, failed) on an apply, `resultPath` of the full result, or a `jobId`.",
      pitfalls: [
        "`repoRoot` wins over `workspaceSlug`; with neither, the active workspace is used. `remote` defaults to `origin`.",
        "Only `safe` refs are ever deleted, and each is re-planned and re-classified just before its deletion. `keep` may be the only copy of some work.",
        "`wait: false`, or `waitMs` expiring, switches to a background job. The tool is absent from a daemon started without a checkpoint gc runner.",
      ],
    },
    sandbox_checkpoint_gc_status: {
      effect: "read",
      examples: [
        {
          label: "Poll a background sweep",
          args: { jobId: "scg_<id>" },
          outcome: "While running: status and elapsed time with `followUp.pollAfterMs`. When done: `summary`, `applySummary` and `resultPath`. When failed: the error.",
        },
      ],
      returns: "`status`, `summary`, `applySummary`, `resultPath`, `followUp.pollAfterMs` (30 s).",
      pitfalls: [
        "A job from an earlier daemon run is read back from its result file on disk; a job id with neither a live job nor a file is an error.",
      ],
    },
  },
})
