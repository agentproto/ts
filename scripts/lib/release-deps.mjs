/**
 * Runtime dependency graph of the workspace packages a release publishes.
 *
 * Most edges come from each package's `dependencies`, `optionalDependencies`
 * and `peerDependencies`. One edge does not: a scaffolder ships template
 * manifests that become the user's `package.json`, so the package's own
 * manifest never names what a generated app installs. `create-agentproto-app`
 * is the real example: its `templates/react-ts/ui/package.json` depends on
 * `@agentproto/sdk`, and publishing the scaffolder after the SDK was refused
 * left new users with an app that could not install. Reading every
 * `package.json` manifest under a package's `templates/` tree recovers those generated
 * dependencies (the dependency name is what matters; version tokens such as
 * `^__SDK_VERSION__` are stamped at build time).
 *
 * The same graph answers both release questions: which pending packages must
 * be held back when a new package name is excluded (check-npm-oidc.mjs), and
 * which publish layers must wait for a dependency before running
 * (publish-with-retry.mjs).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** Package.json fields whose values npm installs next to a published package. */
export const INSTALLED_DEP_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies']

/** Names listed in a manifest's installed dependency fields. */
export function runtimeDependencyNames(pkg) {
  const out = new Set()
  for (const field of INSTALLED_DEP_FIELDS) {
    for (const name of Object.keys(pkg?.[field] ?? {})) out.add(name)
  }
  return out
}

/** Dependency names in every manifest under a package's `templates/` tree. */
export function templateDependencyNames(root, dir) {
  const out = new Set()
  if (!root || !dir) return out
  const start = join(root, dir, 'templates')
  if (!existsSync(start)) return out
  const walk = (abs) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue
      const full = join(abs, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name === 'package.json') {
        let manifest
        try {
          manifest = JSON.parse(readFileSync(full, 'utf8'))
        } catch {
          continue
        }
        for (const name of runtimeDependencyNames(manifest)) out.add(name)
      }
    }
  }
  walk(start)
  return out
}

/**
 * Names `entry` needs to be installable, from its package.json and its
 * generated template manifests. `known` optionally restricts the result to
 * workspace package names. An entry may also precompute `dependencies`
 * (a Set or array), which is how hermetic unit tests supply a graph.
 */
export function packageDependencyNames(entry, { root, known } = {}) {
  const name = entry?.name ?? entry?.pkg?.name
  const out = new Set()
  if (entry?.dependencies) {
    for (const dep of entry.dependencies) out.add(dep)
  } else {
    for (const dep of runtimeDependencyNames(entry?.pkg)) out.add(dep)
    if (entry?.dir) for (const dep of templateDependencyNames(root, entry.dir)) out.add(dep)
  }
  if (name) out.delete(name)
  return known ? new Set([...out].filter((n) => known.has(n))) : out
}

/** Map<name, Set<dependencyName>> over `packages` ([{ name, dir, pkg }]). */
export function dependencyGraph(packages, { root, known } = {}) {
  const names = known ?? new Set(packages.map((entry) => entry?.name ?? entry?.pkg?.name).filter(Boolean))
  const graph = new Map()
  for (const entry of packages) {
    const name = entry?.name ?? entry?.pkg?.name
    if (!name) continue
    graph.set(name, packageDependencyNames(entry, { root, known: names }))
  }
  return graph
}

/**
 * Publish layers for `pending` (default: every package in `packages`): each
 * layer contains only packages whose pending dependencies are in earlier
 * layers. Empty when there is nothing pending. A dependency cycle is kept
 * together in one final layer after everything it can depend on outside the
 * cycle, since its members cannot be ordered against each other.
 */
export function planPublishLayers(packages, { root, pending } = {}) {
  const graph = dependencyGraph(packages, { root })
  const requested = pending ?? graph.keys()
  const remaining = new Set([...requested].filter((name) => graph.has(name)))
  const layers = []
  while (remaining.size > 0) {
    const layer = []
    for (const name of remaining) {
      const waits = [...(graph.get(name) ?? [])].some((dep) => dep !== name && remaining.has(dep))
      if (!waits) layer.push(name)
    }
    if (layer.length === 0) {
      layers.push([...remaining].sort())
      break
    }
    layer.sort()
    layers.push(layer)
    for (const name of layer) remaining.delete(name)
  }
  return layers
}
