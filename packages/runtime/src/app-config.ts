/**
 * The "example followed, real config ignored" rule for `data.config`.
 *
 * An app ships an EXAMPLE config in its code dir (`config.example.json`,
 * committed) and reads the REAL config from its data dir
 * (`<dataDir>/config.json`, never in code or git). On first initialization
 * the daemon seeds the real file from the example, without overwriting one
 * that is already there, and reports the app as "config not filled" in
 * `app_list` until the operator replaces the shipped example with real
 * values. Nothing here ever refuses to start the app.
 */

import { constants, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { appConfigExampleName } from "@agentproto/app"

import type { InstalledApp } from "./app-registry.js"

/**
 * Whether the app's declared config is still "not filled": the real file is
 * missing from the data dir, OR its content is byte-identical to the example
 * shipped in code (i.e. seeded but never replaced). An app that declares no
 * `data.config` is never pending.
 */
export function isAppConfigPending(
  app: Pick<InstalledApp, "dataConfig" | "dir">,
  dataDir: string,
): boolean {
  const configFile = app.dataConfig
  if (configFile === undefined) return false

  let real: string
  try {
    real = readFileSync(join(dataDir, configFile), "utf8")
  } catch {
    return true
  }

  const examplePath = join(app.dir, appConfigExampleName(configFile))
  if (!existsSync(examplePath)) return false
  try {
    return real === readFileSync(examplePath, "utf8")
  } catch {
    return false
  }
}

/**
 * Seed `<dataDir>/<configFile>` from the example in the code dir. A file
 * already present is left untouched (`COPYFILE_EXCL`). Best-effort: returns
 * whether a copy happened; a missing example or an unwritable data dir is
 * the caller's to report, never a throw.
 */
export function seedAppConfigExample(opts: {
  dir: string
  dataDir: string
  configFile: string
}): boolean {
  const src = join(opts.dir, appConfigExampleName(opts.configFile))
  const dest = join(opts.dataDir, opts.configFile)
  try {
    mkdirSync(opts.dataDir, { recursive: true })
    copyFileSync(src, dest, constants.COPYFILE_EXCL)
    return true
  } catch {
    return false
  }
}
