/**
 * `agentproto usage rollup` — a local-derived, provider-agnostic spend
 * ESTIMATE over a rolling window, read from the daemon's `GET /usage/rollup`
 * route (which aggregates the durable per-session usage_snapshot records).
 *
 * `basis` is always `local-estimate`: this is what agentproto priced locally,
 * NOT the provider's actual bill. Tokens for models with no catalog price show
 * up in a separate `unpriced` column rather than a fabricated $0.
 *
 * Usage:
 *   agentproto usage rollup --window <5h|7d|30m|2w|P7D|PT5H> [--profile <ref>] [--json]
 *   agentproto usage plan <usage> [--cwd <dir>] [--adapter <slug>] [--json]
 *   agentproto usage import [--json]
 */
import { parseArgs } from "node:util"
import {
  defaultTranscriptBaseDir,
  importUsageJournal,
  setDefaultSessionsBaseDir,
  type SessionSpeed,
  type UsageBucket,
  type UsageBucketEntry,
  type UsageRollup,
} from "@agentproto/runtime"
import { loadConfig } from "@agentproto/runtime/config"
import {
  MAX_LOCAL_FREE_AGENTS,
  resolveUsagePlan,
  listUsageSlugs,
  UnknownUsageError,
  SensitivityRefusalError,
} from "@agentproto/usage-presets"
import {
  discoverDaemon,
  formatTokensPerSec,
  httpGetJson,
  printNoDaemonError,
} from "./_daemon-helpers.js"

const USAGE = `agentproto usage, local spend estimate + usage-named spawn plans

Usage:
  agentproto usage rollup --window <w> [--profile <ref>] [--json]
  agentproto usage plan <usage> [--cwd <dir>] [--adapter <slug>] [--json]
  agentproto usage import [--json]

  --window <w>    required — rolling window: shorthand <int><s|m|h|d|w>
                  (e.g. 5h, 7d, 30m, 2w) or ISO-8601 (P7D, PT5H, P1DT12H)
  --profile <ref> optional — filter to a single auth profile by profileRef
  --json          optional — print the raw JSON

Aggregated from the daemon's durable per-session usage_snapshot records.
basis is always "local-estimate" — what agentproto priced locally, NOT the
provider's bill. Tokens for un-priced models are surfaced separately as
"unpriced", never as a fabricated $0.

usage import reads existing session transcripts and appends their usage
snapshots to the local usage journal. It is replayable: records already in
the journal (matched by eventId) are skipped, and no transcript or journal
line is rewritten. It works offline and refuses while a daemon is running,
because the journal has one writer.

Examples:
  agentproto usage rollup --window 7d
  agentproto usage rollup --window 5h --profile claude-max
  agentproto usage rollup --window P1DT12H --json
  agentproto usage import
  agentproto usage import --json

Usage-named spawn plans (the caller names the WORK, never the model or
the execution place, @agentproto/usage-presets declares them):

  agentproto usage plan <usage> [--cwd <dir>] [--adapter <slug>] [--json]

  <usage>         one of: pr-fix, explore, implement, review, deploy
                  (pr-fix + review run on the OVH sandbox; explore +
                  implement run locally on a free model until the
                  2-free-agents-local IP limit redirects to the sandbox;
                  deploy is sensitive and refuses any free model)

Examples:
  agentproto usage plan pr-fix --json
  agentproto usage plan implement --cwd ~/code/my-project
`

/** A slim row of GET /sessions?onlyAlive=true, only what the limiter reads. */
interface SessionRow {
  id: string
  alive?: boolean
  remote?: boolean
  model?: string
}

/**
 * Count the LIVE sessions already running a FREE model as a LOCAL
 * subprocess (the daemon's session list proves it: alive + `remote`
 * absent + model ending `-free`).
 */
export function countFreeLocalSessions(rows: readonly SessionRow[]): number {
  return rows.filter(
    r =>
      r.alive === true &&
      r.remote !== true &&
      typeof r.model === "string" &&
      r.model.endsWith("-free"),
  ).length
}

export async function runUsage(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }
  const sub = argv[0]
  if (sub === "rollup") return runRollup(argv.slice(1))
  if (sub === "plan") return runPlan(argv.slice(1))
  if (sub === "import") return runImport(argv.slice(1))

  if (!sub) {
    process.stderr.write("agentproto usage: missing subcommand\n\n" + USAGE)
    return 2
  }
  process.stderr.write(
    `agentproto usage: unknown subcommand "${sub}"\n  Known: rollup, plan, import\n`,
  )
  return 2
}

