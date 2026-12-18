#!/usr/bin/env node
/**
 * Derive the workspace command allowlist from the versioned canonical.
 *
 * The canonical `allowed-commands.repo.json` sits at the repo root (it is
 * versioned). The local allowlist `<root>/.agentproto/allowed-commands.json`
 * is gitignored and is derived from it: running this script with no flag
 * copies the canonical over the local file (mode 0600). `--check` compares
 * the local file against the canonical without writing; `--json` prints a
 * machine-readable report; `--seed-into <dir>` seeds an arbitrary directory
 * (used to seed a sandbox box workspace) instead of the local one.
 *
 * The derived file is byte-identical to the canonical: the canonical already
 * carries the full schema (`version`, `commands`, `terminalGate`), and the
 * local file must never widen beyond it.
 *
 * No dependencies.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

/** Repo root (this file is `<root>/scripts/agentproto/`). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

/** Versioned canonical, at the repo root. */
export const CANONICAL_REL = "allowed-commands.repo.json"

/** Local (gitignored) allowlist, workspace-relative. */
export const ALLOWLIST_REL = ".agentproto/allowed-commands.json"

/** Mode of the derived allowlist file. */
export const ALLOWLIST_MODE = 0o600

const TERMINAL_GATE_MODES = new Set(["allowlist", "all", "off"])

export function canonicalPath(root = ROOT) {
  return join(root, CANONICAL_REL)
}

export function allowlistPath(root = ROOT) {
  return join(root, ALLOWLIST_REL)
}

function isValidCommandEntry(raw) {
  if (typeof raw === "string") return raw.trim().length > 0
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false
  if (typeof raw.command !== "string" || raw.command.trim().length === 0) return false
  if (raw.args === undefined) return true
  if (!Array.isArray(raw.args) || !raw.args.every(a => typeof a === "string")) return false
  return true
}

/** Read and validate the canonical. Returns `{ ok, value? , error? }`. */
export function readCanonical(root = ROOT) {
  const path = canonicalPath(root)
  if (!existsSync(path)) return { ok: false, error: `missing canonical file ${path}` }
  let raw
  try {
    raw = readFileSync(path, "utf8")
  } catch (err) {
    return { ok: false, error: `cannot read ${path}: ${err.message}` }
  }
  let value
  try {
    value = JSON.parse(raw)
  } catch (err) {
    return { ok: false, error: `invalid JSON in ${path}: ${err.message}` }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: `canonical ${path} must be a JSON object` }
  }
  if (value.version !== undefined && value.version !== 1) {
    return { ok: false, error: `unsupported version in ${path}: ${JSON.stringify(value.version)}` }
  }
  if (value.commands !== undefined && !Array.isArray(value.commands)) {
    return { ok: false, error: `commands in ${path} must be an array` }
  }
  if (value.commands !== undefined) {
    for (const entry of value.commands) {
      if (!isValidCommandEntry(entry)) {
        return { ok: false, error: `invalid command entry in ${path}: ${JSON.stringify(entry)}` }
      }
    }
  }
  if (value.terminalGate !== undefined && !TERMINAL_GATE_MODES.has(value.terminalGate)) {
    return {
      ok: false,
      error: `invalid terminalGate in ${path}: ${JSON.stringify(value.terminalGate)}`,
    }
  }
  return { ok: true, value }
}

function copyCanonicalTo(target, root) {
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(canonicalPath(root), target)
  chmodSync(target, ALLOWLIST_MODE)
}

/** Derive: copy the canonical over the local allowlist. */
export function derive(root = ROOT) {
  const canonical = readCanonical(root)
  if (!canonical.ok) return { ok: false, error: canonical.error }
  const target = allowlistPath(root)
  copyCanonicalTo(target, root)
  return { ok: true, kind: "write", source: canonicalPath(root), target }
}

/** Check: the local allowlist must be byte-identical to the canonical. */
export function check(root = ROOT) {
  const canonical = readCanonical(root)
  if (!canonical.ok) return { ok: false, error: canonical.error }
  const source = canonicalPath(root)
  const target = allowlistPath(root)
  if (!existsSync(target)) return { ok: false, missing: target }
  let local
  try {
    local = readFileSync(target)
  } catch (err) {
    return { ok: false, error: `cannot read ${target}: ${err.message}` }
  }
  let canonicalBytes
  try {
    canonicalBytes = readFileSync(source)
  } catch (err) {
    return { ok: false, error: `cannot read ${source}: ${err.message}` }
  }
  if (!local.equals(canonicalBytes)) {
    return { ok: false, reason: `local allowlist ${target} differs from canonical ${source}` }
  }
  return { ok: true, kind: "check", source, target }
}

/** Seed: copy the canonical into `<dir>/.agentproto/allowed-commands.json`.
 *  No-op (ok, seeded: false) when the canonical is absent; also a no-op
 *  (ok, kind: "skip-existing") when the target already exists — an
 *  existing allowlist is never overwritten or widened. */
export function seed(root = ROOT, dir) {
  if (!existsSync(canonicalPath(root))) return { ok: true, seeded: false }
  const canonical = readCanonical(root)
  if (!canonical.ok) return { ok: false, error: canonical.error, seeded: false }
  if (!dir || typeof dir !== "string") return { ok: false, error: "seed: missing directory" }
  const target = join(dir, ALLOWLIST_REL)
  if (existsSync(target)) return { ok: true, kind: "skip-existing", source: canonicalPath(root), target, seeded: false }
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(canonicalPath(root), target)
  chmodSync(target, ALLOWLIST_MODE)
  return { ok: true, kind: "seed", source: canonicalPath(root), target, seeded: true }
}

function parseArgs(argv) {
  const opts = { check: false, json: false, seedInto: undefined }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--check") opts.check = true
    else if (arg === "--json") opts.json = true
    else if (arg === "--seed-into") {
      const value = argv[++i]
      if (value === undefined) throw new Error("--seed-into requires a directory")
      opts.seedInto = value
    } else {
      throw new Error(`unknown argument ${arg}`)
    }
  }
  return opts
}

function printReport(report, json) {
  if (json) {
    console.log(JSON.stringify(report))
    return
  }
  if (!report.ok) {
    if (report.missing !== undefined) console.error(`missing: ${report.missing}`)
    if (report.reason !== undefined) console.error(report.reason)
    console.error(report.error ?? "error")
    return
  }
  if (report.target !== undefined) {
    console.log(`allowlist ${report.kind}: ${report.target}`)
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  let report
  if (opts.seedInto !== undefined) {
    report = seed(ROOT, opts.seedInto)
  } else if (opts.check) {
    report = check(ROOT)
  } else {
    report = derive(ROOT)
  }
  printReport(report, opts.json)
  if (!report.ok) process.exit(1)
}

function realPathSafe(p) {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

// Direct-invocation guard: `node <path>` sets process.argv[1] to the path as
// given (which may be a symlink), while import.meta.url is the resolved
// module URL (also possibly a symlink). Compare the real paths on both
// sides so the script still runs when invoked through a symlink
// (e.g. /var -> /private/var on macOS).
if (process.argv[1]) {
  const invokedUrl = pathToFileURL(realPathSafe(process.argv[1])).href
  const moduleUrl = pathToFileURL(realPathSafe(fileURLToPath(import.meta.url))).href
  if (invokedUrl === moduleUrl) {
    try {
      main()
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    }
  }
}
