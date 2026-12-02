#!/usr/bin/env node
/**
 * Pin planner for the harness conformance suite
 * (.github/workflows/harness-conformance.yml, scripts/conformance/).
 *
 *   plan --base <git-ref>   print the adapters whose npm pin (spawn pin,
 *                           install pin or package.json harness dependency)
 *                           differs from <git-ref>:
 *                           {"include":[{"adapter":..}],"changed":[...]}
 *
 * The one-turn PONG smoke this file used to run is folded into the suite's
 * T0/T1 scenarios (scripts/conformance/run.mjs), so there is one suite.
 * `pickFreeModel` stays exported for the suite's free opencode lane.
 */

import { execFile } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { collectPins, pinsFromSources } from "./check-adapter-pins.mjs"

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "..")

/** Pick a zero-priced active model from `opencode models <provider> --verbose`. Pure. */
export function pickFreeModel(verboseOutput) {
  const lines = verboseOutput.split("\n")
  const free = []
  for (let i = 0; i < lines.length; i++) {
    const header = /^([\w.-]+\/[\w.:/-]+)$/.exec(lines[i].trim())
    if (!header || lines[i + 1]?.trim() !== "{") continue
    let end = i + 1
    while (end < lines.length && lines[end] !== "}") end++
    let info
    try {
      info = JSON.parse(lines.slice(i + 1, end + 1).join("\n"))
    } catch {
      continue
    }
    const cost = info.cost
    const zero =
      cost && cost.input === 0 && cost.output === 0 && (cost.cache?.read ?? 0) === 0 && (cost.cache?.write ?? 0) === 0
    const textOut = info.capabilities?.output?.text !== false
    if (zero && info.status !== "deprecated" && textOut) free.push(header[1])
    i = end
  }
  free.sort()
  return free[0] ?? null
}

/** Adapters whose npm pins differ between two pin sets. Pure. */
export function diffPins(basePins, headPins) {
  const key = (pin) => `${pin.adapter}\u0000${pin.package}`
  const base = new Map(basePins.map((pin) => [key(pin), pin.pinned]))
  const changed = new Map()
  for (const pin of headPins) {
    const before = base.get(key(pin))
    // A pin that is new on the head side counts as changed (before === undefined).
    if (before !== pin.pinned) {
      const list = changed.get(pin.adapter) ?? []
      list.push({ package: pin.package, from: before ?? null, to: pin.pinned })
      changed.set(pin.adapter, list)
    }
  }
  return [...changed.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([adapter, changes]) => ({ adapter, changes }))
}

/**
 * Plan from two readers `(adapter, "src/index.ts" | "package.json") -> text | null`.
 * Both sides read package.json as well as index.ts, so a dependency pin that
 * did not move is not mistaken for a new one. Pure.
 */
export function planFromSources(adapters, readHead, readBase) {
  const collect = (read) => {
    const pins = []
    for (const adapter of adapters) {
      const index = read(adapter, "src/index.ts")
      if (index === null) continue
      for (const pin of pinsFromSources(index, read(adapter, "package.json"))) pins.push({ adapter, ...pin })
    }
    return pins
  }
  return diffPins(collect(readBase), collect(readHead))
}

async function planFromGit(baseRef) {
  const adapters = [...new Set(collectPins().pins.map((pin) => pin.adapter))]
  const baseFiles = new Map()
  for (const adapter of adapters) {
    for (const file of ["src/index.ts", "package.json"]) {
      try {
        const { stdout } = await execFileAsync("git", ["show", `${baseRef}:adapters/${adapter}/${file}`], {
          cwd: ROOT,
          maxBuffer: 16 * 1024 * 1024,
        })
        baseFiles.set(`${adapter}/${file}`, stdout)
      } catch {
        // absent on the base side
      }
    }
  }
  const readHead = (adapter, file) => {
    const path = join(ROOT, "adapters", adapter, file)
    return existsSync(path) ? readFileSync(path, "utf8") : null
  }
  const readBase = (adapter, file) => baseFiles.get(`${adapter}/${file}`) ?? null
  return planFromSources(adapters, readHead, readBase)
}

function flag(argv, name) {
  const index = argv.indexOf(name)
  return index === -1 ? null : argv[index + 1]
}

async function main() {
  const [command, ...argv] = process.argv.slice(2)
  if (command === "plan") {
    const base = flag(argv, "--base")
    if (!base) throw new Error("plan needs --base <git-ref>")
    const changed = await planFromGit(base)
    process.stdout.write(`${JSON.stringify({ include: changed.map(({ adapter }) => ({ adapter })), changed })}\n`)
    return
  }
  throw new Error("usage: adapter-pin-smoke.mjs plan --base <ref>")
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
