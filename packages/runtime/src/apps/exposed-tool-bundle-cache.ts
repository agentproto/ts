import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { loadAppBundledTools } from "@agentproto/app"
import type { AppRegistry, InstalledApp } from "./registry.js"

interface ToolInputs {
  readonly id: string
  readonly inputs?: Record<string, unknown> | undefined
}

interface Entry {
  dir: string
  bundle?: { stamp: string; tools: Promise<ToolInputs[]> }
}

const caches = new WeakMap<AppRegistry, Map<string, Entry>>()

async function bundleStamp(dir: string): Promise<string> {
  const groups = await Promise.all((["tools", "drivers"] as const).map(async group => {
    const base = join(dir, ".agentproto", group)
    const entries = await readdir(base, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return []
      throw err
    })
    const ids = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    const filename = group === "tools" ? "TOOL.md" : "DRIVER.md"
    return Promise.all(ids.map(async id => {
      const file = await stat(join(base, id, filename), { bigint: true })
      // ctime catches edits that preserve mtime, within the filesystem clock resolution.
      return [id, file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join("\u0000")
    }))
  }))
  return JSON.stringify(groups)
}

async function loadInputs(dir: string): Promise<ToolInputs[]> {
  const { tools } = await loadAppBundledTools(dir)
  return tools.map(({ id, inputs }) => ({ id, inputs }))
}

async function currentInputs(entry: Entry): Promise<ToolInputs[]> {
  const stamp = await bundleStamp(entry.dir).catch(() => undefined)
  if (stamp === undefined) {
    delete entry.bundle
    return loadInputs(entry.dir)
  }
  if (entry.bundle?.stamp === stamp) return entry.bundle.tools

  const bundle = {
    stamp,
    tools: loadInputs(entry.dir).catch(err => {
      if (entry.bundle === bundle) delete entry.bundle
      throw err
    }),
  }
  entry.bundle = bundle
  return bundle.tools
}

/** Use one snapshot per installed app. Failed scans and loads are retried on the next call. */
export function exposedToolBundleLoader(registry: AppRegistry, enabled: boolean) {
  let entries = caches.get(registry)
  if (!entries) {
    entries = new Map()
    caches.set(registry, entries)
  }
  const active = new Map((enabled ? registry.listApps() : [])
    .filter(app => app.exposes?.tools?.length)
    .map(app => [app.appId, app.dir]))
  for (const [id, entry] of entries) {
    if (active.get(id) !== entry.dir) entries.delete(id)
  }
  for (const [id, dir] of active) {
    if (!entries.has(id)) entries.set(id, { dir })
  }
  const currentEntries = new Map(entries)
  return (app: InstalledApp): Promise<ToolInputs[]> => {
    const entry = currentEntries.get(app.appId) ?? { dir: app.dir }
    return currentInputs(entry)
  }
}
