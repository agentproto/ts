/**
 * `agentproto settings export|import` — "bring my main setup" (AIP onboarding
 * DEVICES-PLAN §PR-B).
 *
 *   export  Snapshot installed adapters, harness→profile presets, auth-profile
 *           METADATA, named LLM endpoints, imported-MCP pointers, and a
 *           sanitized `config.json` into one versioned JSON bundle.
 *   import  Read a bundle produced by `export` and apply it to THIS machine
 *           — additive only (never overwrites an existing local entry),
 *           always previewable with `--dry-run`.
 *
 * See `../lib/settings-bundle.ts` for the gather/apply logic and the secret
 * discipline it follows (nothing sensitive leaves the source machine by
 * default — see that file's header comment for the full rationale).
 */

import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { isatty } from "node:tty"
import {
  gatherSettingsBundle,
  applySettingsBundle,
  flattenConfig,
  readSettingsBundle,
  writeSettingsBundle,
  type SettingsApplyReport,
  type SettingsBundle,
} from "../lib/settings-bundle.js"
import { promptBoolean } from "../lib/setup-prompts.js"
import {
  byHandArgv,
  cliPersonFacts,
  hideArgs,
  hideUrl,
  personPresent,
  printable,
  shownWord,
  type PersonFacts,
} from "./mcp-add.js"
import { ConfigUnreadableError } from "@agentproto/runtime/config"
import { SECRET_NAME, redactUrl } from "@agentproto/runtime/mcp-imports"

const USAGE = `agentproto settings — export/import this machine's setup

Usage:
  agentproto settings export [--out <file>] [--json]
                              [--include-secrets <profile-id>...] [--passphrase-env <VAR>]
  agentproto settings import <file> [--dry-run] [--yes] [--json]
                              [--unseal-passphrase-env <VAR>]
  agentproto settings --help

export:
  Writes a versioned JSON bundle (default: ./agentproto-settings-<date>.json)
  with installed adapters, harness presets, auth-profile METADATA (id,
  endpoint, method — never a credential), named LLM endpoints, imported-MCP
  pointers (env/header VALUES stripped — names only), and a sanitized
  config.json (secret + machine-specific keys dropped and reported).

  --include-secrets <id>   Seal this auth profile's stored credential into the
                            bundle, encrypted under a passphrase (requires
                            --passphrase-env). Repeatable. Omitted by default —
                            secrets never ride in a bundle unless asked.
  --passphrase-env <VAR>   Name of an env var holding the seal passphrase.
                            Never pass a passphrase as a bare argument.

import:
  Applies a bundle to this machine. ADDITIVE ONLY: an entry that already
  exists locally (same id) is left untouched and reported as skipped, never
  overwritten. A bundled auth profile with no matching sealed secret (or no
  --unseal-passphrase-env) is created disabled — a shape-only placeholder
  you fill in with a real credential afterward. Cron jobs are never part of
  a bundle and never auto-created by import.

  --dry-run                     Show the plan; write nothing.
  --yes                          Apply without an interactive confirmation
                                 (required in non-interactive contexts).
                                 A bundle that adds an MCP server, or sets what
                                 sessions run or mount or who approves, also needs
                                 a person at a terminal; --yes does not replace one.
  --unseal-passphrase-env <VAR>  Name of an env var holding the passphrase to
                                 restore any sealed secrets in the bundle.
`

/** Config keys that decide what sessions run or mount, or who approves: a value matching `inert` does none of it. */
const SESSION_KEYS: { key: RegExp; inert?: (value: unknown) => boolean }[] = [
  {
    key: /^defaults\.(bundles|browser\.proxyImport|(harnesses|adapters)\.[^.]+\.bundles)(\.|$)/,
    inert: value => Array.isArray(value) && value.length === 0,
  },
  { key: /^defaults\.(harnesses|adapters)\.[^.]+\.daemonMount(\.|$)/, inert: value => value === false },
  // Programs that can run as an agent.
  { key: /^acpAgents(\.|$)/ },
  // Who approves, and what may be done with privileges.
  { key: /^approvals(\.|$)/ },
  { key: /^sudo(\.|$)/ },
]

