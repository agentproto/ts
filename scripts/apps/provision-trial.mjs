#!/usr/bin/env node
/**
 * provision-trial: play `app_provision` and then a requested install of the
 * package over a COPY of an install, and say whether anything changed in the
 * data, the state or the record.
 *
 *   node scripts/apps/provision-trial.mjs --from <daemon dir> --apps <id,id,...> \
 *     --bundles <folder of .agentapp> --work <work folder>
 *
 * The source folder is only read. The records, data and state of the named
 * apps are copied into `--work`, and every path that names data in the copy is
 * rewritten to point there; the script stops before any install if one still
 * points outside the work folder. No daemon is started, no screen is built,
 * and the code folders of the apps are never written.
 *
 * Per app, two passes, each followed by a comparison with the source:
 *   (a) `app_provision` of the bundle's folder: expected `kept`;
 *   (b) `app_install` of the bundle: expected to succeed.
 * A report is written to `<work>/rapport.json`; the exit code is 1 on the
 * first difference.
 */
import { cp, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

const HERE = dirname(fileURLToPath(import.meta.url))
const encodeId = id => encodeURIComponent(id)
const slugOf = id => (id.includes("/") ? id.slice(id.indexOf("/") + 1) : id)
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

/** Is `dir` in a temporary folder or in a git repository (the data-location control would refuse it)? */
export async function workFolderProblem(work) {
  const abs = await realOrSelf(resolve(work))
  const temps = new Set()
  for (const t of [tmpdir(), "/tmp", "/var/tmp", "/private/tmp", "/var/folders", "/private/var/folders"]) temps.add(await realOrSelf(t))
  for (const t of temps) if (inside(abs, t)) return `${work} is in a temporary folder`
  for (let dir = abs; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return `${work} is inside a git repository`
    if (dirname(dir) === dir) break
  }
  return undefined
}

/** The data paths a record names, as [field, value] pairs. */
function dataPathsOf(record) {
  const out = []
  for (const field of ["dataDir", "stateDir", "previousDataDir", "previousStateDir"]) {
    if (typeof record[field] === "string") out.push([field, record[field]])
  }
  for (const [i, bind] of (Array.isArray(record.dataBinds) ? record.dataBinds : []).entries()) {
    for (const key of ["path", "dir", "root"]) if (typeof bind?.[key] === "string") out.push([`dataBinds[${i}].${key}`, bind[key]])
  }
  return out
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function bundleFor(files, appId) {
  const slug = slugOf(appId)
  return files.filter(f => f.endsWith(".agentapp") && basename(f).startsWith(slug)).sort().at(-1)
}

/**
 * @param {{ from: string, apps: string[], bundles: string, work: string }} opts
 * @param {(paths: object) => Promise<object>} openEngine opens the install tools over the copy
 * @returns {Promise<{ ok: boolean, report: object }>}
 */
export async function runTrial(opts, openEngine, log = () => {}) {
  const work = resolve(opts.work)
  const problem = await workFolderProblem(work)
  if (problem !== undefined) throw new Error(`Refusing to run: ${problem}.`)

  const source = JSON.parse(await readFile(join(resolve(opts.from), "apps.json"), "utf8"))
  const wanted = new Map()
  for (const id of opts.apps) {
    const record = (source.apps ?? []).find(a => a.appId === id)
    if (record === undefined) throw new Error(`The source has no app "${id}".`)
    wanted.set(id, record)
  }

  // Copy the records, data and state; rewrite every data path to the copy.
  const original = new Map()
  const copied = []
  for (const [id, record] of wanted) {
    const copy = structuredClone(record)
    const dataCopy = join(work, "data", encodeId(id))
    const stateCopy = join(work, "state", encodeId(id))
    original.set(id, { dataDir: record.dataDir, stateDir: record.stateDir })
    if (typeof copy.dataDir === "string") copy.dataDir = dataCopy
    if (typeof copy.stateDir === "string") copy.stateDir = stateCopy
    if (typeof copy.previousDataDir === "string") copy.previousDataDir = dataCopy
    if (typeof copy.previousStateDir === "string") copy.previousStateDir = stateCopy
    copied.push(copy)
  }
  // The guard comes before anything is copied or installed.
  for (const copy of copied) {
    for (const [field, value] of dataPathsOf(copy)) {
      if (!inside(resolve(value), work)) throw new Error(`Refusing to run: ${value} still points outside the work folder (${copy.appId}, ${field}).`)
    }
  }
  await mkdir(work, { recursive: true })
  for (const [id, record] of wanted) {
    if (typeof record.dataDir === "string" && (await exists(record.dataDir))) await cp(record.dataDir, join(work, "data", encodeId(id)), { recursive: true })
    if (typeof record.stateDir === "string" && (await exists(record.stateDir))) await cp(record.stateDir, join(work, "state", encodeId(id)), { recursive: true })
  }
  await writeFile(join(work, "apps.json"), `${JSON.stringify({ apps: copied, runs: [], applied: [] }, null, 2)}\n`, "utf8")

  const bundleFiles = (await readdir(resolve(opts.bundles))).map(f => join(resolve(opts.bundles), f))
  const engine = await openEngine({
    persistPath: join(work, "apps.json"),
    appsDir: join(work, "apps"),
    workspacesConfigPath: join(work, "workspaces.json"),
    cacheDir: join(work, "cache", "catalog"),
  })
  const report = { apps: [], differences: 0 }
  try {
    for (const copy of copied) {
      const id = copy.appId
      const bundle = bundleFor(bundleFiles, id)
      if (bundle === undefined) throw new Error(`No .agentapp for "${id}" in ${opts.bundles}.`)
      const expected = { dataDir: copy.dataDir, stateDir: copy.stateDir, installedAt: copy.installedAt }
      const entry = { appId: id, bundle: basename(bundle), passes: [] }
      report.apps.push(entry)

      const check = async (pass, extra) => {
        const differences = [...extra]
        const now = engine.record(id)
        for (const field of ["dataDir", "stateDir", "installedAt"]) {
          if (now?.[field] !== expected[field]) differences.push(`record ${field}: expected ${expected[field]}, found ${now?.[field]}`)
        }
        for (const [label, copyDir, sourceDir] of [["data", expected.dataDir, original.get(id).dataDir], ["state", expected.stateDir, original.get(id).stateDir]]) {
          if (typeof copyDir !== "string" || typeof sourceDir !== "string") continue
          if (!(await exists(sourceDir))) continue
          const [a, b] = [await engine.manifest(sourceDir), await engine.manifest(copyDir)]
          const delta = engine.compare(a, b)
          for (const kind of ["added", "removed", "changed"]) for (const p of delta[kind]) differences.push(`${label} ${kind}: ${p}`)
        }
        entry.passes.push({ pass, differences })
        report.differences += differences.length
        return differences
      }

      // (a) the host's own initiative: the app was installed by hand, so it is kept.
      const unpacked = await engine.unpack(bundle, join(work, "unpacked", slugOf(id)))
      const provisioned = await engine.provision({ dir: unpacked })
      const extraA = provisioned.action === "kept" ? [] : [`app_provision answered "${provisioned.action}", not "kept"`]
      if ((await check("provision", extraA)).length > 0) return finish(work, report, false)
      // (b) a requested install of the package.
      let extraB = []
      try {
        await engine.installBundle(bundle)
      } catch (err) {
        extraB = [`app_install failed: ${err instanceof Error ? err.message : String(err)}`]
      }
      if ((await check("install", extraB)).length > 0) return finish(work, report, false)
      log(`No difference in data, state or record for ${id}.`)
    }
  } finally {
    await engine.close()
  }
  return finish(work, report, true)
}

async function finish(work, report, ok) {
  await writeFile(join(work, "rapport.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8")
  return { ok, report }
}

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: { from: { type: "string" }, apps: { type: "string" }, bundles: { type: "string" }, work: { type: "string" } } })
  if (!values.from || !values.apps || !values.bundles || !values.work) {
    process.stderr.write("usage: provision-trial.mjs --from <daemon dir> --apps <id,id,...> --bundles <folder> --work <folder>\n")
    return 2
  }
  const engineUrl = pathToFileURL(join(HERE, "..", "..", "packages", "runtime", "dist", "app-provision-trial.mjs")).href
  const openEngine = async paths => (await import(engineUrl)).openTrialEngine(paths)
  try {
    const { ok, report } = await runTrial(
      { from: values.from, apps: values.apps.split(",").map(s => s.trim()).filter(Boolean), bundles: values.bundles, work: values.work },
      openEngine,
      line => process.stdout.write(`${line}\n`),
    )
    if (!ok) process.stderr.write(`Differences found: see ${join(resolve(values.work), "rapport.json")}\n`)
    void report
    return ok ? 0 : 1
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)))
}
