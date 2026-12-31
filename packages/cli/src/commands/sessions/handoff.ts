/**
 * `agentproto sessions checkpoint | handoff | migrate`: snapshot a sandbox
 * session, hand its work off to a fresh session, or move it to a new box.
 * Moved verbatim out of `../sessions.ts`.
 */
import { parseArgs } from "node:util"
import {
  discoverDaemon,
  printNoDaemonError,
  httpPostJson,
} from "../_daemon-helpers.js"
import { describeSpawnFailure } from "../sessions.js"

export const CHECKPOINT_USAGE = `Usage:
  agentproto sessions checkpoint <id-or-name> [--note "<text>"] [--json]

Build and persist a structured context-continuity checkpoint for an agent
session, and print the path of the file it was written to
(~/.agentproto/sessions/<session-id>/checkpoints/<checkpoint-id>.json).
The session itself is not modified and its transcript is preserved.

Options:
  --note "<text>"   operator notes recorded in the checkpoint (decisions,
                    constraints) — they travel with it to the next agent
  --json            print the full daemon response ({checkpointId, path,
                    checkpoint})
`

export const HANDOFF_USAGE = `Usage:
  agentproto sessions handoff <id-or-name> --to <harness> [--model <id>]
                              [--profile <ref>] [--note "<text>"] [--keep-source] [--dry-run] [--json]

Hand a session's work to another harness without losing state: write a
checkpoint of the source session, then start a NEW session on <harness> whose
first prompt is that checkpoint. The new session gets the source's rights
(skills, secrets, model policy, tool filters, budgets, restart policy,
orchestrator scope, MCP mounts). The source session is stopped once the new
one is running, its crons are re-pointed to the new one, and the two are
linked via continuedTo / continuedFrom. MCP servers the source harness reads
from its own config are carried when the target harness takes them, else
listed as warnings. Sandbox, browser and cloud sessions are refused: use
\`sessions migrate\`.

Options:
  --to <harness>    target harness slug, e.g. codex, opencode, claude-code (required)
  --model <id>      model for the new session (default: carried from the source)
  --profile <ref>   auth profile (billing wallet) for the new session
                    (alias: --access-profile, the flag sessions start uses)
  --note "<text>"   operator notes appended to the checkpoint
  --keep-source     leave the source session running (default: stop it)
  --strict-mcp      refuse the handoff if any MCP server the target harness
                    cannot carry would be dropped (default: drop them and warn)
  --dry-run         print the checkpoint that would be handed over; nothing is
                    written, nothing is spawned. FIRST validates the same
                    eligibility chain the real handoff enforces — the target
                    harness resolves, and the access profile the new session
                    would use (given via --profile, or inherited from the
                    source) is eligible for the target adapter+route and
                    allows the model — and fails with the same error the real
                    run would give. The content is an approximate extraction
                    from the transcript: the source session is only asked to
                    summarise itself on the real handoff
  --json            print the full daemon response
`

export const MIGRATE_USAGE = `Usage:
  agentproto sessions migrate <id-or-name> [--sandbox <provider>] [--model <id>]
                              [--profile <ref>] [--discard-uncommitted] [--json]

Resume a sandbox session on a NEW box. The daemon takes a final checkpoint of
the old box when it is still alive (else uses the last recorded one), boots a
fresh box from the same workspace remote, restores the work branch plus the
uncommitted snapshot, carries the transcript over via a context checkpoint,
and finally stops the old box. Adapter, model and profile are kept unless
overridden.

When the checkpoint reports uncommitted files that never reached the remote,
migrate refuses and leaves the old box running (the error names the files and
where any private host copy was saved). Pass --discard-uncommitted to migrate
anyway, restoring only the commits that reached the remote.

Options:
  --sandbox <provider>   provider for the new box (default: same as the old one)
  --model <id>           model for the new session (default: carried over)
  --profile <ref>        auth profile (billing wallet) for the new session
  --discard-uncommitted  migrate even if uncommitted files were not delivered
  --json                 print the full daemon response
`

