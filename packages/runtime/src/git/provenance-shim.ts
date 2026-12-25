/**
 * Opt-in `gh` provenance PATH shim — the LOCAL-session counterpart to the
 * cloud runner's `@agentproto-bot` footer.
 *
 * The problem: a PR opened by a CLOUD bot gets a runner-stamped
 * `🤖 @agentproto-bot` footer (`pr-provenance.ts` / the agentflow scripts),
 * but a PR opened by a LOCAL agent session — `gh pr create` run by the agent
 * itself, or by an adapter subprocess shelling out (claude-code, codex, …) —
 * carries zero provenance. Same principle applies: the TOOL stamps, never the
 * model. Commit messages stay untouched (the repo's hygiene-check forbids
 * attribution there); the footer goes in the PR BODY only.
 *
 * Why a PATH shim, not an interception at the daemon's command-tools layer:
 * adapter CLIs spawn `gh` themselves from their OWN shells, which never pass
 * through `command-tools.ts`. A PATH shim is the one seam that catches every
 * `gh` invocation regardless of who spawned it. When
 * `provenance.wrapGh` is enabled, `session-spawn.ts` prepends
 * {@link ensureGhShimDir}'s directory to the spawned session's PATH and
 * injects the footer's provenance via env vars ({@link buildGhShimEnv}).
 *
 * The shim script itself ({@link renderGhShimScript}) is a self-contained
 * CommonJS program with NO imports beyond node built-ins — it runs in an
 * arbitrary user shell, so it can't import this package. It deliberately does
 * NOT touch `--body`/`--body-file` args: it runs the real `gh pr create`
 * verbatim, parses the printed PR URL, and appends the footer via a follow-up
 * `gh api` PATCH. Stamping is COSMETIC — any failure in the footer step is
 * swallowed and the wrapper always exits with the real `gh`'s exit code. If no
 * real `gh` is on PATH, the shim behaves exactly like the absence would.
 *
 * A NEW comment gets the footer too: `gh pr comment` and `gh issue comment` run
 * verbatim, then the shim reads the comment the printed URL names
 * (`repos/:o/:r/issues/comments/:id`, one endpoint for both) and PATCHes the footer
 * on after its own text. The body is read back from the server and appended to,
 * never rebuilt from the arguments, and nothing is written when the read fails, the
 * body is empty or already carries a rendered footer. `--edit-last` and
 * `--delete-last` act on a comment this call did not write: they pass through.
 *
 * A body REWRITE gets the same treatment: `gh pr edit --body/-b/--body-file/-F`
 * and `gh api -X PATCH repos/…/(pulls|issues)/<n>` replace the whole body, so
 * an agent rewriting its own PR description silently dropped the footer the
 * runner had stamped, and Hygiene went red on the next push (agentproto/ts#2442).
 * The shim reads the body BEFORE the rewrite, runs the agent's command verbatim
 * (same args, stdio, exit code), and only when the old body carried a rendered
 * footer and the new one doesn't, PATCHes that exact footer back on. Never adds
 * a footer that wasn't there, never stacks a second one.
 *
 * This module owns the PURE, testable pieces (script generation, PATH
 * assembly, env assembly, the opt-in resolver); the shim's own runtime logic
 * (URL parse, exit-code passthrough) is exercised by generating the script and
 * driving it against a FAKE `gh` — no real `gh` required (see the tests).
 */

import { agentprotoHome } from "../agentproto-home.js"
import { mkdir, writeFile, chmod } from "node:fs/promises"
import { join, resolve } from "node:path"

import { MARKER } from "./provenance.js"
import { GH_BUCKET_TABLE } from "./buckets.js"
import { SESSION_ID_ENV, WORKSPACE_SLUG_ENV } from "../sessions/contract.js"
import { DEFAULT_WRAP_GH, GH_PROVENANCE_ENABLE_ENV, PROVENANCE_WRAP_GH_ENV } from "../config-constants/gh-provenance.js"
import { assembleShimPath, defaultGhShimBaseDir } from "./shim-path.js"

export { DEFAULT_WRAP_GH, GH_PROVENANCE_ENABLE_ENV, PROVENANCE_WRAP_GH_ENV } from "../config-constants/gh-provenance.js"
export { assembleShimPath, defaultGhShimBaseDir } from "./shim-path.js"

/** Adapter/harness slug the footer renders — reuses the same value the
 *  descriptor records (`input.harness ?? input.adapter`). */