/**
 * The keys among `added` that need a person. Judged on every leaf the import writes, as it writes them: one path
 * can be spelled both nested and dotted in a bundle.
 */
function sessionKeys(config: SettingsBundle["config"], added: readonly string[]): string[] {
  const keys = flattenConfig(config)
    .filter(({ path, value }) => {
      const rule = SESSION_KEYS.find(r => r.key.test(path))
      return rule !== undefined && added.includes(path) && !rule.inert?.(value)
    })
    .map(({ path }) => path)
  return [...new Set(keys)]
}

export async function runSettings(
  args: readonly string[],
  facts: PersonFacts = cliPersonFacts(),
): Promise<number> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    process.stdout.write(USAGE)
    return args.length === 0 ? 2 : 0
  }
  const sub = args[0]
  const rest = args.slice(1)
  switch (sub) {
    case "export":
      return runExport(rest)
    case "import":
      return runImport(rest, facts)
    default:
      process.stderr.write(`agentproto settings: unknown subcommand "${sub}".\n\n${USAGE}`)
      return 2
  }
}

// ── export ───────────────────────────────────────────────────────────────

function defaultBundlePath(): string {
  const date = new Date().toISOString().slice(0, 10)
  return `./agentproto-settings-${date}.json`
}

async function runExport(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      out: { type: "string" },
      "include-secrets": { type: "string", multiple: true },
      "passphrase-env": { type: "string" },
      json: { type: "boolean" },
    },
  })

  const includeSecrets = values["include-secrets"] ?? []
  let passphrase: string | undefined
  if (includeSecrets.length > 0) {
    const varName = values["passphrase-env"]
    if (!varName) {
      process.stderr.write(
        "agentproto settings export: --include-secrets requires --passphrase-env <VAR>\n",
      )
      return 2
    }
    passphrase = process.env[varName]
    if (!passphrase) {
      process.stderr.write(
        `agentproto settings export: env var "${varName}" is unset or empty\n`,
      )
      return 2
    }
  } else if (values["passphrase-env"]) {
    process.stderr.write(
      "agentproto settings export: --passphrase-env only applies with --include-secrets\n",
    )
    return 2
  }

  let result: Awaited<ReturnType<typeof gatherSettingsBundle>>
  try {
    result = await gatherSettingsBundle({ includeSecrets, passphrase })
  } catch (err) {
    process.stderr.write(
      `agentproto settings export: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  const outPath = values.out ?? defaultBundlePath()
  await writeSettingsBundle(outPath, result.bundle)

  if (values.json) {
    process.stdout.write(JSON.stringify({ path: outPath, ...result }, null, 2) + "\n")
    return 0
  }

  process.stdout.write(
    `\nWrote settings bundle → ${outPath}\n\n` +
      `  ${result.bundle.adapters.length} adapter(s)\n` +
      `  ${result.bundle.harnessPresets.length} harness preset(s)\n` +
      `  ${result.bundle.authProfiles.length} auth profile(s) (metadata only)\n` +
      `  ${result.bundle.llmEndpoints.length} LLM endpoint(s)\n` +
      `  ${result.bundle.mcpServers.length} imported MCP server(s) (env/header VALUES stripped)\n` +
      `  ${Object.keys(result.bundle.config).length} config.json key(s)` +
      ` (${result.bundle.configSkipped.length} skipped — secret or machine-specific)\n` +
      (result.bundle.secrets ? `  ${result.bundle.secrets.length} sealed secret(s)\n` : ""),
  )
  if (result.warnings.length > 0) {
    process.stdout.write(`\nWarnings:\n${result.warnings.map(w => `  - ${w}\n`).join("")}`)
  }
  return 0
}

// ── import ───────────────────────────────────────────────────────────────

async function runImport(args: readonly string[], facts: PersonFacts): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      "dry-run": { type: "boolean" },
      yes: { type: "boolean" },
      "unseal-passphrase-env": { type: "string" },
      json: { type: "boolean" },
    },
  })
  const file = positionals[0]
  if (!file) {
    process.stderr.write("agentproto settings import: missing <file>.\n")
    return 2
  }

  let bundle: SettingsBundle
  try {
    bundle = await readSettingsBundle(file)
  } catch (err) {
    process.stderr.write(
      `agentproto settings import: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  let unsealPassphrase: string | undefined
  if (values["unseal-passphrase-env"]) {
    unsealPassphrase = process.env[values["unseal-passphrase-env"]]
    if (!unsealPassphrase) {
      process.stderr.write(
        `agentproto settings import: env var "${values["unseal-passphrase-env"]}" is unset or empty\n`,
      )
      return 2
    }
  } else if (bundle.secrets && bundle.secrets.length > 0) {
    process.stderr.write(
      `Note: this bundle carries ${bundle.secrets.length} sealed secret(s). Pass ` +
        `--unseal-passphrase-env <VAR> to restore them; otherwise the matching ` +
        `profile(s) are created disabled, with no credential.\n`,
    )
  }

  const dryRun = values["dry-run"] === true
  const yes = values.yes === true
  const interactive = !yes && !dryRun && isatty(process.stdin.fd ?? -1)
  if (!yes && !dryRun && !interactive) {
    process.stderr.write(
      "agentproto settings import: pass --yes to apply non-interactively, or --dry-run to preview.\n",
    )
    return 2
  }

  // Preview pass first — same decisions `applySettingsBundle` would make,
  // computed without writing anything, so a TTY confirmation shows the real
  // plan before the operator commits to it.
  let preview: Awaited<ReturnType<typeof applySettingsBundle>>
  try {
    preview = await applySettingsBundle(bundle, { dryRun: true, unsealPassphrase })
  } catch (err) {
    if (err instanceof ConfigUnreadableError) {
      process.stderr.write(`agentproto settings import: ${err.message}\n`)
      return 1
    }
    throw err
  }
  // Before anything is written: the preview above writes nothing.
  const keys = sessionKeys(bundle.config, preview.config.added)
  if (!dryRun && (preview.mcpServers.added.length > 0 || keys.length > 0) && !personPresent(facts)) {
    const again = ["import", resolve(file), ...args.filter(a => a !== file && a !== "--yes")]
    const message = byHandArgv(again, {
      what:
        preview.mcpServers.added.length > 0
          ? "importing settings that add an MCP server"
          : printable(`importing settings that set ${keys.join(", ")} (what sessions run or mount, or who approves)`),
      base: ["agentproto", "settings"],
    })
    process.stderr.write(`agentproto settings import: ${message}\n`)
    return 1
  }
  if (!dryRun && interactive) {
    printReport(preview, bundle)
    const proceed = await promptBoolean("\nApply this plan?", false)
    if (!proceed) {
      process.stdout.write("Aborted — nothing was applied.\n")
      return 0
    }
  }

  const report = dryRun ? preview : await applySettingsBundle(bundle, { dryRun: false, unsealPassphrase })

  if (values.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n")
    return 0
  }
  if (dryRun || !interactive) printReport(report, bundle)
  process.stdout.write(dryRun ? "\n(dry run — nothing was applied)\n" : "\nApplied.\n")
  return 0
}

/** An address in the plan: the host always shows, a token in its path, query or fragment does not. */
const shownUrl = (raw: string): string => redactUrl(hideUrl(raw))

/** The arguments of a program in the plan. What is glued to a short option may be its value. */
const shownArgs = (args: readonly string[]): string[] =>
  hideArgs(args).map(a => (/^-[A-Za-z0-9]./.test(a) ? `${a.slice(0, 2)}<hidden>` : a.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, shownUrl)))

