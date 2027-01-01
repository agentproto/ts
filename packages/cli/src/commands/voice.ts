/**
 * `agentproto voice list [--json]`
 * `agentproto voice status [<slug>] [--json]`
 * `agentproto voice setup <slug> [--credential-file <path>] [--credential-env <VAR>] [--json]`
 *
 * Owner-side voice provider setup. Credentials are stored in the local voice
 * credential store (~/.agentproto/voice-creds/<slug>.json, mode 0600) and are
 * never passed as command-line arguments, never printed, and never forwarded to
 * app or agent subprocess environments.
 */
import { parseArgs } from "node:util"
import { readFileSync } from "node:fs"
import { makeCredsStore, type CredsStore } from "@agentproto/provider-kit"
import { VOICE_CATALOG, apiKeyName, makeVoiceRegistry, readVoicePreferences, voicePreferencesPath, type VoiceProviderInfo } from "@agentproto/voice"

type FamilyCreds = Record<string, string>

const USAGE = `agentproto voice — configure voice providers (owner-side)

Usage:
  agentproto voice list [--json]
  agentproto voice status [<slug>] [--json]
  agentproto voice setup <slug> [--credential-file <path>] [--credential-env <VAR>] [--json]
  agentproto voice prefs [--json]

Commands:
  list     Show known voice providers and their status.
  status   Show status for one provider or all providers.
  setup    Configure a provider API key (from stdin, --credential-file, or
           --credential-env). The key is stored in the local voice credential
           store and is never printed.
  prefs    Show voice preferences (provider/model/language/voice/defaults).

Setup credential input (never pass the secret as a command-line argument):
  --credential-file <path>  Read the key from a file.
  --credential-env <VAR>    Read the key from an environment variable name.
  (default)                 Read the key from stdin.

Examples:
  agentproto voice list
  agentproto voice setup assemblyai
  agentproto voice setup openai --credential-env OPENAI_API_KEY
  printf '%s' "$KEY" | agentproto voice setup groq
`

const CATALOG_SLUGS = new Set(VOICE_CATALOG.map(e => e.slug))

function jsonOut(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n")
}

function readSecretFromStdin(): string {
  // Read synchronously from fd 0; works for piped input. For interactive TTY
  // input the owner should prefer --credential-env/--credential-file.
  try {
    return readFileSync(0, "utf8").trim()
  } catch {
    return ""
  }
}

function readCredential(values: { "credential-file"?: string; "credential-env"?: string }): string | undefined {
  if (values["credential-file"]) {
    try {
      const v = readFileSync(values["credential-file"], "utf8").trim()
      if (!v) {
        process.stderr.write(`agentproto voice setup: credential file is empty: ${values["credential-file"]}\n`)
        return undefined
      }
      return v
    } catch (err) {
      process.stderr.write(`agentproto voice setup: cannot read credential file: ${err instanceof Error ? err.message : String(err)}\n`)
      return undefined
    }
  }
  if (values["credential-env"]) {
    const name = values["credential-env"]
    const v = process.env[name]?.trim()
    if (!v) {
      process.stderr.write(`agentproto voice setup: --credential-env "${name}" is unset or empty\n`)
      return undefined
    }
    return v
  }
  if (process.stdin.isTTY) {
    process.stderr.write(
      "agentproto voice setup: no credential provided. Pipe the key on stdin, or use --credential-file / --credential-env.\n" +
        "  (The secret must never be passed as a command-line argument.)\n",
    )
    return undefined
  }
  const v = readSecretFromStdin()
  if (!v) {
    process.stderr.write("agentproto voice setup: no credential on stdin\n")
    return undefined
  }
  return v
}

function keyFieldFor(slug: string): string {
  // Canonical field name matches the provider's declared env key / apiKeyName.
  return apiKeyName(slug)
}

type CheckResult = { ok: boolean; detail: string }