export const GH_PROVENANCE_ADAPTER_ENV = "AGENTPROTO_ADAPTER"

/** Resolved model id the footer renders. Absent when the spawn named none and
 *  the adapter declared no default. */
export const GH_PROVENANCE_MODEL_ENV = "AGENTPROTO_MODEL"

/** JSON array of `owner/name` repos that must never receive a footer, read
 *  from `defaults.prProvenance.footer.skipRepos` at spawn and checked by the
 *  shim on every invocation (case-insensitively). */
export const GH_PROVENANCE_SKIP_REPOS_ENV = "AGENTPROTO_GH_PROVENANCE_SKIP_REPOS"

/** JSON array of GitHub owners (users/orgs) whose repos may carry the shim's
 *  footer, read from `defaults.prProvenance.footer.ownerOrgs` at spawn. The
 *  footer names the host, a local path and a session id, so the shim stamps
 *  (and restores) it only for these owners, never for a third party's repo. */
export const GH_PROVENANCE_OWNERS_ENV = "AGENTPROTO_GH_PROVENANCE_OWNERS"

/** Env switch (read in the daemon's own env) for the counting mode: when
 *  truthy, spawned sessions get the shim on PATH and every `gh` call is
 *  journaled. Independent of `provenance.wrapGh`. OFF by default. */
export const GH_COUNT_ENV = "AGENTPROTO_GH_COUNT"

/** Env var the shim reads for the journal path; its presence turns counting on
 *  inside the shim. */
export const GH_COUNT_LOG_ENV = "AGENTPROTO_GH_COUNT_LOG"

/** Test/ops override of the journal size cap (bytes) that triggers rotation. */
export const GH_COUNT_MAX_BYTES_ENV = "AGENTPROTO_GH_COUNT_MAX_BYTES"
/** Size past which the shim rotates the journal to `<file>.1` (one generation). */
export const GH_COUNT_DEFAULT_MAX_BYTES = 32 * 1024 * 1024

/** Default journal: one JSON object per line, appended by every shimmed `gh`. */
export function defaultGhCountLogPath(): string {
  return join(agentprotoHome(), "gh-calls.jsonl")
}

/** Resolve the counting opt-in from the env. Never throws; default OFF. */
export function resolveGhCount(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseWrapGh(env[GH_COUNT_ENV]) === true
}

/** Parse a raw string into a boolean opt-in, or `undefined` when it isn't a
 *  recognised truthy/falsy token (so a lower-precedence source can decide). */
export function parseWrapGh(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined
  const v = raw.trim().toLowerCase()
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true
  if (v === "0" || v === "false" || v === "no" || v === "off") return false
  return undefined
}

/**
 * Resolve the effective opt-in: env > config field > default. Mirrors
 * `loadSpawnAttach`'s precedence exactly. Never throws — an unreadable config
 * falls through to {@link DEFAULT_WRAP_GH}.
 */
export async function loadProvenanceWrapGh(
  loadCfg: () => Promise<{ provenance?: { wrapGh?: boolean } }> = defaultLoadConfig,
): Promise<boolean> {
  const fromEnv = parseWrapGh(process.env[PROVENANCE_WRAP_GH_ENV])
  if (fromEnv !== undefined) return fromEnv
  try {
    const cfg = await loadCfg()
    if (typeof cfg.provenance?.wrapGh === "boolean") return cfg.provenance.wrapGh
  } catch {
    // fall through to default
  }
  return DEFAULT_WRAP_GH
}

// Lazy import to avoid a config.ts <-> here import cycle at module load, and to
// keep this module importable by the tests without pulling the config reader.
async function defaultLoadConfig(): Promise<{ provenance?: { wrapGh?: boolean } }> {
  const { loadConfig } = await import("../config/config.js")
  return loadConfig()
}

export interface GhShimEnvInput {
  /** Directory holding the shim `gh` executable ({@link ensureGhShimDir}). */
  shimDir: string
  /** The base PATH to prepend onto — the daemon's own `process.env.PATH`. */
  basePath: string
  /** Adapter/harness slug for the footer. */
  adapter?: string
  /** Resolved model id for the footer, when known. */
  model?: string
  /** `defaults.prProvenance.footer.skipRepos`, resolved at spawn. The shim
   *  checks it on every invocation; a listed repo gets no footer. */
  skipRepos?: readonly string[]
  /** `defaults.prProvenance.footer.ownerOrgs`, resolved at spawn. Only repos
   *  under these owners get a footer from the shim. */
  ownerOrgs?: readonly string[]
  sep?: string
  /** Journal path: turns on the counting mode in the shim. */
  countLog?: string
  /** Host label for the footer (`AGENTPROTO_PR_FOOTER_HOST`); defaults to the
   *  daemon's own value, and the shim falls back to `local` when absent. */
  footerHost?: string
  /** `false` = counting only: the shim passes every call through untouched
   *  (no footer, no side reads). Defaults to true. */
  provenance?: boolean
}