/** Shown when an older daemon's dry-run response carries no `approximateNote`. */
const HANDOFF_DRY_RUN_FALLBACK_NOTE =
  "approximate content: a dry run does not prompt the source session; the real handoff asks it to summarise itself first."

/** Pretty-print a daemon error from a checkpoint/handoff POST. */
function reportHandoffError(verb: string, id: string, err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err)
  if (/HTTP 404/.test(msg) && /no_such_session/.test(msg)) {
    process.stderr.write(`agentproto sessions ${verb}: no session "${id}".\n`)
    return 2
  }
  // The daemon's structured spawn refusals (HTTP 400 access_profile_* on
  // handoff/checkpoint — the dry-run eligibility gate fails with these
  // BEFORE any preview) are reframed with the same actionable hint
  // `sessions start` prints: code first, the daemon's own message (which
  // names the eligible stored profiles), then the flag guidance.
  process.stderr.write(`agentproto sessions ${verb}: ${describeSpawnFailure(msg)}\n`)
  return 1
}

function parseCheckpointArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { note: { type: "string" }, json: { type: "boolean" } },
  })
}

function parseMigrateArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      sandbox: { type: "string" },
      model: { type: "string" },
      profile: { type: "string" },
      "discard-uncommitted": { type: "boolean" },
      json: { type: "boolean" },
    },
  })
}

function parseHandoffArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      to: { type: "string" },
      model: { type: "string" },
      profile: { type: "string" },
      "access-profile": { type: "string" },
      note: { type: "string" },
      "keep-source": { type: "boolean" },
      "strict-mcp": { type: "boolean" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
  })
}

/**
 * `agentproto sessions checkpoint <id-or-name> [--note] [--json]` —
 * `POST /sessions/:id/checkpoint`.
 */
export async function runCheckpoint(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseCheckpointArgs>
  try {
    parsed = parseCheckpointArgs(args)
  } catch (err) {
    process.stderr.write(`agentproto sessions checkpoint: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  const { values, positionals } = parsed
  const id = positionals[0]
  if (!id || positionals.length > 1) {
    process.stderr.write(
      "agentproto sessions checkpoint: expected exactly one session id.\n" +
        '  Try: agentproto sessions checkpoint <id-or-name> [--note "<text>"]\n',
    )
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions checkpoint")
    return 2
  }
  const endpoint = report.found
  try {
    const r = await httpPostJson<{ checkpointId: string; path: string }>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}/checkpoint`,
      values.note !== undefined ? { notes: values.note } : {},
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(r, null, 2) + "\n")
    } else {
      process.stdout.write(`agentproto sessions checkpoint: ${r.checkpointId}\n  ${r.path}\n`)
    }
    return 0
  } catch (err) {
    return reportHandoffError("checkpoint", id, err)
  }
}

/**
 * `agentproto sessions handoff <id-or-name> --to <harness> [...]` —
 * `POST /sessions/:id/handoff`.
 */