async function runImport(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json")
  const unknown = argv.find(arg => arg !== "--json")
  if (unknown) {
    process.stderr.write(`agentproto usage import: unknown argument "${unknown}"\n`)
    return 2
  }
  const daemon = await discoverDaemon()
  if (daemon.found) {
    const message =
      "a daemon is running; stop it first so the usage journal keeps a single writer"
    if (json) process.stdout.write(JSON.stringify({ error: "daemon_running", message }, null, 2) + "\n")
    else process.stderr.write(`agentproto usage import: ${message}\n`)
    return 1
  }
  const cfg = await loadConfig().catch(() => undefined)
  setDefaultSessionsBaseDir(cfg?.sessions?.eventsDir)
  let result
  try {
    result = await importUsageJournal({ transcriptBaseDir: defaultTranscriptBaseDir() })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (json) {
      process.stdout.write(JSON.stringify({ error: message, imported: 0, failed: 1 }, null, 2) + "\n")
    } else {
      process.stderr.write(`agentproto usage import: ${message}\n`)
    }
    return 1
  }
  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
  } else {
    process.stdout.write(
      `usage import: ${result.imported} imported, ${result.alreadyPresent} already present, ` +
        `${result.failed} failed, ${result.invalid} invalid ` +
        `(${result.snapshotsFound} snapshots in ${result.sessionsScanned} sessions)\n`,
    )
    if (result.unreadable > 0 || result.diverged > 0) {
      // The journal was NOT called complete, and saying so is the point of the
      // command: an operator who asked for a full import must learn why it is
      // not one, and that rollups keep reading transcripts.
      process.stdout.write(
        `usage import: not marked complete — ` +
          // "source" covers both a transcript that could not be read and a
          // sessions directory that could not even be listed.
          `${result.unreadable} transcript source(s) unreadable, ` +
          `${result.diverged} snapshot(s) the journal cannot represent\n`,
      )
    }
  }
  // An unreadable transcript or an unrepresentable snapshot means the store was
  // not fully journaled: same exit status as a failed append.
  return result.failed > 0 || result.unreadable > 0 || result.diverged > 0 ? 1 : 0
}

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag)
  if (i === -1) return undefined
  return argv[i + 1]
}