/**
 * The env patch `session-spawn.ts` merges into a spawned session's env when
 * `provenance.wrapGh` is on: the shimmed PATH plus the footer's provenance the
 * shim reads back (session id + workspace slug already ride the daemon's own
 * identity vars, so only adapter/model are added here). Pure and testable.
 */
export function buildGhShimEnv(input: GhShimEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    PATH: assembleShimPath(input.shimDir, input.basePath, input.sep),
    [GH_PROVENANCE_ENABLE_ENV]: input.provenance === false ? "0" : "1",
  }
  if (input.countLog) env[GH_COUNT_LOG_ENV] = input.countLog
  if (input.adapter) env[GH_PROVENANCE_ADAPTER_ENV] = input.adapter
  if (input.model) env[GH_PROVENANCE_MODEL_ENV] = input.model
  const footerHost = (input.footerHost ?? process.env.AGENTPROTO_PR_FOOTER_HOST)?.trim()
  if (footerHost) env.AGENTPROTO_PR_FOOTER_HOST = footerHost
  if (input.skipRepos && input.skipRepos.length > 0) {
    env[GH_PROVENANCE_SKIP_REPOS_ENV] = JSON.stringify(input.skipRepos)
  }
  if (input.ownerOrgs && input.ownerOrgs.length > 0) {
    env[GH_PROVENANCE_OWNERS_ENV] = JSON.stringify(input.ownerOrgs)
  }
  return env
}

/**
 * Render the self-contained shim `gh` program. CommonJS on purpose: the file
 * is named bare `gh` (no extension) and lives in a directory with no
 * `package.json`, so node treats it as CommonJS — no ESM ambiguity. `nodePath`
 * becomes the shebang so the shim runs even under a launchd-minimal PATH that
 * may not carry `node` (same reasoning as the daemon resolving `node` to
 * `process.execPath`). The footer builder is inlined (a small, self-contained
 * copy) rather than importing `pr-provenance.ts` — but the visible {@link
 * MARKER} and `<sub>…</sub>` shape are kept identical so local and cloud
 * footers render the same family.
 */
