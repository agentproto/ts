#!/usr/bin/env node

/**
 * catalog-sync CLI.
 *
 *   catalog-sync generate [--refresh] [--check]
 *   catalog-sync audit-endpoints [--json] [--limit N] [--ratio R]
 *                                [--percent P] [--max-age-days D]
 *
 * - `generate` (default)  — generate from pinned snapshots, write changed files.
 * - `--refresh`           — re-fetch each source's pinned URL into snapshots/.
 * - `--check`             — generate in memory, diff vs committed files; exit 1
 *                           on drift. This is what CI runs. Never writes.
 *
 * `audit-endpoints` answers the other question: is the per-hosting-provider
 * panel we PUBLISHED still what the router charges? It fetches the live panels
 * the generators read, compares them against the committed snapshot with the
 * thresholds in `endpoint-audit.ts`, checks how long ago each panel last
 * changed (the `endpointsAsOf` dates), and exits 1 when a price moved or a panel
 * went stale, 2 when the check itself was incomplete (a route, or the ledger
 * this audit owns, could not be read), 0 when everything was checked and
 * clean. It must run BEFORE `generate --refresh`, which overwrites the snapshot
 * it compares against.
 */

import { llmOpenRouterGenerator } from "./generators/llm-openrouter.js"
import { llmRequestyGenerator } from "./generators/llm-requesty.js"
import {
  llmOpencodeGoGenerator,
  llmOpencodeZenGenerator,
} from "./generators/llm-opencode.js"
import { llmHuggingfaceGenerator } from "./generators/llm-huggingface.js"
import { llmContextWindowsGenerator } from "./generators/llm-context-windows.js"
import { voiceElevenlabs } from "./generators/voice-elevenlabs.js"
import { voiceMinimax } from "./generators/voice-minimax.js"
import { audioOpenAILive } from "./generators/audio-openai-live.js"
import { imageReplicate } from "./generators/image-replicate.js"
import {
  mediaOpenRouterImage,
  mediaOpenRouterVideo,
} from "./generators/media-openrouter.js"
import { runGenerators } from "./runner.js"
import { parseAuditArgs } from "./audit-args.js"
import {
  endpointAuditExitCode,
  formatEndpointAudit,
  runEndpointAudit,
} from "./endpoint-audit-run.js"

if (process.argv[2] === "audit-endpoints") {
  const parsed = parseAuditArgs(process.argv.slice(3))
  if (!parsed.ok) {
    process.stderr.write(`catalog-sync: audit-endpoints ${parsed.error}\n`)
    process.exit(2)
  }
  const report = await runEndpointAudit(parsed.args.options)
  if (parsed.args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(formatEndpointAudit(report))
  }
  process.exit(endpointAuditExitCode(report))
}

const args = process.argv.slice(2)
const command = args[0] ?? ""
const flags = new Set(args.slice(1))

const KNOWN_FLAGS = new Set(["--refresh", "--check"])
const unknownFlags = [...flags].filter((f) => !KNOWN_FLAGS.has(f))

if (command !== "generate" || unknownFlags.length > 0) {
  if (command !== "generate") {
    process.stderr.write(
      `catalog-sync: unknown command "${command}". Usage: catalog-sync generate [--refresh] [--check] | audit-endpoints [--json] [--limit N] [--ratio R] [--percent P] [--max-age-days D]\n`
    )
  }
  if (unknownFlags.length > 0) {
    process.stderr.write(`catalog-sync: unknown flag(s) ${unknownFlags.join(", ")}\n`)
  }
  process.exit(2)
}

const refresh = flags.has("--refresh")
const check = flags.has("--check")
const generators = [
  llmOpenRouterGenerator,
  llmRequestyGenerator,
  llmOpencodeGoGenerator,
  llmOpencodeZenGenerator,
  llmHuggingfaceGenerator,
  llmContextWindowsGenerator,
  voiceElevenlabs,
  voiceMinimax,
  audioOpenAILive,
  imageReplicate,
  mediaOpenRouterImage,
  mediaOpenRouterVideo,
]

const { changed, files } = await runGenerators(generators, {
  refresh,
  write: !check,
})

if (check) {
  if (changed.length > 0) {
    process.stderr.write(
      `catalog-sync: drift detected — ${changed.length} file(s) differ from committed:\n`
    )
    for (const p of changed) process.stderr.write(`  ${p}\n`)
    process.stderr.write(`Re-run \`catalog-sync generate\` to update.\n`)
    process.exit(1)
  }
  process.stdout.write(
    `catalog-sync: no drift (${generators.length} generator(s), ${Object.keys(files).length} file(s) up to date).\n`
  )
  process.exit(0)
}

if (changed.length > 0) {
  process.stdout.write(`catalog-sync: wrote ${changed.length} file(s):\n`)
  for (const p of changed) process.stdout.write(`  ${p}\n`)
} else {
  process.stdout.write(`catalog-sync: no changes.\n`)
}
process.exit(0)
