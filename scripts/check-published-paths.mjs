#!/usr/bin/env node
/**
 * check-published-paths: fail when a file that would be published to npm
 * (source maps included) contains an absolute local path: `/Users/<name>/`,
 * `/home/<name>/`, `C:\Users\<name>\`, `/Volumes/<name>/`, or the name of the
 * user running the build used as a path segment.
 *
 * Why this is needed even though a source map's `sources` are relative: the
 * bundler embeds the full text of every source file in `sourcesContent`, so
 * an absolute path written in a comment or a fixture of a bundled source file
 * ships verbatim inside the `.map`. The scan therefore reads the raw text of
 * every published file; for `.map` files it additionally rejects any absolute
 * entry in `sources` / `sourceRoot` (those are always a build-environment path).
 *
 * It also rejects non-placeholder French mobile numbers and URLs carrying a
 * long `token=` value (`#token=`, `?token=`); neither value is ever printed.
 *
 * Generic placeholders (`/Users/me/`, `/home/user/`, `/Users/<name>/`) are
 * documentation material and stay allowed (see PLACEHOLDERS).
 *
 * The matched name is never printed: findings say "local absolute path".
 *
 * Usage:
 *   node scripts/check-published-paths.mjs              # every non-private workspace package
 *   node scripts/check-published-paths.mjs --dir <pkg>  # one extracted package directory
 *   --explain       show the path shape with the name masked (never the name itself)
 *   --user <name>   extra user name to forbid as a path segment (repeatable)
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "..")
const MAX_BYTES = 64 * 1024 * 1024

/** Path-segment names that are generic placeholders, not a real person. */
export const PLACEHOLDERS = new Set(
  [
    "user", "users", "me", "you", "x", "u", "t", "j", "name", "username", "yourname", "youruser", "your-name",
    "runner", "op", "jane", "john", "tester", "test", "dev", "someone", "alice", "bob", "foo", "bar", "example",
    "home", "shared", "node", "root", "agent", "app", "extension", "ubuntu", "e2b", "workspace", "sandbox", "box",
    "project", "projects", "repo", "work", "tmp", "volume", "disk", "mac", "macintosh hd",
  ].map(s => s.toLowerCase()),
)

const isPlaceholder = name => {
  const n = name.toLowerCase()
  // `<name>`, `$USER`, `${HOME}`, `%USERNAME%`, `{user}`, `~`, `...`: template syntax.
  return PLACEHOLDERS.has(n) || /^[<$%{~.…]/.test(n) || /[>}%]$/.test(n) || n === ""
}

/** French mobile numbers (`+33 6 ..`, `06 ..`, `07 ..`); the 9 digits after the country code or the 0 are group 1. */
const FR_MOBILE = /(?<![\d+])(?:\+33|0033|0)[ .-]?([67](?:[ .-]?\d{2}){4})(?!\d)/g
/** `#token=`, `?token=`, `&token=` followed by 32 or more URL-safe characters: a real bearer, not `<TOKEN>`. */
const TOKEN_IN_URL = /[#?&]token=[A-Za-z0-9_-]{32,}/g
/** Obvious fakes: `+33600000000`, `+33600000001`, `+33612345678`, `+33666666666`. */
const isPlaceholderMobileTail = rest => /^0{7}\d$/.test(rest) || rest === "12345678" || /^(\d)\1{7}$/.test(rest)

const SEG = String.raw`([^/\\\s"'` + "`" + String.raw`:;,)\]}>]+)`
const SEPS = String.raw`(?:/|\\{1,4})`
const KINDS = [
  { kind: "posix-users", re: new RegExp(String.raw`/Users/` + SEG + String.raw`(?=/|\\|$|["'\s` + "`" + String.raw`])`, "g") },
  { kind: "posix-home", re: new RegExp(String.raw`/home/` + SEG + String.raw`(?=/|\\|$|["'\s` + "`" + String.raw`])`, "g") },
  { kind: "windows-users", re: new RegExp(String.raw`[A-Za-z]:` + SEPS + String.raw`Users` + SEPS + SEG, "gi") },
  { kind: "macos-volume", re: new RegExp(String.raw`/Volumes/` + SEG + String.raw`/`, "g") },
]

/** Names of the person running the build, forbidden as a path segment. */
export function localUserNames(extra = []) {
  const names = new Set(extra)
  for (const v of [process.env.USER, process.env.USERNAME, process.env.LOGNAME]) if (v) names.add(v)
  try {
    names.add(userInfo().username)
  } catch {}
  try {
    const h = homedir().split(/[\\/]/).filter(Boolean).pop()
    if (h) names.add(h)
  } catch {}
  // Short names collide with ordinary words; the pattern rules above still cover them.
  return [...names].filter(n => n && n.length >= 3 && !isPlaceholder(n))
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Returns `[{kind, line}]` for each absolute local path found in `text`. */
export function scanText(text, { users = [] } = {}) {
  const out = []
  const lineAt = idx => text.slice(0, idx).split("\n").length
  for (const { kind, re } of KINDS) {
    re.lastIndex = 0
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (!isPlaceholder(m[1])) out.push({ kind, line: lineAt(m.index), shape: m[0].replace(m[1], "<name>").slice(0, 60) })
    }
  }
  for (const m of text.matchAll(FR_MOBILE)) {
    const rest = m[1].replace(/\D/g, "").slice(1) // the 8 digits after the leading 6 or 7
    if (!isPlaceholderMobileTail(rest)) out.push({ kind: "fr-mobile-number", line: lineAt(m.index), shape: "<number>" })
  }
  for (const m of text.matchAll(TOKEN_IN_URL)) out.push({ kind: "token-in-url", line: lineAt(m.index), shape: "<token>" })
  for (const u of users) {
    const re = new RegExp(String.raw`(?:/|\\{1,4})` + escapeRe(u) + String.raw`(?=/|\\|$|["'\s])`, "gi")
    for (let m = re.exec(text); m; m = re.exec(text)) out.push({ kind: "local-user-segment", line: lineAt(m.index), shape: "<name>" })
  }
  return out
}

const isAbsolutePath = p => /^(?:\/|[A-Za-z]:[\\/]|\\\\|file:)/.test(p)

/** `.map` files: absolute `sources`/`sourceRoot` entries, then the raw-text scan. */
export function scanSourceMap(text, opts) {
  const out = scanText(text, opts)
  let map
  try {
    map = JSON.parse(text)
  } catch {
    return out
  }
  const entries = [...(Array.isArray(map.sources) ? map.sources : []), ...(typeof map.sourceRoot === "string" ? [map.sourceRoot] : [])]
  for (const s of entries) if (typeof s === "string" && isAbsolutePath(s)) out.push({ kind: "absolute-source-entry", line: 0 })
  return out
}

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.isFile()) out.push(p)
  }
  return out
}