export function renderGhShimScript(opts: { nodePath: string }): string {
  // The MARKER is threaded in from the canonical source so the two can never
  // drift; everything else is literal to keep the shim import-free.
  return `#!${opts.nodePath}
"use strict"
// GENERATED by @agentproto/runtime (gh-provenance-shim.ts). Do not edit by
// hand — the daemon rewrites this on boot. See that module for the rationale.
const { spawnSync } = require("node:child_process")
const { statSync, realpathSync } = require("node:fs")
const path = require("node:path")

// The real filesystem location of this shim, so we can skip it while scanning
// PATH — compared by realpath so a symlinked temp/home dir (macOS /var ->
// /private/var) can't fool the equality check into an infinite recursion.
function realOf(p) {
  try { return realpathSync(p) } catch { return p }
}

const MARKER = ${JSON.stringify(MARKER)}
const SESSION_ID_ENV = ${JSON.stringify(SESSION_ID_ENV)}
const WORKSPACE_SLUG_ENV = ${JSON.stringify(WORKSPACE_SLUG_ENV)}
const ADAPTER_ENV = ${JSON.stringify(GH_PROVENANCE_ADAPTER_ENV)}
const MODEL_ENV = ${JSON.stringify(GH_PROVENANCE_MODEL_ENV)}
const SKIP_REPOS_ENV = ${JSON.stringify(GH_PROVENANCE_SKIP_REPOS_ENV)}
const OWNERS_ENV = ${JSON.stringify(GH_PROVENANCE_OWNERS_ENV)}
const ENABLE_ENV = ${JSON.stringify(GH_PROVENANCE_ENABLE_ENV)}
const COUNT_LOG_ENV = ${JSON.stringify(GH_COUNT_LOG_ENV)}
const MAX_BYTES_ENV = ${JSON.stringify(GH_COUNT_MAX_BYTES_ENV)}
const DEFAULT_MAX_BYTES = ${GH_COUNT_DEFAULT_MAX_BYTES}
const BUCKET_TABLE = ${JSON.stringify(GH_BUCKET_TABLE)}
// Provenance stamping is on unless the daemon installed the shim for counting
// only ("0"). Absent keeps the historical behaviour.
const PROVENANCE_ON = process.env[ENABLE_ENV] !== "0"

// Repos (lowercased) that opted out of footers, read on every invocation so a
// respawned session (or an injected value) is always current.
function skipRepos() {
  const raw = process.env[SKIP_REPOS_ENV]
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.map(function (r) { return String(r).trim().toLowerCase() }).filter(Boolean)
      : []
  } catch { return [] }
}
const SKIP_REPOS = skipRepos()
// Owners (lowercased) whose repos may carry a footer. The footer names the
// host, a local path and a session id: it goes only where we own the repo. An
// unset/empty list means no repo is ours, so no footer is ever written.
function ownOwners() {
  const raw = process.env[OWNERS_ENV]
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.map(function (r) { return String(r).trim().toLowerCase() }).filter(Boolean)
      : []
  } catch { return [] }
}
const OWN_OWNERS = ownOwners()
function repoKey(owner, repo) { return (String(owner) + "/" + String(repo)).toLowerCase() }
// True when the repo gets no footer: opted out, or not under one of our owners.
function repoIsSkipped(key) {
  if (SKIP_REPOS.indexOf(key) >= 0) return true
  return OWN_OWNERS.indexOf(key.split("/")[0]) < 0
}

// A RENDERED footer line, not a prose mention of the marker.
const FOOTER_RE = new RegExp("<sub>[^\\n]*" + MARKER + "[^\\n]*</sub>")
const PR_ENDPOINT_RE = /^\\/?repos\\/[^\\/\\s]+\\/[^\\/\\s]+\\/(pulls|issues)\\/\\d+\\/?$/
// Side reads/writes never touch stdin (a \`--body-file -\` edit owns it), never
// print, and never hang the agent's command.
const SIDE_OPTS = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30000 }


// --- counting mode (opt-in, FAIL-OPEN) ---------------------------------------
// One JSON line per gh call: session id, sub-command, endpoint TEMPLATE (never
// the raw path), bucket, exit code, duration. Never an argument value, a body
// or a token. Every failure here is swallowed: the real gh already ran (or is
// about to) with the original args, stdio and exit code.
const OPTS_WITH_VALUE = ["-R", "--repo", "-C", "--hostname", "-H", "--header"]
const ENDPOINT_WORDS = ["repos", "orgs", "users", "user", "graphql", "rate_limit", "search", "notifications",
  "pulls", "issues", "actions", "runs", "jobs", "attempts", "logs", "artifacts", "workflows", "commits", "check-runs",
  "check-suites", "comments", "hooks", "deliveries", "branches", "git", "refs", "contents", "statuses", "status",
  "files", "reviews", "labels", "dispatches", "merge", "deployments", "releases", "tags", "compare", "code",
  "repositories", "commit", "pull", "installation", "app", "events", "timeline", "requested_reviewers", "rerun",
  "cancel", "pending_deployments", "approve", "reactions", "assignees", "milestones", "teams", "members"]
function classify(argv) {
  const words = []
  for (let i = 0; i < argv.length && words.length < 2; i++) {
    const a = argv[i]
    if (a.startsWith("-")) { if (OPTS_WITH_VALUE.indexOf(a) >= 0) i++; continue }
    words.push(a)
  }
  if (words[0] === "api" && words[1]) {
    const p = words[1].replace(/^\\/+/, "").split("?")[0]
    const key = "api " + p.split("/")[0]
    if (BUCKET_TABLE[key]) return { command: key, bucket: BUCKET_TABLE[key], words: words }
    return { command: "api", bucket: BUCKET_TABLE["api"] || "unknown", words: words }
  }
  const two = words.slice(0, 2).join(" ")
  if (BUCKET_TABLE[two]) return { command: two, bucket: BUCKET_TABLE[two], words: words }
  if (words[0] && BUCKET_TABLE[words[0]]) return { command: words[0], bucket: BUCKET_TABLE[words[0]], words: words }
  return { command: two || "(none)", bucket: "unknown", words: words }
}
// repos/acme/widgets/pulls/42/files -> repos/{owner}/{repo}/pulls/{n}/files.
// Only known path words survive; anything else (names, shas, tokens) is {x}.
function endpointTemplate(raw) {
  if (/^[a-z]+:\\/\\//i.test(raw)) return "(url)"
  const segs = raw.replace(/^\\/+/, "").split("?")[0].split("/").filter(Boolean)
  const out = []
  for (let i = 0; i < segs.length && i < 12; i++) {
    const g = segs[i]
    if (i === 0 && g === "repos") { out.push("repos", "{owner}", "{repo}"); i += 2; continue }
    if (i === 0 && (g === "orgs" || g === "users")) { out.push(g, "{name}"); i += 1; continue }
    if (/^[0-9]+$/.test(g)) out.push("{n}")
    else if (ENDPOINT_WORDS.indexOf(g) >= 0) out.push(g)
    else out.push("{x}")
  }
  return out.join("/")
}
// First positional after \`api\`, skipping the flags that take a value.
const API_VALUE_FLAGS = ["-X", "--method", "-f", "-F", "--field", "--raw-field", "-q", "--jq", "-t", "--template",
  "--input", "--cache", "-H", "--header", "--hostname", "-R", "--repo"]
function apiEndpointArg(argv) {
  let seenApi = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!seenApi) { if (!a.startsWith("-")) { if (a !== "api") return null; seenApi = true } else if (OPTS_WITH_VALUE.indexOf(a) >= 0) i++; continue }
    if (a.startsWith("-")) { if (API_VALUE_FLAGS.indexOf(a) >= 0) i++; continue }
    return a
  }
  return null
}
function callRecord(argv, status, ms, side) {
  const c = classify(argv)
  const rec = { t: new Date().toISOString(), session: process.env[SESSION_ID_ENV] || null, command: c.command, bucket: c.bucket }
  if (c.words[0] === "api") {
    const ep = apiEndpointArg(argv)
    if (ep) rec.endpoint = endpointTemplate(ep)
  }
  rec.exit = typeof status === "number" ? status : null
  rec.ms = ms
  if (side) rec.side = true
  return rec
}
function journal(argv, status, ms, side) {
  try {
    const file = process.env[COUNT_LOG_ENV]
    if (!file) return
    const fs = require("node:fs")
    // Bounded journal: past the cap, the current file becomes <file>.1 (one
    // generation kept) and a fresh one starts. Rotation errors are ignored.
    try {
      const max = Number(process.env[MAX_BYTES_ENV]) || DEFAULT_MAX_BYTES
      if (fs.statSync(file).size > max) fs.renameSync(file, file + ".1")
    } catch { /* missing file or rotation failure: just append */ }
    fs.appendFileSync(file, JSON.stringify(callRecord(argv, status, ms, side)) + "\\n")
  } catch { /* fail-open: a journal problem never touches the gh call */ }
}
// The one place gh is spawned. \`side\` marks the extra calls provenance makes.
function sp(argv, opts, side) {
  const t0 = Date.now()
  const result = spawnSync(realGh, argv, opts)
  journal(argv, result && typeof result.status === "number" ? result.status : null, Date.now() - t0, side)
  return result
}

const args = process.argv.slice(2)
const shimDir = __dirname

// Resolve the REAL gh: the first executable \`gh\` on PATH that is NOT this
// shim's own directory (guarding against infinite recursion).
function findRealGh() {
  const selfReal = realOf(shimDir)
  const dirs = (process.env.PATH || "").split(path.delimiter)
  for (const d of dirs) {
    if (!d) continue
    const candidate = path.join(d, "gh")
    try { if (!statSync(candidate).isFile()) continue } catch { continue }
    if (realOf(d) === selfReal) continue
    return candidate
  }
  return null
}

const realGh = findRealGh()
if (!realGh) {
  // No real gh anywhere — behave exactly as its absence would: not found.
  process.stderr.write("agentproto gh-provenance shim: real 'gh' not found on PATH\\n")
  process.exit(127)
}

// Targeted: \`gh pr create\` and a new \`gh pr|issue comment\` (stamp a footer) and
// a PR body rewrite (keep the footer it already had). \`--edit-last\` and
// \`--delete-last\` touch a comment this call did not write: not targeted.
// Everything else passes straight through to the real
// gh, exit code and all.
const positionals = args.filter(a => !a.startsWith("-"))
const isPrCreate = PROVENANCE_ON && positionals[0] === "pr" && positionals[1] === "create"
const isNewComment = PROVENANCE_ON && (positionals[0] === "pr" || positionals[0] === "issue") &&
  positionals[1] === "comment" && args.indexOf("--edit-last") < 0 && args.indexOf("--delete-last") < 0
let rewrite = null
try { rewrite = (isPrCreate || !PROVENANCE_ON) ? null : bodyRewriteTarget(args) } catch { rewrite = null }

function exitFrom(result) {
  if (result.error) {
    process.stderr.write(String(result.error && result.error.message) + "\\n")
    return 127
  }
  return typeof result.status === "number" ? result.status : 1
}

if (rewrite) {
  // Read the footer BEFORE the rewrite (afterwards it's gone), run the agent's
  // command verbatim, then put that exact footer back if the new body lost it.
  // COSMETIC like the create path: no failure here may touch the exit code.
  let kept = null
  try { kept = readFooter(rewrite) } catch { kept = null }
  const edit = sp(args, { stdio: "inherit" }, false)
  const editExit = exitFrom(edit)
  try {
    if (editExit === 0 && kept && !repoIsSkipped(kept.repo)) restoreFooter(kept)
  } catch { /* swallow: keeping the footer never fails the underlying gh */ }
  process.exit(editExit)
}

if (!isPrCreate && !isNewComment) {
  const passthrough = sp(args, { stdio: "inherit" }, false)
  process.exit(exitFrom(passthrough))
}

// Targeted: run the real command, capture stdout while echoing it through so
// the user still sees gh's own output (it prints the PR or comment URL there).
const run = sp(args, { encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] }, false)
const stdout = run.stdout || ""
if (stdout) process.stdout.write(stdout)
const exitCode = exitFrom(run)

// Footer step is COSMETIC: any failure here must never change the exit code.
try {
  if (exitCode === 0) {
    if (isPrCreate) {
      const parsed = parsePrUrl(stdout)
      if (parsed && !repoIsSkipped(repoKey(parsed.owner, parsed.repo))) stampFooter(parsed)
    } else {
      const parsed = parseCommentUrl(stdout)
      if (parsed && !repoIsSkipped(repoKey(parsed.owner, parsed.repo))) stampCommentFooter(parsed)
    }
  }
} catch { /* swallow — stamping never fails the underlying gh */ }
process.exit(exitCode)

// --- pure-ish helpers (mirrors pr-provenance.ts's parseGhPrCreate/buildFooter) ---

function parsePrUrl(text) {
  // Take the LAST match so an advisory "Warning: …/pull/…" can't shadow the
  // real URL gh prints on its own line.
  const re = /https?:\\/\\/([^\\/\\s]+)\\/([^\\/\\s]+)\\/([^\\/\\s]+)\\/pull\\/(\\d+)/g
  let m
  let last = null
  while ((m = re.exec(text)) !== null) {
    last = { host: m[1], owner: m[2], repo: m[3], number: Number(m[4]), url: m[0] }
  }
  return last
}

function parseCommentUrl(text) {
  // \`gh pr comment\` / \`gh issue comment\` print the new comment's own URL:
  // .../pull/42#issuecomment-123 or .../issues/7#issuecomment-123. LAST match,
  // for the same reason as parsePrUrl.
  const re = /https?:\\/\\/([^\\/\\s]+)\\/([^\\/\\s]+)\\/([^\\/\\s]+)\\/(?:pull|issues)\\/\\d+#issuecomment-(\\d+)/g
  let m
  let last = null
  while ((m = re.exec(text)) !== null) {
    last = { host: m[1], owner: m[2], repo: m[3], id: m[4] }
  }
  return last
}

function cwdLabel(cwd, ws) {
  const leaf = path.basename(cwd)
  if (!ws || ws === leaf) return ws || leaf
  return ws + "/" + leaf
}

function buildFooter(kind) {
  const parts = ["🤖 **" + MARKER + "** — " + (kind || "PR")]
  const sid = process.env[SESSION_ID_ENV]
  if (sid) parts.push("session \`" + sid + "\`")
  const adapter = process.env[ADAPTER_ENV]
  if (adapter) parts.push(adapter)
  const model = process.env[MODEL_ENV]
  if (model) parts.push("model \`" + model + "\`")
  const host = (process.env.AGENTPROTO_PR_FOOTER_HOST || "").trim() || "local"
  if (host) parts.push("host \`" + host + "\`")
  parts.push("cwd \`" + cwdLabel(process.cwd(), process.env[WORKSPACE_SLUG_ENV]) + "\`")
  return "\\n\\n---\\n<sub>" + parts.join(" · ") + "</sub>"
}

function stampFooter(parsed) {
  // Read the current body via the real gh; append the footer once (idempotent
  // by MARKER, so a retry never stacks a second one).
  const view = sp(["pr", "view", parsed.url, "--json", "body", "-q", ".body"], { encoding: "utf8" }, true)
  if (view.status !== 0) return
  let body = typeof view.stdout === "string" ? view.stdout : ""
  if (body.endsWith("\\n")) body = body.slice(0, -1)
  if (body.includes(MARKER)) return
  const newBody = body + buildFooter()
  // Post-create PATCH via \`gh api\` — never touches the create's own args.
  const apiPath = "repos/" + parsed.owner + "/" + parsed.repo + "/pulls/" + parsed.number
  const apiArgs = ["api"]
  if (parsed.host && parsed.host !== "github.com") apiArgs.push("--hostname", parsed.host)
  apiArgs.push(apiPath, "-X", "PATCH", "-f", "body=" + newBody)
  sp(apiArgs, { stdio: "ignore" }, true)
}

// A new comment: read the body the server holds, append the footer to it as it
// is, PATCH it back. Nothing is rebuilt from the command's arguments, and any
// doubt (read failed, no body, a footer already there) writes nothing.
function stampCommentFooter(parsed) {
  const host = parsed.host && parsed.host !== "github.com" ? ["--hostname", parsed.host] : []
  const apiPath = "repos/" + parsed.owner + "/" + parsed.repo + "/issues/comments/" + parsed.id
  const get = sp(["api", ...host, apiPath], SIDE_OPTS, true)
  if (get.error || get.status !== 0) return
  const raw = JSON.parse(get.stdout).body
  if (typeof raw !== "string" || raw === "" || FOOTER_RE.test(raw)) return
  sp(["api", ...host, apiPath, "-X", "PATCH", "-f", "body=" + raw + buildFooter("comment")], { ...SIDE_OPTS, stdio: "ignore" }, true)
}

// --- body rewrite: keep the footer (mirrors pr-provenance.ts's hasProvenanceFooter) ---

// Split one argv token into its flag name and inline value: \`--body=x\`,
// \`-bx\`, or a bare \`--body\` / \`-b\` (value is the next token).
function splitFlag(a) {
  if (a.startsWith("--")) {
    const eq = a.indexOf("=")
    return eq >= 0 ? { name: a.slice(0, eq), inline: a.slice(eq + 1) } : { name: a, inline: null }
  }
  return a.length > 2 ? { name: a.slice(0, 2), inline: a.slice(2) } : { name: a, inline: null }
}

// Which PR a body rewrite targets, or null when \`argv\` is not one:
//   gh pr edit [<number|url|branch>] (--body|-b|--body-file|-F) ... [-R repo]
//   gh api -X PATCH repos/<owner>/<repo>/(pulls|issues)/<n> with a body= field or --input
function bodyRewriteTarget(argv) {
  if (argv[0] === "pr" && argv[1] === "edit") {
    let selector = null
    let repo = null
    let body = false
    for (let i = 2; i < argv.length; i++) {
      const a = argv[i]
      if (a === "--") { if (selector === null && i + 1 < argv.length) selector = argv[i + 1]; break }
      if (!a.startsWith("-") || a === "-") { if (selector === null) selector = a; continue }
      const f = splitFlag(a)
      if (f.name === "-h" || f.name === "--help") return null
      let value = f.inline
      // Every \`gh pr edit\` flag takes a value except this boolean.
      if (value === null && f.name !== "--remove-milestone") value = argv[++i]
      if (f.name === "--body" || f.name === "-b" || f.name === "--body-file" || f.name === "-F") body = true
      if (f.name === "--repo" || f.name === "-R") repo = value
    }
    return body ? { kind: "pr", selector, repo } : null
  }
  if (argv[0] === "api") {
    let method = null
    let endpoint = null
    let hostname = null
    let body = false
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]
      if (!a.startsWith("-")) { if (endpoint === null && PR_ENDPOINT_RE.test(a)) endpoint = a; continue }
      const f = splitFlag(a)
      const value = f.inline !== null ? f.inline : argv[i + 1]
      if (f.name === "-X" || f.name === "--method") method = String(value || "").toUpperCase()
      else if (f.name === "--hostname") hostname = value
      else if (f.name === "-f" || f.name === "-F" || f.name === "--field" || f.name === "--raw-field") {
        if (String(value || "").startsWith("body=")) body = true
      } else if (f.name === "--input") body = true
      else continue
      if (f.inline === null) i++
    }
    return method === "PATCH" && endpoint && body ? { kind: "api", endpoint, hostname } : null
  }
  return null
}

// The rendered footer the PR carries right now, plus where to PATCH it back;
// null when the body has none (nothing to keep) or the read fails.
function readFooter(target) {
  let apiPath
  let host
  let body
  let repo = ""
  if (target.kind === "pr") {
    const viewArgs = ["pr", "view"]
    if (target.selector !== null) viewArgs.push(target.selector)
    if (target.repo) viewArgs.push("-R", target.repo)
    viewArgs.push("--json", "url,body")
    const view = sp(viewArgs, SIDE_OPTS, true)
    if (view.status !== 0) return null
    const pr = JSON.parse(view.stdout)
    const loc = parsePrUrl(String(pr.url || ""))
    if (!loc) return null
    apiPath = "repos/" + loc.owner + "/" + loc.repo + "/pulls/" + loc.number
    repo = repoKey(loc.owner, loc.repo)
    host = loc.host && loc.host !== "github.com" ? ["--hostname", loc.host] : []
    body = pr.body
  } else {
    // The same endpoint string the agent used, so gh resolves any
    // {owner}/{repo} placeholder exactly as it does for the rewrite itself.
    apiPath = target.endpoint
    const endpointMatch = /^\\/?repos\\/([^\\/\\s]+)\\/([^\\/\\s]+)\\//.exec(String(apiPath || ""))
    if (endpointMatch) repo = repoKey(endpointMatch[1], endpointMatch[2])
    // \`repos/{owner}/{repo}/...\` is gh's "current repo" placeholder form: resolve
    // it to the real owner/name so the ownership test sees the actual repo.
    if (repo.indexOf("{") >= 0) {
      const cur = sp(["repo", "view", "--json", "owner,name"], SIDE_OPTS, true)
      try {
        const r = JSON.parse(cur.stdout)
        repo = cur.status === 0 && r.owner && r.name ? repoKey(r.owner.login || r.owner, r.name) : ""
      } catch { repo = "" }
    }
    host = target.hostname ? ["--hostname", target.hostname] : []
    const get = sp(["api", ...host, apiPath], SIDE_OPTS, true)
    if (get.status !== 0) return null
    body = JSON.parse(get.stdout).body
  }
  const m = typeof body === "string" ? FOOTER_RE.exec(body) : null
  return m ? { footer: m[0], apiPath, host, repo } : null
}

// After a successful rewrite: if the new body lost the footer, append that
// exact footer back (the shape buildFooter emits) with one PATCH.
function restoreFooter(kept) {
  const get = sp(["api", ...kept.host, kept.apiPath], SIDE_OPTS, true)
  if (get.status !== 0) return
  const raw = JSON.parse(get.stdout).body
  const body = typeof raw === "string" ? raw : ""
  if (FOOTER_RE.test(body)) return
  const newBody = body.replace(/\\n+$/, "") + "\\n\\n---\\n" + kept.footer
  sp(["api", ...kept.host, kept.apiPath, "-X", "PATCH", "-f", "body=" + newBody], { ...SIDE_OPTS, stdio: "ignore" }, true)
}
`
}