export async function runHandoff(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseHandoffArgs>
  try {
    parsed = parseHandoffArgs(args)
  } catch (err) {
    process.stderr.write(`agentproto sessions handoff: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  const { values, positionals } = parsed
  const id = positionals[0]
  if (!id || positionals.length > 1) {
    process.stderr.write(
      "agentproto sessions handoff: expected exactly one session id.\n" +
        "  Try: agentproto sessions handoff <id-or-name> --to codex [--dry-run]\n",
    )
    return 2
  }
  if (!values.to) {
    process.stderr.write(
      "agentproto sessions handoff: --to <harness> is required.\n" +
        "  Try: agentproto sessions handoff " + id + " --to codex\n",
    )
    return 2
  }
  // `--access-profile` is the long alias of `--profile` — the same flag
  // `sessions start` uses, so one spelling works on every session verb.
  // Same value twice is fine; conflicting values are a usage error.
  if (
    values.profile !== undefined &&
    values["access-profile"] !== undefined &&
    values.profile !== values["access-profile"]
  ) {
    process.stderr.write(
      "agentproto sessions handoff: --profile and --access-profile are the same flag; pass only one value.\n",
    )
    return 2
  }
  const profileRef = values.profile ?? values["access-profile"]
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions handoff")
    return 2
  }
  const endpoint = report.found
  // `--access-profile` is the long alias of `--profile` (validated up front)
  // `sessions start` uses, so one spelling works on every session verb.
  const body = {
    to: values.to,
    ...(values.model ? { model: values.model } : {}),
    ...(profileRef ? { access: { profileRef } } : {}),
    ...(values.note !== undefined ? { notes: values.note } : {}),
    ...(values["keep-source"] ? { keepSource: true } : {}),
    ...(values["strict-mcp"] ? { strictMcp: true } : {}),
    ...(values["dry-run"] ? { dryRun: true } : {}),
  }
  try {
    const r = await httpPostJson<Record<string, unknown>>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}/handoff`,
      body,
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(r, null, 2) + "\n")
      return 0
    }
    if (r.dryRun === true) {
      const ckpt = r.checkpoint as { checkpointId?: string; checkpointPath?: string }
      process.stdout.write(
        `agentproto sessions handoff (dry run): ${id} → ${values.to}\n` +
          `  nothing written, nothing spawned. Would write: ${ckpt.checkpointPath ?? "(unknown)"}\n` +
          `  ${String(r.approximateNote ?? HANDOFF_DRY_RUN_FALLBACK_NOTE)}\n\n` +
          `${String(r.prompt)}\n`,
      )
      return 0
    }
    const handoff = r.handoff as { fromHarness?: string; toHarness?: string } | undefined
    process.stdout.write(
      `agentproto sessions handoff: ${String(r.continuedFrom)} (${handoff?.fromHarness ?? "?"}) → ` +
        `${String(r.continuedTo)} (${handoff?.toHarness ?? values.to})\n` +
        `  checkpoint: ${String(r.path)}\n` +
        `  source ${r.sourceClosed === true ? "stopped" : "left running"}\n` +
        (Array.isArray(r.warnings) ? r.warnings.map(w => `  warning: ${String(w)}\n`).join("") : ""),
    )
    return 0
  } catch (err) {
    return reportHandoffError("handoff", id, err)
  }
}

/**
 * `agentproto sessions migrate <id-or-name> [...]` — `POST /sessions/:id/migrate`.
 */
export async function runMigrate(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseMigrateArgs>
  try {
    parsed = parseMigrateArgs(args)
  } catch (err) {
    process.stderr.write(`agentproto sessions migrate: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  const { values, positionals } = parsed
  const id = positionals[0]
  if (!id || positionals.length > 1) {
    process.stderr.write(
      "agentproto sessions migrate: expected exactly one session id.\n" +
        "  Try: agentproto sessions migrate <id-or-name> [--sandbox e2b]\n",
    )
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions migrate")
    return 2
  }
  const endpoint = report.found
  const body = {
    ...(values.sandbox ? { sandbox: values.sandbox } : {}),
    ...(values.model ? { model: values.model } : {}),
    ...(values.profile ? { profile: values.profile } : {}),
    ...(values["discard-uncommitted"] ? { discardUncommitted: true } : {}),
  }
  try {
    const r = await httpPostJson<Record<string, unknown>>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}/migrate`,
      body,
      endpoint.token,
    )
    if (values.json) {
      process.stdout.write(JSON.stringify(r, null, 2) + "\n")
      return 0
    }
    const restore = r.restore as { source?: string; snapshot?: string } | undefined
    process.stdout.write(
      `agentproto sessions migrate: ${String(r.migratedFrom)} → ${String(r.migratedTo)}\n` +
        `  new box: ${String(r.sandboxProvider ?? "?")} ${String(r.sandboxId ?? "")}\n` +
        `  branch: ${String(r.branch)}  (restored from ${restore?.source ?? "?"} checkpoint, snapshot ${restore?.snapshot ?? "?"})\n` +
        `  old box ${r.oldSessionKilled === true ? "stopped" : "left as-is"}\n`,
    )
    return 0
  } catch (err) {
    return reportHandoffError("migrate", id, err)
  }
}
