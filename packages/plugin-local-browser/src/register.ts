/**
 * Register a chrome-devtools-mcp invocation in
 * `~/.agentproto/imported-mcps.json` so the daemon's MCP proxy
 * picks it up on next restart and exposes its 29 browser tools
 * (navigate, click, type, screenshot, …) through `/mcp` to every
 * tunnel-connected host.
 *
 * Schema mirrors what `@agentproto/runtime`'s mcp-imports loader
 * normalises into `{ version, imports[] }`. We write directly
 * instead of depending on @agentproto/runtime — keeps this plugin
 * a leaf package with no workspace coupling, and the loader's
 * `normalize()` casts our snapshot back to its `DiscoveredMcp`
 * type at read time without runtime validation.
 *
 * Entry id is namespaced under `plugin:local-browser:<directory>`
 * so re-running setup with a different profile updates the same
 * row instead of accumulating.
 */

import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const IMPORTED_MCPS_PATH = (home?: string): string =>
  join(
    (home === undefined ? process.env.AGENTPROTO_HOME : undefined) ?? join(home ?? homedir(), ".agentproto"),
    "imported-mcps.json"
  )

const IMPORT_ID_PREFIX = "plugin:local-browser"
const IMPORT_ALIAS = "local-browser"

export interface RegisterOptions {
  /** Absolute path to the agentproto Chrome user-data-dir clone. */
  userDataDir: string
  /** Profile directory inside the user-data-dir to drive
   *  (`Default`, `Profile 1`, …). */
  profileDirectory: string
  /** Absolute path to the `chrome-devtools-mcp` bin. Resolved by
   *  the install step; we register it verbatim so the daemon's proxy
   *  spawns it directly without going through any `npx` shim. */
  chromeMcpBin: string
  /** Override the path to imported-mcps.json (for tests). */
  importsPath?: string
  /** Additional Chrome flags. The plugin already passes
   *  `--profile-directory=...`; you can add headless, viewport, etc. */
  extraChromeArgs?: string[]
}

export interface RegisterResult {
  /** Absolute path that was written. */
  importsPath: string
  /** True when an existing entry was overwritten (vs created fresh). */
  replaced: boolean
  /** The id we wrote. */
  id: string
}

interface ImportEntry {
  id: string
  alias: string
  addedAt: string
  /** Additive P1 fields — written for our own entry, passed through
   *  untouched on every other entry (incl. `secretRefs`). */
  origin?: { kind: string; scope: string; name: string }
  resolve?: "live" | "snapshot"
  /** The program gets a basic environment, not the daemon's (`ImportedMcpEntry.programEnv`). */
  programEnv?: "declared"
  snapshot: {
    id: string
    source: string
    scope: string
    name: string
    type: "stdio"
    command: string
    args: string[]
    cwd?: string
    env: Record<string, string>
  }
}

interface ImportedMcpsFile {
  version: number
  imports: ImportEntry[]
}

export async function registerLocalBrowser(
  opts: RegisterOptions
): Promise<RegisterResult> {
  const path = opts.importsPath ?? IMPORTED_MCPS_PATH()
  const id = `${IMPORT_ID_PREFIX}:${opts.profileDirectory}`

  const args = [
    "--userDataDir",
    opts.userDataDir,
    `--chromeArg=--profile-directory=${opts.profileDirectory}`,
  ]
  for (const extra of opts.extraChromeArgs ?? []) {
    args.push(`--chromeArg=${extra}`)
  }

  const entry: ImportEntry = {
    id,
    alias: IMPORT_ALIAS,
    addedAt: new Date().toISOString(),
    origin: { kind: "plugin", scope: "plugin:local-browser", name: IMPORT_ALIAS },
    // No discovery source: the stored snapshot is authoritative.
    resolve: "snapshot",
    snapshot: {
      id,
      source: "plugin",
      scope: "plugin:local-browser",
      name: IMPORT_ALIAS,
      type: "stdio",
      command: opts.chromeMcpBin,
      args,
      env: {},
    },
  }

  const { config: current, raw } = await loadFile(path)
  const others = current.imports.filter(
    e => e.id !== id && !e.id.startsWith(`${IMPORT_ID_PREFIX}:`)
  )
  // The same program registered again keeps what it had; a new or changed one gets the basic environment.
  const prior = current.imports.find(e => e.id === id)
  const program = ({ type, command, args, cwd }: ImportEntry["snapshot"]): string => JSON.stringify([type, command, args, cwd])
  const same = prior !== undefined && program(prior.snapshot) === program(entry.snapshot)
  if (!same || prior.programEnv === "declared") entry.programEnv = "declared"
  const replaced =
    current.imports.length !== others.length ||
    current.imports.some(e => e.id === id)
  const next: ImportedMcpsFile = {
    version: 1,
    imports: [...others, entry],
  }

  await writeFile(path, next, next.imports.length < current.imports.length ? raw : undefined)

  return { importsPath: path, replaced, id }
}

export async function unregisterLocalBrowser(
  importsPath: string = IMPORTED_MCPS_PATH()
): Promise<{ removed: number }> {
  const { config: current, raw } = await loadFile(importsPath)
  const others = current.imports.filter(
    e => !e.id.startsWith(`${IMPORT_ID_PREFIX}:`)
  )
  const removed = current.imports.length - others.length
  if (removed === 0) return { removed: 0 }
  const next: ImportedMcpsFile = { version: 1, imports: others }
  await writeFile(importsPath, next, raw)
  return { removed }
}

async function writeFile(path: string, config: ImportedMcpsFile, backup?: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  const suffix = randomUUID()
  const tmp = `${path}.tmp.${suffix}`
  const options = { encoding: "utf8", mode: 0o600, flag: "wx" } as const
  try {
    await fs.writeFile(tmp, JSON.stringify(config, null, 2) + "\n", options)
    if (backup !== undefined) {
      const timestamp = new Date().toISOString().replace(/:/g, "-")
      await fs.writeFile(`${path}.bak-${timestamp}-${suffix}`, backup, options)
    }
    await fs.rename(tmp, path)
  } finally {
    await fs.rm(tmp, { force: true })
  }
}

async function loadFile(path: string): Promise<{ config: ImportedMcpsFile; raw?: string }> {
  try {
    const raw = await fs.readFile(path, "utf8")
    const parsed = JSON.parse(raw) as Partial<ImportedMcpsFile>
    const imports = Array.isArray(parsed.imports) ? parsed.imports : []
    return { config: { version: 1, imports: imports as ImportEntry[] }, raw }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { config: { version: 1, imports: [] } }
    }
    throw err
  }
}