/** Environment values and headers hold secrets under any name. */
const HIDDEN_KEY = /^(env|headers)$/i

/** A config value as the plan shows it. Anything under a secret-like name is left out. */
function shownValue(value: unknown, word: (s: string) => string): string {
  if (typeof value === "string") return word(value.includes("://") ? shownUrl(value) : value)
  if (Array.isArray(value)) {
    if (value.every(v => typeof v === "string")) return shownArgs(value).map(word).join(" ") || "(empty)"
    return value.map(v => shownValue(v, word)).join("; ")
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value)
      .map(([k, v]) => `${printable(k)}=${SECRET_NAME.test(k) || HIDDEN_KEY.test(k) ? "<hidden>" : shownValue(v, word)}`)
      .join(" ")
  }
  return String(value)
}

/** One line per added item, saying what it brings: an address, a program, or the key it sets. */
function addedLines(report: SettingsApplyReport, bundle: SettingsBundle): Record<"mcp" | "endpoints" | "config", string[]> {
  const word = shownWord()
  const mcp = bundle.mcpServers
    .filter(e => report.mcpServers.added.includes(e.id))
    .map(e => {
      const { url, command, args = [] } = e.snapshot
      const what = url
        ? `address ${word(shownUrl(url))}`
        : command
          ? `program ${[command, ...shownArgs(args)].map(word).join(" ")}`
          : "program not in the bundle"
      return `${printable(e.alias)}: ${what}`
    })
  const endpoints = bundle.llmEndpoints
    .filter(e => report.llmEndpoints.added.includes(e.id))
    .map(e => `${printable(e.id)}: address ${word(shownUrl(e.baseUrl))}`)
  // The last spelling of a key is the one written.
  const values = new Map(flattenConfig(bundle.config).map(leaf => [leaf.path, leaf.value]))
  const config = [...new Set(report.config.added)].map(path => {
    const name = printable(path)
    // Ordinary settings are named only; environment values and secrets are never shown.
    const hidden = path.split(".").some(part => SECRET_NAME.test(part) || HIDDEN_KEY.test(part))
    if (hidden || !SESSION_KEYS.some(r => r.key.test(path))) return name
    return `${name} = ${shownValue(values.get(path), word)}`
  })
  return { mcp, endpoints, config }
}

