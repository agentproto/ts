/**
 * Local model installer (Node only; import from "@agentproto/model-host/installer").
 *
 * Reads a model manifest, downloads the variant chosen for the device through a
 * Downloader, verifies its sha256, keeps the previous version on disk for
 * rollback, and registers the local server in llm-endpoints.json. Downloads sit
 * behind an interface so tests never touch the network.
 *
 * Layout under `root`:  <alias>/<version>/<file>   and   <alias>/state.json
 */
import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import {
  chooseVariant,
  decideUpdate,
  type DeviceProfile,
  type ManifestFormat,
  type ModelManifest,
  type UpdateDecision,
} from "./manifest"

/** Fetches `address` into the file at `destPath`. */
export interface Downloader {
  download(address: string, destPath: string): Promise<void>
}

/** Downloader over global fetch (http/https). */
export const fetchDownloader: Downloader = {
  async download(address, destPath) {
    const res = await fetch(address)
    if (!res.ok || !res.body) throw new Error(`download failed: ${res.status} ${address}`)
    await mkdir(dirname(destPath), { recursive: true })
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(destPath))
  },
}

export class FingerprintMismatchError extends Error {
  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`sha256 mismatch: expected ${expected}, got ${actual}`)
    this.name = "FingerprintMismatchError"
  }
}

export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256")
  await pipeline(createReadStream(path), h)
  return h.digest("hex")
}

export interface InstalledEntry {
  version: string
  format: ManifestFormat
  sha256: string
  /** Absolute path of the weights file. */
  path: string
}

export interface InstallState {
  alias: string
  current: InstalledEntry
  /** Kept on disk for rollback. */
  previous?: InstalledEntry
}

const stateFile = (root: string, alias: string) => join(root, alias, "state.json")

export async function readInstallState(root: string, alias: string): Promise<InstallState | undefined> {
  try {
    return JSON.parse(await readFile(stateFile(root, alias), "utf8")) as InstallState
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw e
  }
}

async function writeState(root: string, state: InstallState): Promise<void> {
  const file = stateFile(root, state.alias)
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  await writeFile(tmp, JSON.stringify(state, null, 2))
  await rename(tmp, file)
}

function fileNameOf(address: string, fallback: string): string {
  try {
    const last = new URL(address).pathname.split("/").filter(Boolean).pop()
    if (last && /^[\w.-]+$/.test(last) && last !== "." && last !== "..") return last
  } catch {
    /* not a URL */
  }
  return fallback
}

export interface InstallOptions {
  root: string
  manifest: ModelManifest
  device: DeviceProfile
  downloader: Downloader
}

export type InstallResult =
  | { decision: Exclude<UpdateDecision, { action: "none" } | { action: "refuse" }>; state: InstallState }
  | { decision: Extract<UpdateDecision, { action: "none" | "refuse" }>; state?: InstallState }

/**
 * Installs or updates the alias. The new file is downloaded to a temporary
 * name, verified, then moved into place; on a fingerprint mismatch nothing
 * changes on disk. The replaced version becomes `previous`; the one before it
 * is deleted.
 */
export async function installModel(opts: InstallOptions): Promise<InstallResult> {
  const { root, manifest, device, downloader } = opts
  const existing = await readInstallState(root, manifest.alias)
  const decision = decideUpdate(
    manifest,
    device,
    existing && { version: existing.current.version, sha256: existing.current.sha256 },
  )
  if (decision.action === "none" || decision.action === "refuse") return { decision, state: existing }

  const choice = chooseVariant(manifest.current, device)!
  const dir = join(root, manifest.alias, manifest.current.version)
  const final = join(dir, fileNameOf(choice.variant.address, `${choice.format}.bin`))
  const tmp = `${final}.part`
  await mkdir(dir, { recursive: true })
  try {
    await downloader.download(choice.variant.address, tmp)
    const actual = await sha256File(tmp)
    if (actual !== choice.variant.sha256) throw new FingerprintMismatchError(choice.variant.sha256, actual)
  } catch (e) {
    await rm(tmp, { force: true })
    throw e
  }
  await rename(tmp, final)

  const entry: InstalledEntry = {
    version: manifest.current.version,
    format: choice.format,
    sha256: choice.variant.sha256,
    path: final,
  }
  // Same version republished: the old file is replaced, not kept as "previous".
  const keepPrevious = existing && existing.current.version !== entry.version ? existing.current : existing?.previous
  const state: InstallState = { alias: manifest.alias, current: entry, ...(keepPrevious ? { previous: keepPrevious } : {}) }
  await writeState(root, state)

  // Drop versions that are neither current nor previous.
  if (existing?.previous && existing.previous.version !== keepPrevious?.version && existing.previous.version !== entry.version) {
    await rm(join(root, manifest.alias, existing.previous.version), { recursive: true, force: true })
  }
  return { decision, state }
}

/** Swaps current and previous (the old file is still on disk). Throws when there is nothing to roll back to. */
export async function rollbackModel(root: string, alias: string): Promise<InstallState> {
  const state = await readInstallState(root, alias)
  if (!state?.previous) throw new Error(`no previous version of ${alias} to roll back to`)
  const next: InstallState = { alias, current: state.previous, previous: state.current }
  await writeState(root, next)
  return next
}

// ── llm-endpoints.json ─────────────────────────────────────────────────────

export interface LocalEndpointEntry {
  id: string
  baseUrl: string
  connector?: "llama-server" | "openai-compatible"
}

/**
 * Adds or replaces one endpoint in an llm-endpoints.json file, keeping every
 * other entry and field as is. Writes atomically.
 */
export async function registerLocalEndpoint(file: string, entry: LocalEndpointEntry): Promise<void> {
  let doc: { endpoints?: unknown[]; [k: string]: unknown } = {}
  try {
    doc = JSON.parse(await readFile(file, "utf8"))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
  }
  const list = Array.isArray(doc.endpoints) ? doc.endpoints : []
  const next = { kind: "openai", ...entry }
  const idx = list.findIndex((x) => (x as { id?: string } | null)?.id === entry.id)
  if (idx >= 0) list[idx] = { ...(list[idx] as object), ...next }
  else list.push(next)
  doc.endpoints = list
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  await writeFile(tmp, JSON.stringify(doc, null, 2))
  await rename(tmp, file)
}
