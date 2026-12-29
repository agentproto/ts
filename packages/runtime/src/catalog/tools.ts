/**
 * Tools half of the capability catalogue: created tools (workspace
 * `.agentproto/tools/<id>/TOOL.md` + `.authoring.json` marker) and tools
 * bundled by installed apps, each read on its own (one malformed manifest or
 * missing driver becomes an `error` on that entry, not a failed block). The
 * paired DRIVER.md is reduced to a simple detail: kind, executable support,
 * implemented tool ids and secret NAMES only — never bin, argv, baseUrl,
 * headers or any metadata value. Native daemon tools are not listed here
 * (their count lives in the daemon MCP status).
 *
 * Read-only: only lstat/readdir/readFile are used, nothing is written.
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseToolManifest, type ToolManifest } from "@agentproto/tool"
import { parseDriverManifest, type DriverManifest } from "@agentproto/driver/manifest"
import { normalizeToolId } from "@agentproto/driver"
import type { CapabilityItem, CatalogDeps, ToolsCatalogBlock } from "./types.js"
import { redactPaths } from "./redact.js"

const AUTHORING_MARKER = ".authoring.json"

export interface ToolsCatalogResult {
  items: CapabilityItem[]
  block: ToolsCatalogBlock
}

type Provenance = "created" | "app" | "workspace"

interface ToolCandidate {
  baseDir: string
  toolDir: string
  toolPath: string
  id: string
  /** Workspace candidates may turn out to be created (valid marker) later. */
  kind: "app" | "workspace"
  appId?: string
}

interface DriverEntry {
  id: string
  folderId: string
  path: string
  manifest: DriverManifest
  /** Normalized, deduplicated tool ids this driver implements. */
  implements: string[]
}

interface DriverScan {
  byTool: Map<string, DriverEntry[]>
  invalidByFolder: Map<string, string>
}

