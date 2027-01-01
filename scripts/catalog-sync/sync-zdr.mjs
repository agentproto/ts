#!/usr/bin/env node
/**
 * OpenRouter zero-data-retention list — which hosting endpoint of which model
 * keeps nothing, as the router publishes it.
 *
 * WHY THIS EXISTS. A data-policy entry describes an ACCESS (a route, an account
 * or key) and is written by hand from a page a person read. The hosting provider
 * behind a router is a different axis: it is chosen per call, it is published
 * only as a machine-readable list, and it changes weekly. This script turns that
 * list into the committed table the catalog reads, so a retention requirement
 * can be evaluated against facts instead of guessed from a product name.
 *
 * Source: `https://openrouter.ai/api/v1/endpoints/zdr` — public, no key, one row
 * per (model, hosting endpoint). Two fields are load-bearing:
 *
 *   - `tag` is the hosting endpoint's own id, and it is NOT an operator name: it
 *     folds quantization, variant and region into one string
 *     (`modelrun`, `doubleword/fp8/us`, `google-vertex/global`). It is the same
 *     key `LLMPricingEndpoint.tag` carries, which is what lets prices and data
 *     facts meet without a second vocabulary.
 *   - `safety_retention` is per ROW, not per tag: `azure` and
 *     `google-vertex/global` are `true` for some models and `false` for others.
 *     A per-tag flag would therefore claim something the source does not say, so
 *     the generated table keeps the (model, tag) pair.
 *
 * Being ON the list means the endpoint is published as zero-retention. Being
 * ABSENT does not mean it retains: it means nobody attested zero, which the
 * catalog reports as unknown, never as a retention figure.
 *
 * Regenerates `packages/model-catalog/src/data-policy/zdr.generated.ts`. Run by
 * hand, or by the scheduled catalog sync (this directory is discovered by glob).
 * Never imported by the daemon and never fetched at spawn: the committed file is
 * the only thing the package reads, so tests stay offline.
 *
 * Exit codes follow this directory's contract: 0 synced, 1 a real break (the
 * list is unreachable or parses into nothing usable).
 */

import { writeFileSync } from "node:fs"
import { resolve } from "node:path"

const SOURCE_URL = "https://openrouter.ai/api/v1/endpoints/zdr"
const OUTPUT_PATH = resolve(
  import.meta.dirname,
  "../../packages/model-catalog/src/data-policy/zdr.generated.ts"
)

/** Today in UTC as `YYYY-MM-DD`, or an explicit `--fetched-at=…` for a rerun. */
function fetchedAtFrom(argv) {
  const flag = argv.find((arg) => arg.startsWith("--fetched-at="))
  if (flag !== undefined) {
    const value = flag.slice("--fetched-at=".length)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new Error(`--fetched-at expects YYYY-MM-DD, got "${value}"`)
    }
    return value
  }
  return new Date().toISOString().slice(0, 10)
}

/**
 * Reduce the payload to the two facts the catalog needs. Throws when the shape
 * is not what this script understands, rather than writing a table of holes: a
 * silent empty result would read downstream as "no endpoint keeps anything".
 */
export function buildZdrTable(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : undefined
  if (rows === undefined || rows.length === 0) {
    throw new Error("payload has no `data` rows")
  }

  const hosts = new Map()
  const models = new Map()
  const seen = new Set()

  for (const row of rows) {
    const tag = typeof row?.tag === "string" ? row.tag.trim() : ""
    const modelId = typeof row?.model_id === "string" ? row.model_id.trim() : ""
    const providerName = typeof row?.provider_name === "string" ? row.provider_name.trim() : ""
    if (tag === "" || modelId === "") continue
    if (typeof row?.safety_retention !== "boolean") {
      throw new Error(`row ${modelId} / ${tag} has no boolean safety_retention`)
    }

    const pair = `${modelId}\u0000${tag}`
    if (seen.has(pair)) {
      throw new Error(`duplicate (model, tag) in the payload: ${modelId} / ${tag}`)
    }
    seen.add(pair)

    const knownProvider = hosts.get(tag)
    if (knownProvider !== undefined && knownProvider !== providerName) {
      throw new Error(`tag ${tag} names two providers: ${knownProvider} and ${providerName}`)
    }
    hosts.set(tag, providerName)

    const forModel = models.get(modelId) ?? {}
    forModel[tag] = row.safety_retention
    models.set(modelId, forModel)
  }

  if (hosts.size === 0) {
    throw new Error("no usable rows: every row lacked a tag, a model or a boolean flag")
  }

  return {
    hosts: sortRecord(Object.fromEntries(hosts)),
    models: sortRecord(
      Object.fromEntries(
        [...models.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([modelId, flags]) => [modelId, sortRecord(flags)])
      )
    ),
    rowCount: rows.length,
  }
}

function sortRecord(record) {
  return Object.fromEntries(
    Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  )
}

export function renderGeneratedFile({ hosts, models, fetchedAt }) {
  const lines = [
    "/**",
    " * GENERATED — do not edit. `scripts/catalog-sync/sync-zdr.mjs` rewrites this",
    " * file from OpenRouter's public zero-data-retention list.",
    " *",
    ` * Read on ${fetchedAt}. The list moves weekly, so a fact from it is only`,
    " * trusted for `ZDR_MAX_AGE_DAYS`; past that the lookup reports the retention",
    " * as unknown again rather than as a stale promise.",
    " */",
    "",
    `export const ZDR_SOURCE_URL = ${JSON.stringify(SOURCE_URL)}`,
    `export const ZDR_FETCHED_AT = ${JSON.stringify(fetchedAt)}`,
    "",
    "export const ZDR_HOSTS: Readonly<Record<string, string>> = {",
    ...Object.entries(hosts).map(([tag, name]) => `  ${JSON.stringify(tag)}: ${JSON.stringify(name)},`),
    "}",
    "",
    "/** Model id -> hosting endpoint tag -> `safety_retention`. */",
    "export const ZDR_MODELS: Readonly<Record<string, Readonly<Record<string, boolean>>>> = {",
    ...Object.entries(models).map(
      ([modelId, flags]) =>
        `  ${JSON.stringify(modelId)}: { ${Object.entries(flags)
          .map(([tag, flag]) => `${JSON.stringify(tag)}: ${flag}`)
          .join(", ")} },`
    ),
    "}",
    "",
  ]
  return lines.join("\n")
}

async function main() {
  const fetchedAt = fetchedAtFrom(process.argv.slice(2))
  process.stdout.write(`sync-zdr: reading ${SOURCE_URL}\n`)

  let payload
  try {
    const response = await fetch(SOURCE_URL, { headers: { accept: "application/json" } })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    payload = await response.json()
  } catch (error) {
    process.stderr.write(`sync-zdr: source unreachable (${error?.message ?? error})\n`)
    process.exit(1)
  }

  let table
  try {
    table = buildZdrTable(payload)
  } catch (error) {
    process.stderr.write(`sync-zdr: unusable payload (${error?.message ?? error})\n`)
    process.exit(1)
  }

  writeFileSync(
    OUTPUT_PATH,
    renderGeneratedFile({ hosts: table.hosts, models: table.models, fetchedAt })
  )
  process.stdout.write(
    `sync-zdr: ${table.rowCount} rows, ${Object.keys(table.models).length} models, ` +
      `${Object.keys(table.hosts).length} hosting endpoints — wrote ${OUTPUT_PATH}\n`
  )
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main()
}
