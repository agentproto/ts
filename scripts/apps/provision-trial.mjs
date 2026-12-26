#!/usr/bin/env node
/**
 * provision-trial: play `app_provision` and then a requested install of the
 * package over a COPY of an install, and say whether anything changed in the
 * data, the state or the record.
 *
 *   node scripts/apps/provision-trial.mjs --from <daemon dir> --apps <id,id,...> \
 *     --bundles <folder of .agentapp> --work <work folder> [--runtime <folder>]
 *
 * A local gateway runs inside this process for the length of the trial. Play
 * it on a fake install first, never on a real one before that.
 *
 * The source folder is only read. The records, data and state of the named
 * apps are copied into `--work`, and every path that names data in the copy is
 * rewritten to point there. Before the runtime is loaded, the agentproto home
 * and the app data root are pointed into `--work` too, so a default path
 * nobody thought of falls into the copy. The script stops, before any install,
 * when the source cannot be copied faithfully (a data or state folder that is
 * itself a symbolic link, or a link inside it that leaves the folder, a record
 * with no data or state folder, a missing data root marker, an app that
 * declares services, a work folder that is not new or whose path goes through
 * a symbolic link).
 *
 * Per app, two passes, each followed by a comparison with the source, made
 * with this script's own fingerprint of the files and its own reading of
 * `apps.json`:
 *   (a) `app_provision` of the bundle's folder: expected `kept`;
 *   (b) `app_install` of the bundle: expected to succeed.
 * A report is written to `<work>/report.json`; the exit code is 1 on the first
 * difference.
 *
 * `--runtime <folder>` says where `@agentproto/runtime` and `@agentproto/app`
 * are loaded from (default: this repository's `packages/runtime`), for instance
 * a folder where the published packages are installed.
 */
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { cp, lstat, mkdir, readFile, readdir, readlink, realpath, writeFile } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT_MARKER = ".agentproto-data-root.json"
const encodeId = id => encodeURIComponent(id)
const inside = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)

/** The real path of `path`, resolving the part of it that exists (the rest may not be created yet). */
async function realOrSelf(path) {
  const abs = resolve(path)
  for (let dir = abs, tail = ""; ; dir = dirname(dir)) {
    try {
      return join(await realpath(dir), tail)
    } catch {
      if (dirname(dir) === dir) return abs
      tail = join(basename(dir), tail)
    }
  }
}

/** Is `work` in a temporary folder or in a git repository (the data-location control would refuse it)? */
export async function workFolderProblem(work) {
  const abs = await realOrSelf(work)
  for (const t of [tmpdir(), "/tmp", "/var/tmp", "/private/tmp", "/var/folders", "/private/var/folders"]) {
    if (inside(abs, await realOrSelf(t))) return `${work} is in a temporary folder`
  }
  for (let dir = abs; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return `${work} is inside a git repository`
    if (dirname(dir) === dir) break
  }
  return undefined
}

async function isLink(path) {
  try {
    return (await lstat(path)).isSymbolicLink()
  } catch {
    return false
  }
}