// Memoize per (baseDir, nodePath) so repeated spawns don't rewrite the file.
const shimDirCache = new Map<string, Promise<string>>()

/**
 * Ensure the shim directory exists with an up-to-date, executable `gh`, and
 * return its absolute path. Idempotent and memoized per process — the script
 * only depends on the current node path, which is constant for a daemon's
 * lifetime. `baseDir`/`nodePath` are injectable for tests.
 */
export function ensureGhShimDir(opts: {
  baseDir?: string
  nodePath?: string
} = {}): Promise<string> {
  const baseDir = opts.baseDir ?? defaultGhShimBaseDir()
  const nodePath = opts.nodePath ?? process.execPath
  const key = `${baseDir} ${nodePath}`
  const cached = shimDirCache.get(key)
  if (cached) return cached
  const task = (async () => {
    await mkdir(baseDir, { recursive: true })
    const shimPath = join(baseDir, "gh")
    await writeFile(shimPath, renderGhShimScript({ nodePath }), "utf8")
    await chmod(shimPath, 0o755)
    return resolve(baseDir)
  })()
  shimDirCache.set(key, task)
  // Drop a failed attempt from the cache so a later spawn retries rather than
  // replaying the same rejection forever.
  task.catch(() => shimDirCache.delete(key))
  return task
}