async function boundedAccessCheck(slug: string, apiKey: string): Promise<CheckResult> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8000)
  try {
    const checks: Record<string, { url: string; headers?: Record<string, string> }> = {
      assemblyai: { url: "https://api.assemblyai.com/v2/transcript?limit=1", headers: { authorization: apiKey } },
      openai: { url: "https://api.openai.com/v1/models?limit=1", headers: { authorization: `Bearer ${apiKey}` } },
      "openai-live": { url: "https://api.openai.com/v1/models?limit=1", headers: { authorization: `Bearer ${apiKey}` } },
      groq: { url: "https://api.groq.com/openai/v1/models?limit=1", headers: { authorization: `Bearer ${apiKey}` } },
      elevenlabs: { url: "https://api.elevenlabs.io/v1/user", headers: { "xi-api-key": apiKey } },
      mistral: { url: "https://api.mistral.ai/v1/models?limit=1", headers: { authorization: `Bearer ${apiKey}` } },
      gemini: { url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", headers: { "x-goog-api-key": apiKey } },
      qwen: { url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models", headers: { authorization: `Bearer ${apiKey}` } },
      "qwen-live": { url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models", headers: { authorization: `Bearer ${apiKey}` } },
    }
    const spec = checks[slug]
    if (!spec) {
      // No known bounded check for this provider; accept a non-empty key.
      return { ok: true, detail: "no bounded remote check available; key stored after local validation" }
    }
    const res = await fetch(spec.url, { method: "GET", headers: spec.headers, signal: controller.signal })
    if (res.status === 401 || res.status === 403) {
      return { ok: false, detail: `access denied (HTTP ${res.status})` }
    }
    if (res.ok || res.status === 429) {
      // 2xx means authorized; 429 means the key was accepted but rate-limited.
      return { ok: true, detail: `access verified (HTTP ${res.status})` }
    }
    if (res.status === 404 || res.status === 405) {
      // Endpoint path/method mismatch is not an auth rejection, but it is not
      // verification either. Do not store the key as verified.
      return { ok: false, detail: `inconclusive response (HTTP ${res.status}); endpoint not found or method not allowed` }
    }
    return { ok: false, detail: `unexpected response (HTTP ${res.status})` }
  } catch (err) {
    return { ok: false, detail: `check failed: ${err instanceof Error ? err.message : String(err)}` }
  } finally {
    clearTimeout(timeout)
  }
}

function statusLabel(entry: { status: string; error?: string }): string {
  switch (entry.status) {
    case "ready": return "ready"
    case "available": return "available (module present, credential missing or refused)"
    case "supported": return "supported (module not installed)"
    default: return entry.status
  }
}

async function listStatus(slug?: string, json = false): Promise<number> {
  const home = process.env.AGENTPROTO_HOME
  const registry = makeVoiceRegistry({ ...(home ? { home } : {}) })
  const entries = await registry.family.list()
  const filtered = slug ? entries.filter(e => e.slug === slug) : entries
  if (slug && filtered.length === 0) {
    process.stderr.write(`agentproto voice: unknown provider "${slug}"\n`)
    return 2
  }
  if (json) {
    jsonOut(filtered)
    return 0
  }
  for (const e of filtered) {
    const info = e.info as VoiceProviderInfo | undefined
    const stages = info?.stages?.length ? info.stages.join(", ") : "-"
    const keyVar = info?.apiKeyVariable ?? keyFieldFor(e.slug)
    process.stdout.write(`${e.slug}\t${statusLabel(e)}\tstages=${stages}\tkey=${keyVar}\n`)
  }
  return 0
}

async function runSetup(slug: string | undefined, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: true,
    options: {
      "credential-file": { type: "string" },
      "credential-env": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    process.stdout.write(USAGE)
    return 0
  }
  if (!slug) {
    process.stderr.write("agentproto voice setup: missing <slug>\n\n" + USAGE)
    return 2
  }
  if (!CATALOG_SLUGS.has(slug)) {
    process.stderr.write(`agentproto voice setup: unknown provider "${slug}". Known: ${[...CATALOG_SLUGS].join(", ")}\n`)
    return 2
  }
  if (slug === "local") {
    process.stderr.write("agentproto voice setup: \"local\" runs on-device and needs no API key.\n")
    return 2
  }
  // Refuse secrets passed as positional args (same rule as auth profile create).
  const extras = positionals.filter(p => p !== slug)
  if (extras.length > 0) {
    process.stderr.write(
      "agentproto voice setup: unexpected argument(s). The credential must never be a command-line argument " +
        "(it lands in shell history and process listings). Pipe it on stdin or use --credential-file / --credential-env.\n",
    )
    return 2
  }

  const credential = readCredential(values)
  if (credential === undefined) return 2

  const home = process.env.AGENTPROTO_HOME
  const credsStore: CredsStore<FamilyCreds> = makeCredsStore<FamilyCreds>({
    family: "voice",
    ...(home ? { home } : {}),
  })

  // Preserve the existing valid profile on a failed rotation.
  const previous = await credsStore.read(slug)

  // Bounded access check before writing.
  const check = await boundedAccessCheck(slug, credential)
  if (!check.ok) {
    process.stderr.write(`agentproto voice setup: credential check failed for ${slug}: ${check.detail}\n`)
    if (previous) process.stderr.write(`agentproto voice setup: existing profile kept (rotation not applied)\n`)
    if (values.json) jsonOut({ ok: false, slug, check, keptExisting: !!previous })
    return 1
  }

  const field = keyFieldFor(slug)
  await credsStore.write(slug, { ...(previous ?? {}), [field]: credential })

  // Report status after write.
  const registry = makeVoiceRegistry({ credsStore, home })
  const entries = await registry.family.list()
  const entry = entries.find(e => e.slug === slug)
  const result = {
    ok: true,
    slug,
    status: entry?.status ?? "unknown",
    stages: (entry?.info as VoiceProviderInfo | undefined)?.stages ?? [],
    check: check.detail,
    note: previous ? "credential rotated" : "credential configured",
  }
  if (values.json) {
    jsonOut(result)
  } else {
    process.stdout.write(`voice provider ${slug}: ${result.status}\n`)
    process.stdout.write(`  stages: ${result.stages.join(", ") || "-"}\n`)
    process.stdout.write(`  check: ${check.detail}\n`)
    process.stdout.write(`  ${result.note}; stored in the local voice credential store (not printed)\n`)
  }
  return 0
}

export async function runVoice(args: readonly string[]): Promise<number> {
  try {
    return await _runVoice(args)
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS_")) {
      process.stderr.write(`agentproto voice: ${(err as Error).message}\n\n${USAGE}`)
      return 2
    }
    throw err
  }
}

async function _runVoice(args: readonly string[]): Promise<number> {
  const sub = args[0]
  const rest = args.slice(1)
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    process.stdout.write(USAGE)
    return 0
  }
  if (sub === "list") {
    const { values } = parseArgs({ args: [...rest], strict: true, allowPositionals: false, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } })
    if (values.help) { process.stdout.write(USAGE); return 0 }
    return listStatus(undefined, !!values.json)
  }
  if (sub === "status") {
    const { values, positionals } = parseArgs({ args: [...rest], strict: true, allowPositionals: true, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } })
    if (values.help) { process.stdout.write(USAGE); return 0 }
    return listStatus(positionals[0], !!values.json)
  }
  if (sub === "setup") {
    // Extract slug as first positional (ignore option values).
    const { positionals } = parseArgs({
      args: [...rest],
      strict: false,
      allowPositionals: true,
      options: { "credential-file": { type: "string" }, "credential-env": { type: "string" }, json: { type: "boolean" } },
    })
    const slug = positionals[0]
    return runSetup(slug, rest)
  }
  if (sub === "prefs") {
    const { values } = parseArgs({ args: [...rest], strict: true, allowPositionals: false, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } })
    if (values.help) { process.stdout.write(USAGE); return 0 }
    const prefs = await readVoicePreferences(process.env.AGENTPROTO_HOME)
    if (values.json) { jsonOut({ path: voicePreferencesPath(process.env.AGENTPROTO_HOME), prefs }); return 0 }
    process.stdout.write(`voice preferences: ${voicePreferencesPath(process.env.AGENTPROTO_HOME)}\n`)
    process.stdout.write(JSON.stringify(prefs, null, 2) + "\n")
    return 0
  }
  process.stderr.write(`agentproto voice: unknown subcommand "${sub}"\n\n${USAGE}`)
  return 2
}