async function exists(path) {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/** Every entry of a folder with a fingerprint of its content: `path -> "file:<sha256>" | "link:<target>" | "dir"`. */
export async function fingerprint(root) {
  const out = new Map()
  async function walk(dir, prefix) {
    for (const name of (await readdir(dir)).sort()) {
      const full = join(dir, name)
      const rel = `${prefix}${name}`
      const info = await lstat(full)
      if (info.isSymbolicLink()) out.set(rel, `link:${await readlink(full)}`)
      else if (info.isDirectory()) {
        out.set(rel, "dir")
        await walk(full, `${rel}/`)
      } else out.set(rel, `file:${createHash("sha256").update(await readFile(full)).digest("hex")}`)
    }
  }
  if (await exists(root)) await walk(root, "")
  return out
}

export function compareFingerprints(before, after) {
  const added = [...after.keys()].filter(k => !before.has(k))
  const removed = [...before.keys()].filter(k => !after.has(k))
  const changed = [...after.keys()].filter(k => before.has(k) && before.get(k) !== after.get(k))
  return { added, removed, changed }
}

/** The first symbolic link under `root` that leads outside it, or undefined. */
async function escapingLink(root) {
  if (!(await exists(root))) return undefined
  const base = await realOrSelf(root)
  async function walk(dir) {
    for (const name of await readdir(dir)) {
      const full = join(dir, name)
      const info = await lstat(full)
      if (info.isSymbolicLink()) {
        const target = await realOrSelf(resolve(dirname(full), await readlink(full)))
        if (!inside(target, base)) return full
      } else if (info.isDirectory()) {
        const found = await walk(full)
        if (found !== undefined) return found
      }
    }
    return undefined
  }
  return walk(root)
}

/** The data paths a record names, as [field, value] pairs. */
function dataPathsOf(record) {
  const out = []
  for (const field of ["dataDir", "stateDir", "previousDataDir", "previousStateDir"]) {
    if (typeof record[field] === "string") out.push([field, record[field]])
  }
  return out
}

/** The root marker (`.agentproto-data-root.json`) of the nearest ancestor of `dir` that has one. */
async function rootMarkerOf(dir) {
  for (let cur = resolve(dir); ; cur = dirname(cur)) {
    try {
      const parsed = JSON.parse(await readFile(join(cur, ROOT_MARKER), "utf8"))
      if (typeof parsed?.id === "string" && typeof parsed?.createdAt === "string") return parsed
    } catch {
      // no marker here
    }
    if (dirname(cur) === cur) return undefined
  }
}

/** Does the front matter of an APP.md declare `services`? (Read as text: an empty list is none.) */
export function declaresServices(appMd) {
  const lines = appMd.split(/\r?\n/)
  if (lines[0]?.trim() !== "---") return false
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") break
    const m = /^services\s*:\s*(.*)$/.exec(line)
    if (m !== null) return !/^(\[\s*\]|\{\s*\}|null|~)$/.test(m[1].trim())
  }
  return false
}

const appMdId = appMd => /^id\s*:\s*["']?([^"'\s#]+)["']?\s*$/m.exec(appMd.split(/^---\s*$/m)[1] ?? "")?.[1]

/** `1.2.3`, `1.2.3-rc.1`: numeric order of the release, a pre-release before its release. */
export function compareVersions(a, b) {
  const parse = v => {
    const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(String(v ?? ""))
    return m === null ? { nums: [0, 0, 0], pre: undefined } : { nums: [1, 2, 3].map(i => Number(m[i] ?? 0)), pre: m[4] }
  }
  const [x, y] = [parse(a), parse(b)]
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i]
  if (x.pre === y.pre) return 0
  if (x.pre === undefined) return 1
  if (y.pre === undefined) return -1
  return x.pre.localeCompare(y.pre, "en", { numeric: true })
}

/**
 * Unpack every `.agentapp` of the folder once and read each one's own id and version: the file name says nothing.
 * A file that cannot be unpacked is left out.
 */
async function readBundles(bundleFiles, work, unpack) {
  const out = []
  for (const [i, file] of bundleFiles.filter(f => f.endsWith(".agentapp")).sort().entries()) {
    try {
      const unpacked = await unpack(file, join(work, "unpacked", String(i)))
      const appMd = await readFile(join(unpacked.dir, ".agentproto", "APP.md"), "utf8").catch(() => "")
      out.push({ file, dir: unpacked.dir, id: unpacked.id, version: unpacked.version, appMd })
    } catch {
      // not a package this trial can read
    }
  }
  return out
}

/** The package for `appId`: among the bundles whose own id is exactly `appId`, the one with the highest version. */
function chooseBundle(appId, bundles, bundlesDir) {
  const found = bundles.filter(b => b.id === appId && appMdId(b.appMd) === appId).sort((a, b) => compareVersions(b.version, a.version))
  if (found.length === 0) throw new Error(`No .agentapp for "${appId}" in ${bundlesDir}.`)
  const best = found[0]
  if (declaresServices(best.appMd)) throw new Error(`Refusing to run: the package ${basename(best.file)} declares services.`)
  return { file: best.file, dir: best.dir }
}