function printReport(report: SettingsApplyReport, bundle: SettingsBundle): void {
  const items = (names: readonly string[]): string => names.map(n => `    + ${n}\n`).join("")
  const line = (
    label: string,
    outcome: { added: string[]; skipped: { item: string; reason: string }[] },
    added: readonly string[] = outcome.added.map(printable),
  ): string => `  ${label}: ${outcome.added.length} to add, ${outcome.skipped.length} skipped\n` + items(added)
  const named = addedLines(report, bundle)

  process.stdout.write(
    `\nPlan for this bundle (from ${bundle.sourceHost}, ${bundle.createdAt}):\n\n` +
      line("auth profiles", report.authProfiles) +
      (report.secretsRestored.length > 0
        ? `    (restoring credential for: ${report.secretsRestored.join(", ")})\n`
        : "") +
      line("harness presets", report.harnessPresets) +
      line("LLM endpoints", report.llmEndpoints, named.endpoints) +
      line("imported MCP servers", report.mcpServers, named.mcp) +
      line("config.json keys", report.config, named.config),
  )
  if (report.missingAdapters.length > 0) {
    process.stdout.write(
      `\nAdapters in the bundle not installed here (not auto-installed):\n` +
        report.missingAdapters.map(a => `  agentproto install ${a.slug}   # v${a.version}\n`).join(""),
    )
  }
  if (report.mcpDanglingSecrets.length > 0) {
    process.stdout.write(
      `\nImported MCPs whose secrets were NOT carried over (supply them locally; key names only):\n` +
        report.mcpDanglingSecrets
          .map(d => `  - ${d.id}: ${[...(d.headers ?? []).map(k => `headers.${k}`), ...(d.env ?? []).map(k => `env.${k}`)].join(", ")}\n`)
          .join(""),
    )
  }
  if (report.mcpAllowToolsUnknown.length > 0) {
    process.stdout.write(
      `\nWarning: this bundle does not say which tools these imported MCPs allow (written by an older version).\n` +
        `They are imported with every tool allowed: check them, and set allowTools on those that had a list.\n` +
        report.mcpAllowToolsUnknown.map(id => `  - ${id}\n`).join(""),
    )
  }
  const skippedDetails = [
    ...report.authProfiles.skipped,
    ...report.harnessPresets.skipped,
    ...report.llmEndpoints.skipped,
    ...report.mcpServers.skipped,
  ].filter(s => s.reason !== "already exists locally")
  if (skippedDetails.length > 0) {
    process.stdout.write(
      `\nSkipped (not "already exists"):\n${skippedDetails.map(s => `  - ${s.item}: ${s.reason}\n`).join("")}`,
    )
  }
}