async function runRollup(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json")
  const window = flagValue(argv, "--window")
  const profile = flagValue(argv, "--profile")

  if (!window || window.startsWith("-")) {
    process.stderr.write(
      "agentproto usage rollup: missing required --window <w>\n\n" + USAGE,
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto usage rollup")
    return 1
  }
  const endpoint = report.found

  let url = `${endpoint.url}/usage/rollup?window=${encodeURIComponent(window)}`
  if (profile) url += `&profileRef=${encodeURIComponent(profile)}`

  let rollup: UsageRollup
  try {
    rollup = await httpGetJson<UsageRollup>(url)
  } catch (err) {
    process.stderr.write(
      `agentproto usage rollup: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  if (json) {
    process.stdout.write(JSON.stringify(rollup, null, 2) + "\n")
    return 0
  }

  printHuman(rollup)
  return 0
}

/** `$1234.5678` — four decimals, enough to see sub-cent estimates without
 *  drowning the line in noise. */
function usd(n: number): string {
  return `$${n.toFixed(4)}`
}

/**
 * The throughput segment of a bucket line: generation, text and reasoning rates
 * over the window, each `n.d.` when nothing was measured — a missing rate is
 * not a slow one — with the coverage that says how much of the matching token
 * count each rate was measured over (same wording as `sessions show`, so the
 * two can be read side by side). Empty for a bucket whose sessions were never
 * timed, so a rollup of pre-timing sessions reads exactly as it did before.
 */
export function speedSegment(speed: SessionSpeed | undefined): string {
  if (speed === undefined) return ""
  const rate = (n: number | undefined): string => (n === undefined ? "n.d." : formatTokensPerSec(n))
  const coverage = (c: number | undefined): string =>
    c === undefined ? "" : ` (${Math.round(c * 100)}% covered)`
  return (
    ` · ${rate(speed.outputTokensPerSec)} out/s` +
    ` · ${rate(speed.textTokensPerSec)} text/s${coverage(speed.textCoverage)}` +
    ` · ${rate(speed.reasoningTokensPerSec)} reas/s${coverage(speed.reasoningCoverage)}`
  )
}

function bucketLine(b: UsageBucketEntry): string {
  return `${usd(b.spentUsd)} · ${b.tokensIn} in / ${b.tokensOut} out tok · ${b.unpricedTokens} unpriced tok` + speedSegment(b.speed)
}

function printHuman(rollup: UsageRollup): void {
  const lines: string[] = []
  lines.push(
    `${rollup.window} · basis: ${rollup.basis} · sessions: ${rollup.sessionsConsidered}`,
  )
  lines.push(`TOTAL  ${bucketLine(rollup.total)}`)

  // `rows` is typed non-optional by `UsageRollup`, but `httpGetJson` validates
  // nothing: a daemon older than this CLI answers with a rollup that predates
  // the newest axes (`byType`), so an absent array must print nothing rather
  // than throw on `.length`. Every axis goes through here, so all of them are
  // covered by the same guard.
  const section = <T extends UsageBucketEntry>(
    title: string,
    rows: T[] | undefined,
    label: (row: T) => string,
  ): void => {
    if (!rows || rows.length === 0) return
    lines.push("", title)
    for (const row of rows) {
      lines.push(`  ${label(row)}  ${bucketLine(row)}`)
    }
  }

  section("by profile", rollup.byProfile, r =>
    r.credits ? `${r.profileRef} · credits ${usd(r.credits.balanceUsd)}` : r.profileRef,
  )
  section("by model", rollup.byModel, r => r.model)
  section("by harness", rollup.byHarness, r => r.harness)
  section("by type", rollup.byType, r => r.type)

  process.stdout.write(lines.join("\n") + "\n")
}

// ── plan ───────────────────────────────────────────────────────────────

async function runPlan(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
      cwd: { type: "string" },
      adapter: { type: "string" },
    },
  })

  const usageSlug = positionals[0]
  if (!usageSlug) {
    process.stderr.write(
      `agentproto usage plan: missing required <usage>, one of: ${listUsageSlugs().join(", ")}\n\n` + USAGE,
    )
    return 2
  }

  // Count the live free-local sessions BEFORE resolving: the resolver
  // redirects the overflowing free agent to the sandbox (usage plan is
  // read-only here, so nothing changes while we count).
  let freeLocalInUse = 0
  let freeLocalInUseError: string | undefined
  let daemonFound = false
  const report = await discoverDaemon()
  if (report.found) {
    daemonFound = true
    try {
      // GET /sessions returns `{ sessions, total }`, not a bare array.
      const body = await httpGetJson<{ sessions?: SessionRow[] }>(
        `${report.found.url}/sessions?onlyAlive=true`,
      )
      freeLocalInUse = countFreeLocalSessions(body.sessions ?? [])
    } catch (err) {
      freeLocalInUseError = err instanceof Error ? err.message : String(err)
    }
  }

  let plan
  try {
    plan = resolveUsagePlan(usageSlug, {
      freeLocalInUse,
      ...(values.adapter ? { adapter: values.adapter } : {}),
    })
  } catch (err) {
    if (err instanceof SensitivityRefusalError) {
      process.stderr.write(`agentproto usage plan: REFUS, ${err.message}\n`)
      return 3
    }
    if (err instanceof UnknownUsageError) {
      process.stderr.write(`agentproto usage plan: ${err.message}\n`)
      return 2
    }
    throw err
  }

  if (values.json) {
    process.stdout.write(
      JSON.stringify(
        {
          usage: plan.usage,
          daemon: daemonFound,
          freeLocalInUse,
          ...(freeLocalInUseError ? { freeLocalInUseError } : {}),
          plan,
        },
        null,
        2,
      ) + "\n",
    )
    return 0
  }

  const lines: string[] = []
  lines.push(`usage "${plan.usage}"`)
  lines.push(`place    : ${plan.place}${plan.sandbox ? ` (${plan.sandbox.provider})` : ""}`)
  lines.push(`model    : ${plan.resolvedModel}`)
  lines.push(`profile  : ${plan.profileRef}`)
  lines.push(`posture  : ${plan.posture}`)
  if (values.cwd) lines.push(`cwd      : ${values.cwd}`)
  if (freeLocalInUseError) {
    lines.push("")
    lines.push(
      `⚠ free-local count UNVERIFIED (${freeLocalInUseError}), the ${MAX_LOCAL_FREE_AGENTS}-agent cap was not applied`,
    )
  }
  lines.push("")
  lines.push("agent_start input (the complete configuration; nothing else to remember):")
  lines.push(JSON.stringify(
    { ...(plan.spawn as Record<string, unknown>), ...(values.cwd ? { cwd: values.cwd } : {}) },
    null,
    2,
  ))
  lines.push("")
  if (plan.warning) lines.push("", `⚠ ${plan.warning}`)
  if (!plan.warning) lines.push("", "(règles appliquées : jamais de modèle gratuit pour un usage sensible ; au plus 2 agents gratuits en local, repli sandbox au-delà)")
  process.stdout.write(lines.join("\n") + "\n")
  return 0
}