async function finish(work, report, ok) {
  await writeFile(join(work, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8")
  return { ok, report }
}

/**
 * @param {{ from: string, apps: string[], bundles: string, work: string, unpack: (file: string, dest: string) => Promise<{ dir: string, id: string, version?: string }> }} opts
 * @param {(ctx: { work: string, home: string }) => Promise<{ provision: (args: object) => Promise<object>, installBundle: (file: string) => Promise<object>, close: () => Promise<void> }>} openEngine
 *   opens the install tools over the copy, once the environment points into the work folder
 * @returns {Promise<{ ok: boolean, report: object }>}
 */
export async function runTrial(opts, openEngine, log = () => {}) {
  const work = resolve(opts.work)
  const from = resolve(opts.from)
  const problem = await workFolderProblem(work)
  if (problem !== undefined) throw new Error(`Refusing to run: ${problem}.`)
  const [realWork, realFrom] = [await realOrSelf(work), await realOrSelf(from)]
  // The work folder, or a folder above it, being a link would send the copy and the run to another place.
  if (realWork !== work) throw new Error(`Refusing to run: the path of ${work} goes through a symbolic link (it is ${realWork}).`)
  if (inside(realWork, realFrom) || inside(realFrom, realWork)) throw new Error(`Refusing to run: ${work} and ${from} are nested in each other.`)
  if (existsSync(work) && (await readdir(work)).length > 0) throw new Error(`Refusing to run: ${work} is not empty.`)

  const source = JSON.parse(await readFile(join(from, "apps.json"), "utf8"))
  const wanted = new Map()
  for (const id of opts.apps) {
    const record = (source.apps ?? []).find(a => a.appId === id)
    if (record === undefined) throw new Error(`The source has no app "${id}".`)
    for (const field of ["dataDir", "stateDir"]) {
      if (typeof record[field] !== "string" || record[field] === "") throw new Error(`Refusing to run: the record of ${id} has no ${field}.`)
    }
    // The record keeps no services: the code folder's own APP.md says whether the installed app declares any.
    const installedMd = typeof record.dir === "string" ? await readFile(join(record.dir, ".agentproto", "APP.md"), "utf8").catch(() => undefined) : undefined
    if (installedMd !== undefined && declaresServices(installedMd)) throw new Error(`Refusing to run: ${id} declares services.`)
    for (const [plane, dir] of [["data", record.dataDir], ["state", record.stateDir]]) {
      // A folder that is itself a link would be copied as a link and the engine would work on its target.
      if (await isLink(dir)) throw new Error(`Refusing to run: the ${plane} folder of ${id} (${dir}) is a symbolic link.`)
      const link = await escapingLink(dir)
      if (link !== undefined) throw new Error(`Refusing to run: ${link} leads outside the ${plane} folder of ${id}.`)
    }
    wanted.set(id, record)
  }

  // Plan the copy: each data and state folder, under a copy of its root marker when the record has a root id.
  const plan = []
  const markers = new Map() // path of a copied marker -> content
  for (const [id, record] of wanted) {
    const target = { id, record, original: { dataDir: record.dataDir, stateDir: record.stateDir } }
    for (const [plane, dirField, rootField] of [["data", "dataDir", "dataRootId"], ["state", "stateDir", "stateRootId"]]) {
      let parent = join(work, plane)
      const rootId = record[rootField]
      if (typeof rootId === "string" && rootId !== "") {
        const marker = await rootMarkerOf(record[dirField])
        if (marker === undefined || marker.id !== rootId) throw new Error(`Refusing to run: the ${plane} root marker of ${id} (${rootId}) cannot be read from ${record[dirField]}.`)
        parent = join(work, "roots", plane, encodeId(rootId))
        markers.set(join(parent, ROOT_MARKER), marker)
      }
      target[dirField] = join(parent, encodeId(id))
    }
    plan.push(target)
  }
  const copies = plan.map(t => {
    const copy = structuredClone(t.record)
    copy.dataDir = t.dataDir
    copy.stateDir = t.stateDir
    if (typeof copy.previousDataDir === "string") copy.previousDataDir = t.dataDir
    if (typeof copy.previousStateDir === "string") copy.previousStateDir = t.stateDir
    return copy
  })
  // The guard comes before anything is copied or installed.
  for (const copy of copies) {
    for (const [field, value] of dataPathsOf(copy)) {
      if (!inside(resolve(value), work)) throw new Error(`Refusing to run: ${value} still points outside the work folder (${copy.appId}, ${field}).`)
    }
  }

  // The bundles are unpacked and judged before anything is copied or installed.
  const bundleFiles = (await readdir(resolve(opts.bundles))).map(f => join(resolve(opts.bundles), f))
  const bundles = await readBundles(bundleFiles, work, opts.unpack)
  const chosen = new Map()
  for (const copy of copies) chosen.set(copy.appId, chooseBundle(copy.appId, bundles, opts.bundles))

  const home = join(work, "home")
  await mkdir(home, { recursive: true })
  for (const [path, marker] of markers) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${JSON.stringify(marker, null, 2)}\n`, "utf8")
  }
  for (const t of plan) {
    for (const [original, copy] of [[t.original.dataDir, t.dataDir], [t.original.stateDir, t.stateDir]]) {
      if (await exists(original)) await cp(original, copy, { recursive: true, verbatimSymlinks: true })
      else await mkdir(copy, { recursive: true })
      if (await isLink(copy) || !inside(await realOrSelf(copy), realWork)) throw new Error(`Refusing to run: ${copy} is not inside the work folder once copied.`)
      const link = await escapingLink(copy)
      if (link !== undefined) throw new Error(`Refusing to run: ${link} leads outside its folder in the copy.`)
    }
  }
  await writeFile(join(home, "apps.json"), `${JSON.stringify({ apps: copies, runs: [], applied: [] }, null, 2)}\n`, "utf8")

  // Everything the tools default to falls into the copy, before the runtime is loaded.
  const user = join(work, "user")
  await mkdir(user, { recursive: true })
  const env = { AGENTPROTO_HOME: home, AGENTPROTO_APP_DATA_ROOT: join(home, "app-data"), HOME: user, USERPROFILE: user }
  // Any other AGENTPROTO_* variable inherited from the caller (a daemon session's token, its address)
  // is removed for the run, so nothing reaches a real daemon; all are put back at the end.
  const saved = {}
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("AGENTPROTO_") && !(k in env)) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
  }
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  const report = { apps: [], differences: 0 }
  let engine
  try {
    engine = await openEngine({ work, home })
    for (const copy of copies) {
      const id = copy.appId
      const expected = { dataDir: copy.dataDir, stateDir: copy.stateDir, installedAt: copy.installedAt }
      const t = plan.find(p => p.id === id)
      const entry = { appId: id, bundle: basename(chosen.get(id).file), passes: [] }
      report.apps.push(entry)

      const check = async (pass, extra) => {
        const differences = [...extra]
        const now = JSON.parse(await readFile(join(home, "apps.json"), "utf8")).apps?.find(a => a.appId === id)
        for (const field of ["dataDir", "stateDir", "installedAt"]) {
          if (now?.[field] !== expected[field]) differences.push(`record ${field}: expected ${expected[field]}, found ${now?.[field]}`)
        }
        for (const [label, copyDir, sourceDir] of [["data", expected.dataDir, t.original.dataDir], ["state", expected.stateDir, t.original.stateDir]]) {
          if (!(await exists(sourceDir))) continue
          const delta = compareFingerprints(await fingerprint(sourceDir), await fingerprint(copyDir))
          for (const kind of ["added", "removed", "changed"]) for (const p of delta[kind]) differences.push(`${label} ${kind}: ${p}`)
        }
        entry.passes.push({ pass, differences })
        report.differences += differences.length
        return differences
      }

      // (a) the host's own initiative: the app was installed by hand, so it is kept.
      const provisioned = await engine.provision({ dir: chosen.get(id).dir, appId: id })
      const extraA = provisioned.action === "kept" ? [] : [`app_provision answered "${provisioned.action}", not "kept"`]
      if ((await check("provision", extraA)).length > 0) return await finish(work, report, false)
      // (b) a requested install of the package.
      let extraB = []
      try {
        await engine.installBundle(chosen.get(id).file)
      } catch (err) {
        extraB = [`app_install failed: ${err instanceof Error ? err.message : String(err)}`]
      }
      if ((await check("install", extraB)).length > 0) return await finish(work, report, false)
      log(`No difference in data, state or record for ${id}.`)
    }
  } finally {
    await engine?.close()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  return await finish(work, report, true)
}

const freePort = () =>
  new Promise((res, rej) => {
    const srv = createServer()
    srv.once("error", rej)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address()
      srv.close(() => res(port))
    })
  })

/** `@agentproto/runtime` and `@agentproto/app` as installed under `runtimeDir` (default: this repository's runtime). */
export async function loadRuntime(runtimeDir) {
  const dir = resolve(runtimeDir ?? join(HERE, "..", "..", "packages", "runtime"))
  const runtimeEntry = createRequire(join(dir, "package.json")).resolve("@agentproto/runtime")
  const appEntry = createRequire(runtimeEntry).resolve("@agentproto/app")
  let pkgDir = dirname(runtimeEntry)
  while (!existsSync(join(pkgDir, "package.json")) || JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).name !== "@agentproto/runtime") pkgDir = dirname(pkgDir)
  return {
    runtimeEntry,
    appEntry,
    version: JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version,
  }
}

/** The runtime's own gateway, started in this process over the copy (the environment already points into it). */
export async function openRealEngine({ work }, loaded) {
  const runtime = await import(pathToFileURL(loaded.runtimeEntry).href)
  await mkdir(join(work, "workspace"), { recursive: true })
  const gateway = await runtime.createGateway({
    workspace: join(work, "workspace"),
    specs: [],
    port: await freePort(),
    boot: false,
    persist: true,
    version: loaded.version,
    build: { sha: "provision-trial" },
    resolveAgentAdapter: async () => ({
      commandPreview: "provision trial",
      async startSession() {
        throw new Error("The provision trial starts no session.")
      },
    }),
  })
  const call = async (name, args) => {
    const res = await fetch(`${gateway.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    })
    const raw = await res.text()
    const body = res.headers.get("content-type")?.includes("text/event-stream") ? (raw.split("\n").find(l => l.startsWith("data:")) ?? "data:{}").slice(5) : raw
    const rpc = JSON.parse(body)
    if (rpc.error !== undefined) throw new Error(`daemon replied with a JSON-RPC error: ${JSON.stringify(rpc.error)}`)
    const text = rpc.result?.content?.find(c => c.type === "text")?.text ?? ""
    if (rpc.result?.isError === true) throw new Error(text)
    return JSON.parse(text)
  }
  return {
    provision: args => call("app_provision", args),
    installBundle: file => call("app_install", { file }),
    close: () => gateway.stop(),
  }
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { from: { type: "string" }, apps: { type: "string" }, bundles: { type: "string" }, work: { type: "string" }, runtime: { type: "string" } },
  })
  if (!values.from || !values.apps || !values.bundles || !values.work) {
    process.stderr.write("usage: provision-trial.mjs --from <daemon dir> --apps <id,id,...> --bundles <folder> --work <folder> [--runtime <folder>]\n")
    return 2
  }
  try {
    const loaded = await loadRuntime(values.runtime)
    const { unpackApp } = await import(pathToFileURL(loaded.appEntry).href)
    const { ok } = await runTrial(
      {
        from: values.from,
        apps: values.apps.split(",").map(s => s.trim()).filter(Boolean),
        bundles: values.bundles,
        work: values.work,
        unpack: async (file, dest) => {
          const { dir, manifest } = await unpackApp({ file, dest })
          return { dir, id: manifest.id, version: manifest.version }
        },
      },
      ctx => openRealEngine(ctx, loaded),
      line => process.stdout.write(`${line}\n`),
    )
    if (!ok) process.stderr.write(`Differences found: see ${join(resolve(values.work), "report.json")}\n`)
    return ok ? 0 : 1
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)))
}
