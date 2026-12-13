/**
 * The "example followed, real config ignored" rule for `data.config`.
 *
 * An app declares the canonical `{ example, file }` pair: `example` is the
 * tracked example in its code dir, `file` is the REAL config resolved in its
 * data dir (never in code or git). On first initialization the daemon seeds
 * the real file from the example, without overwriting one that is already
 * there, and reports the app as "config not filled" in `app_list` until the
 * operator replaces the shipped example with real values. Nothing here ever
 * refuses to start the app.
 */

import { constants, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"

import type { InstalledApp } from "../apps/registry.js"

type AppConfigPair = { readonly example: string; readonly file: string }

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
  const config = app.dataConfig
  if (config === undefined) return false

  let real: string
  try {
    real = readFileSync(join(dataDir, config.file), "utf8")
  } catch {
    return true
  }

  const examplePath = join(app.dir, config.example)
  if (!existsSync(examplePath)) return false
  try {
    return real === readFileSync(examplePath, "utf8")
  } catch {
    return false
  }
}

/**
 * Seed the real config file (`config.file`) in the data dir from the example
 * (`config.example`) in the code dir. A file already present is left
 * untouched (`COPYFILE_EXCL`). Best-effort: returns whether a copy happened;
 * a missing example or an unwritable data dir is the caller's to report,
 * never a throw.
 */
export function seedAppConfigExample(opts: {
  dir: string
  dataDir: string
  config: AppConfigPair
}): boolean {
  const src = join(opts.dir, opts.config.example)
  const dest = join(opts.dataDir, opts.config.file)
  try {
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(src, dest, constants.COPYFILE_EXCL)
    return true
  } catch {
    return false
  }
}