interface MarkerInfo {
  exists: boolean
  valid: boolean
  createdAt?: string
  creatorAgent?: string
  error?: string
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function realKey(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function listToolDirs(baseDir: string): string[] {
  try {
    return readdirSync(join(baseDir, ".agentproto", "tools"), { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
  } catch {
    return []
  }
}

function scanCandidates(baseDir: string, kind: "app" | "workspace", appId?: string): ToolCandidate[] {
  const toolsDir = join(baseDir, ".agentproto", "tools")
  return listToolDirs(baseDir).map(id => {
    const toolDir = join(toolsDir, id)
    return {
      baseDir,
      toolDir,
      toolPath: join(toolDir, "TOOL.md"),
      id,
      kind,
      ...(appId !== undefined ? { appId } : {}),
    }
  })
}

function readMarker(markerPath: string): MarkerInfo {
  if (!existsSync(markerPath)) return { exists: false, valid: false }
  try {
    const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>
    if (parsed.by !== "create_tool") {
      return { exists: true, valid: false, error: "authoring marker is not a create_tool marker" }
    }
    return {
      exists: true,
      valid: true,
      ...(typeof parsed.createdAt === "string" ? { createdAt: parsed.createdAt } : {}),
      ...(typeof parsed.creatorAgent === "string" ? { creatorAgent: parsed.creatorAgent } : {}),
    }
  } catch (err) {
    return { exists: true, valid: false, error: errorMessage(err) }
  }
}

function hasAuxFiles(toolDir: string): boolean {
  try {
    return readdirSync(toolDir).some(name => name !== "TOOL.md" && name !== AUTHORING_MARKER)
  } catch {
    return false
  }
}

function scanDrivers(baseDir: string): DriverScan {
  const driversDir = join(baseDir, ".agentproto", "drivers")
  const byTool: DriverScan["byTool"] = new Map()
  const invalidByFolder = new Map<string, string>()
  let folders: string[] = []
  try {
    folders = readdirSync(driversDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
  } catch {
    return { byTool, invalidByFolder }
  }
  for (const folderId of folders) {
    const driverPath = join(driversDir, folderId, "DRIVER.md")
    if (!existsSync(driverPath)) continue
    try {
      const manifest = parseDriverManifest(readFileSync(driverPath, "utf8"))
      const implementsIds = [...new Set(manifest.frontmatter.implements.map(impl => normalizeToolId(impl.tool)))]
      const entry: DriverEntry = { id: manifest.frontmatter.id, folderId, path: driverPath, manifest, implements: implementsIds }
      for (const toolId of implementsIds) {
        const list = byTool.get(toolId) ?? []
        list.push(entry)
        byTool.set(toolId, list)
      }
    } catch (err) {
      invalidByFolder.set(folderId, errorMessage(err))
    }
  }
  for (const list of byTool.values()) {
    list.sort((a, b) => a.id.localeCompare(b.id) || a.folderId.localeCompare(b.folderId))
  }
  return { byTool, invalidByFolder }
}

function secretNames(manifest: DriverManifest): string[] {
  const auth = manifest.frontmatter.auth as { state?: { env?: unknown } } | undefined
  const env = auth?.state?.env
  return Array.isArray(env) ? env.filter((name): name is string => typeof name === "string") : []
}

function driverSupport(manifest: DriverManifest): { supported: boolean; reason?: string } {
  const kind = manifest.frontmatter.kind
  if (kind === "cli") {
    const cli = (manifest.frontmatter.metadata as { cli?: unknown } | undefined)?.cli
    const bin = cli && typeof cli === "object" ? (cli as { bin?: unknown }).bin : undefined
    if (typeof bin !== "string" || bin.trim() === "") {
      return { supported: false, reason: "driver kind 'cli' has no metadata.cli.bin" }
    }
    return { supported: true }
  }
  if (kind === "http") {
    const http = (manifest.frontmatter.metadata as { http?: unknown } | undefined)?.http
    const meta = http && typeof http === "object" ? (http as { baseUrl?: unknown; base_url?: unknown }) : undefined
    const base = meta?.baseUrl ?? meta?.base_url
    if (typeof base !== "string" || base.trim() === "") {
      return { supported: false, reason: "driver kind 'http' has no metadata.http.baseUrl" }
    }
    return { supported: true }
  }
  return {
    supported: false,
    reason: `driver kind '${kind}' is not executable by this host (only cli and http drivers execute)`,
  }
}

function approvalOf(frontmatter: ToolManifest["frontmatter"]): string {
  if (frontmatter.approval !== undefined) return frontmatter.approval
  return (frontmatter.mutates?.length ?? 0) > 0 ? "on-mutate" : "auto"
}

function toolKey(provenance: Provenance, id: string, appId?: string): string {
  if (provenance === "app") return `tool:app:${encodeURIComponent(appId ?? "")}:${encodeURIComponent(id)}`
  if (provenance === "created") return `tool:created:${encodeURIComponent(id)}`
  return `tool:workspace:${encodeURIComponent(id)}`
}

/** Opaque identifier for a paired driver. Drivers are a detail of tool items
 *  (no separate catalogue items), so this key resolves to no `items[].key`. */
function driverKey(provenance: Provenance, driverId: string, appId?: string): string {
  const owner = provenance === "app" ? (appId ?? "") : provenance === "created" ? "created" : "workspace"
  return `driver:${encodeURIComponent(owner)}:${encodeURIComponent(driverId)}`
}

export function buildToolsCatalog(deps: Pick<CatalogDeps, "appRegistry" | "workspace" | "full">): ToolsCatalogResult {
  const full = deps.full === true
  let blockError: string | undefined
  const errors: Array<{ tool?: string; error: string; path?: string }> = []
  const knownPaths = [deps.workspace]

  const candidatesByReal = new Map<string, ToolCandidate>()
  const add = (candidate: ToolCandidate): void => {
    const key = realKey(candidate.toolPath)
    const prev = candidatesByReal.get(key)
    if (!prev || (prev.kind !== "app" && candidate.kind === "app")) candidatesByReal.set(key, candidate)
  }

  if (deps.appRegistry) {
    try {
      const apps = [...deps.appRegistry.listApps()].sort((a, b) => a.appId.localeCompare(b.appId))
      for (const app of apps) {
        knownPaths.push(app.dir)
        for (const candidate of scanCandidates(app.dir, "app", app.appId)) add(candidate)
      }
    } catch (err) {
      blockError = `app registry failed: ${errorMessage(err)}`
    }
  }
  if (deps.workspace) {
    for (const candidate of scanCandidates(deps.workspace, "workspace")) add(candidate)
  }

  const driverScans = new Map<string, DriverScan>()
  const driversFor = (baseDir: string): DriverScan => {
    let scan = driverScans.get(baseDir)
    if (!scan) {
      scan = scanDrivers(baseDir)
      driverScans.set(baseDir, scan)
    }
    return scan
  }

  const items: CapabilityItem[] = []
  for (const candidate of candidatesByReal.values()) {
    const marker: MarkerInfo =
      candidate.kind === "workspace"
        ? readMarker(join(candidate.toolDir, AUTHORING_MARKER))
        : { exists: false, valid: false }
    const provenance: Provenance =
      candidate.kind === "app" ? "app" : marker.exists && marker.valid ? "created" : "workspace"
    const key = toolKey(provenance, candidate.id, candidate.appId)
    const sourcePath = full ? { path: candidate.toolPath } : {}
    const source = {
      scope: candidate.kind === "app" ? ("app" as const) : ("workspace" as const),
      ...(candidate.appId !== undefined ? { ownerId: candidate.appId } : {}),
      ...sourcePath,
      origin: "manifest" as const,
    }

    let toolManifest: ToolManifest | undefined
    let toolError: string | undefined
    try {
      toolManifest = parseToolManifest(readFileSync(candidate.toolPath, "utf8"))
    } catch (err) {
      toolError = redactPaths(errorMessage(err), full, [...knownPaths, candidate.baseDir, candidate.toolPath])
    }
    if (toolManifest !== undefined && toolManifest.frontmatter.id !== candidate.id) {
      toolError = `tool declares id '${toolManifest.frontmatter.id}' but its folder is '${candidate.id}'`
      toolManifest = undefined
    }

    const itemErrors: string[] = []
    let statusState: "active" | "error" = "active"
    let statusReason: string | undefined
    let driverDetail: Record<string, unknown> | undefined
    let driverKind: string | undefined
    let driverKeyValue: string | undefined
    let driverPathFull: string | undefined
    let warning: string | undefined

    if (toolError !== undefined) {
      statusState = "error"
      statusReason = toolError
      itemErrors.push(toolError)
    } else if (toolManifest !== undefined) {
      const id = toolManifest.frontmatter.id
      const normalizedId = normalizeToolId(id)
      const drivers = driversFor(candidate.baseDir)
      const candidates = drivers.byTool.get(normalizedId) ?? []
      const driver = candidates[0]
      if (!driver) {
        const invalid =
          drivers.invalidByFolder.get(candidate.id) ??
          drivers.invalidByFolder.get(id) ??
          drivers.invalidByFolder.get(normalizedId)
        const reason =
          invalid !== undefined
            ? redactPaths(`driver '${candidate.id}' could not be parsed: ${invalid}`, full, [
                ...knownPaths,
                candidate.baseDir,
                candidate.toolPath,
                join(candidate.baseDir, ".agentproto", "drivers", candidate.id, "DRIVER.md"),
              ])
            : `no driver implements tool '${id}'`
        statusState = "error"
        statusReason = reason
        itemErrors.push(reason)
      } else {
        const fm = driver.manifest.frontmatter
        const kind = fm.kind
        const support = driverSupport(driver.manifest)
        const secrets = secretNames(driver.manifest)
        driverKind = kind
        driverKeyValue = driverKey(provenance, driver.id, candidate.appId)
        driverPathFull = driver.path
        driverDetail = {
          id: driver.id,
          kind,
          supported: support.supported,
          implements: driver.implements,
          secretNames: secrets,
        }
        if (!support.supported) {
          warning = support.reason
          statusState = "error"
          statusReason = warning
          if (warning !== undefined) itemErrors.push(warning)
        }
      }
    }

    const fm = toolManifest?.frontmatter
    const item: CapabilityItem = {
      key,
      kind: "tool",
      ref: {
        kind: "tool",
        source: provenance,
        id: candidate.id,
        ...(candidate.appId !== undefined ? { appId: candidate.appId } : {}),
      },
      name: fm?.name ?? candidate.id,
      ...(fm?.description !== undefined ? { description: fm.description } : {}),
      ...(fm?.version !== undefined ? { version: fm.version } : {}),
      source,
      status: {
        state: statusState,
        ...(statusReason !== undefined ? { reason: statusReason } : {}),
      },
      relations: [],
      details: {
        id: candidate.id,
        provenance,
        ...(fm !== undefined ? { approval: approvalOf(fm) } : {}),
        ...(fm?.version !== undefined ? { version: fm.version } : {}),
        ...(provenance === "created" && marker.createdAt !== undefined ? { createdAt: marker.createdAt } : {}),
        ...(provenance === "created" && marker.creatorAgent !== undefined ? { creatorAgent: marker.creatorAgent } : {}),
        ...(toolManifest !== undefined ? { hasAuxFiles: hasAuxFiles(candidate.toolDir) } : {}),
        ...(marker.exists && !marker.valid && marker.error !== undefined
          ? { markerWarning: redactPaths(marker.error, full, [...knownPaths, candidate.toolDir]) }
          : {}),
        ...(driverDetail !== undefined ? { driver: driverDetail } : {}),
        ...(driverKind !== undefined ? { driverKind } : {}),
        ...(driverKeyValue !== undefined ? { driverKey: driverKeyValue } : {}),
        ...(warning !== undefined ? { warning } : {}),
        ...(full ? { path: candidate.toolPath, ...(driverPathFull !== undefined ? { driverPath: driverPathFull } : {}) } : {}),
      },
    }
    if (toolManifest === undefined && fm === undefined) {
      // Manifest could not be parsed: still isolate the entry as an error.
      item.details.invalid = true
      item.details.error = statusReason
    }
    for (const error of itemErrors) {
      errors.push({ tool: candidate.id, error, ...(full ? { path: candidate.toolPath } : {}) })
    }
    items.push(item)
  }

  items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  return {
    items,
    block: {
      ...(blockError !== undefined
        ? { error: redactPaths(blockError, full, knownPaths) }
        : {}),
      ...(errors.length > 0 ? { errors } : {}),
    },
  }
}
