/**
 * Box bundle: the PR's OWN build of the agentproto CLI and the adapters under
 * test, packed so a sandbox box runs this commit instead of the published
 * `@agentproto/cli` it would otherwise `npm i -g` at boot.
 *
 * What it does (host side, after `pnpm build`):
 *   1. walks the workspace dependency closure of `@agentproto/cli` plus each
 *      `@agentproto/adapter-<slug>` under test (dependencies and optional
 *      dependencies that are workspace packages, recursively);
 *   2. `pnpm pack`s every package in that closure, which rewrites each
 *      `workspace:` range to the exact local version, so the tarballs satisfy
 *      each other;
 *   3. writes `BUNDLE.json` (commit, dirty flag, package -> version) and a
 *      single `bundle.tar` holding the tarballs and BUNDLE.json.
 *
 * Box side (`installCommands`): extract into `/opt/agentproto-pr`, `npm
 * install` every tarball in ONE local project (npm satisfies the internal
 * exact-version deps from the sibling tarballs; third-party deps come from
 * the registry exactly as for a published install), then point every
 * `agentproto` on PATH at that CLI. The daemon resolves adapters with
 * `createRequire` from its own location, so they are found in the same tree.
 *
 * Usage: node scripts/conformance/bundle.mjs --out <dir> --adapters a,b,c
 */

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, "..", "..")
export const BOX_PREFIX = "/opt/agentproto-pr"
export const BOX_UPLOAD = "/tmp/agentproto-pr-bundle.tar"

const WORKSPACE_DIRS = ["packages", "adapters"]

/** Every workspace package: name -> { dir, pkg }. Packages may sit one level
 *  deeper (packages/agencies/mastra). */
export function workspacePackages(root = REPO_ROOT) {
  const out = new Map()
  const visit = (dir, depth) => {
    const pj = join(dir, "package.json")
    if (existsSync(pj)) {
      const pkg = JSON.parse(readFileSync(pj, "utf8"))
      if (pkg.name) out.set(pkg.name, { dir, pkg })
      return
    }
    if (depth === 0) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== "node_modules") visit(join(dir, entry.name), depth - 1)
    }
  }
  for (const base of WORKSPACE_DIRS) {
    const top = join(root, base)
    if (!existsSync(top)) continue
    for (const entry of readdirSync(top, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(join(top, entry.name), 1)
    }
  }
  return out
}

/** Workspace dependency closure of `roots` (runtime deps only). Pure over
 *  the `packages` map. Throws on a private package in the closure: npm could
 *  never install it, so the bundle would silently fall back to nothing. */
export function closure(packages, roots) {
  const seen = new Set()
  const stack = [...roots]
  while (stack.length > 0) {
    const name = stack.pop()
    if (seen.has(name)) continue
    const entry = packages.get(name)
    if (!entry) throw new Error(`bundle: ${name} is not a workspace package`)
    seen.add(name)
    for (const field of ["dependencies", "optionalDependencies"]) {
      for (const dep of Object.keys(entry.pkg[field] ?? {})) {
        if (packages.has(dep)) stack.push(dep)
      }
    }
  }
  const names = [...seen].sort()
  const privates = names.filter((name) => packages.get(name).pkg.private)
  if (privates.length > 0) throw new Error(`bundle: private package(s) in the runtime closure: ${privates.join(", ")}`)
  return names
}

/** Every relative file a package.json declares as an entry point (`main`,
 *  `module`, `types`, and each target nested in `exports`). */
function entryPoints(pkg) {
  const collect = (value) => {
    if (typeof value === "string") return [value]
    return value && typeof value === "object" ? Object.values(value).flatMap(collect) : []
  }
  const all = [pkg.main, pkg.module, pkg.types, pkg.exports].flatMap(collect)
  return [...new Set(all.map((file) => file.replace(/^\.\//, "")))]
}

/** Why a package cannot be packed yet, or null when it can. An entry point
 *  under `dist/` needs the build output; any other one (a package shipped as
 *  sources) must exist as declared. `exists` takes a path relative to the
 *  package; a wildcard target names no single file, so it is not checked. */
export function missingEntry(pkg, exists) {
  const entries = entryPoints(pkg)
  if (entries.some((file) => file.startsWith("dist/")) && !exists("dist")) {
    return "has no dist/ (run pnpm build first)"
  }
  const missing = entries.find((file) => !file.startsWith("dist/") && !file.includes("*") && !exists(file))
  return missing ? `has no ${missing}, declared as an entry point` : null
}

export const adapterPackage = (slug) => `@agentproto/adapter-${slug}`

/** Shell commands that install a bundle inside a box (each idempotent). */
export function installCommands({ npmCacheDir = "/tmp/agentproto-npm-cache" } = {}) {
  const prefix = BOX_PREFIX
  return [
    `set -e; sudo rm -rf ${prefix} && sudo mkdir -p ${prefix}/pkgs && sudo chown -R "$(id -u):$(id -g)" ${prefix} && tar -xf ${BOX_UPLOAD} -C ${prefix}/pkgs`,
    `set -e; cd ${prefix} && printf '{"name":"agentproto-pr-box","private":true}\\n' > package.json && npm install --no-audit --no-fund --omit=dev --cache ${npmCacheDir} ./pkgs/*.tgz > ${prefix}/npm-install.log 2>&1 || { tail -40 ${prefix}/npm-install.log; exit 1; }`,
    // Every `agentproto` the box's PATH could resolve now runs this commit.
    `set -e; CLI=${prefix}/node_modules/@agentproto/cli/dist/cli.mjs; chmod +x "$CLI"; for p in $(which -a agentproto 2>/dev/null) /usr/local/bin/agentproto; do sudo ln -sf "$CLI" "$p"; done; agentproto --version`,
    `cat ${prefix}/pkgs/BUNDLE.json`,
  ]
}

function git(args) {
  return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" }).trim()
}

/** Pack the closure into `outDir`. Returns { tar, manifest }. */
export function buildBundle({ outDir, adapters, log = console.error }) {
  const packages = workspacePackages()
  const roots = ["@agentproto/cli", ...adapters.map(adapterPackage)]
  const names = closure(packages, roots)
  const pkgDir = join(outDir, "pkgs")
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(pkgDir, { recursive: true })
  const versions = {}
  for (const name of names) {
    const { dir, pkg } = packages.get(name)
    const problem = missingEntry(pkg, (file) => existsSync(join(dir, file)))
    if (problem) throw new Error(`bundle: ${name} ${problem}`)
    execFileSync("pnpm", ["pack", "--pack-destination", pkgDir], { cwd: dir, stdio: ["ignore", "ignore", "inherit"] })
    versions[name] = pkg.version
  }
  const manifest = {
    commit: git(["rev-parse", "HEAD"]),
    dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "",
    builtAt: new Date().toISOString(),
    adapters,
    packages: versions,
  }
  writeFileSync(join(pkgDir, "BUNDLE.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  const tar = join(outDir, basename(BOX_UPLOAD))
  execFileSync("tar", ["-cf", tar, "-C", pkgDir, "."])
  log(`bundle: ${names.length} packages from ${manifest.commit.slice(0, 9)}${manifest.dirty ? " (dirty)" : ""} -> ${tar}`)
  return { tar, manifest }
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : null
if (invoked === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const flag = (name) => {
    const i = argv.indexOf(name)
    return i === -1 ? null : argv[i + 1]
  }
  const outDir = resolve(flag("--out") ?? "conformance-bundle")
  const adapters = (flag("--adapters") ?? "claude-code,opencode,mastracode").split(",").filter(Boolean)
  const { manifest } = buildBundle({ outDir, adapters })
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`)
}