/** Files npm would publish: package.json, README/LICENSE-ish, and everything under `files`. */
export function publishedFiles(pkgDir, pkgJson) {
  const out = new Set([join(pkgDir, "package.json")])
  const entries = Array.isArray(pkgJson.files) ? pkgJson.files : ["."]
  for (const raw of entries) {
    const rel = raw.replace(/^\.\//, "").replace(/\/\*\*?(\/\*)?$/, "")
    if (rel.startsWith("!") || /[*?]/.test(rel)) continue // negations/globs: the parent dir entry already covers them
    const p = join(pkgDir, rel)
    if (!existsSync(p)) continue
    if (statSync(p).isDirectory()) for (const f of walk(p)) out.add(f)
    else out.add(p)
  }
  return [...out]
}

export function scanPackageDir(pkgDir, { users = [] } = {}) {
  const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"))
  const findings = []
  for (const file of publishedFiles(pkgDir, pkgJson)) {
    const st = statSync(file)
    if (st.size > MAX_BYTES) continue
    const buf = readFileSync(file)
    if (buf.includes(0)) continue // binary
    const text = buf.toString("utf8")
    const hits = file.endsWith(".map") ? scanSourceMap(text, { users }) : scanText(text, { users })
    for (const h of hits) findings.push({ file: relative(pkgDir, file), ...h })
  }
  return { name: pkgJson.name, version: pkgJson.version, findings }
}

function workspacePackageDirs() {
  const files = execFileSync("git", ["ls-files", "-z", "--", "packages/**/package.json", "adapters/**/package.json"], {
    cwd: ROOT,
    maxBuffer: 1 << 26,
  })
    .toString()
    .split("\0")
    .filter(Boolean)
  const dirs = []
  for (const f of files) {
    if (f.includes("/node_modules/")) continue
    try {
      const j = JSON.parse(readFileSync(join(ROOT, f), "utf8"))
      if (j.name && !j.private) dirs.push(join(ROOT, dirname(f)))
    } catch {}
  }
  return dirs
}

function main() {
  const argv = process.argv.slice(2)
  const extra = []
  let dir
  let explain = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--user") extra.push(argv[++i])
    else if (argv[i] === "--explain") explain = true
    else if (argv[i] === "--dir") dir = resolve(argv[++i])
  }
  const users = localUserNames(extra)
  const dirs = dir ? [dir] : workspacePackageDirs()
  let bad = 0
  let scanned = 0
  for (const d of dirs) {
    if (!existsSync(join(d, "package.json"))) continue
    const r = scanPackageDir(d, { users })
    scanned++
    if (r.findings.length === 0) continue
    bad++
    console.error(`${r.name}@${r.version}: ${r.findings.length} local absolute path(s) in published files`)
    for (const f of r.findings.slice(0, 5)) console.error(`  ${f.file}${f.line ? `:${f.line}` : ""} (${f.kind}${explain && f.shape ? `: ${f.shape}` : ""})`)
  }
  if (bad > 0) {
    console.error(`check-published-paths: FAIL (${bad}/${scanned} packages). Replace the path with a placeholder (e.g. /Users/me/...).`)
    process.exit(1)
  }
  console.log(`check-published-paths: ok (${scanned} packages)`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
