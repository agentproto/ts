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
 * layers. Empty when there is nothing pending. A dependency cycle is condensed
 * into one strongly connected component, so cycle members publish together
 * while their dependents stay in a later layer and their dependencies in an
 * earlier one.
 */
export function planPublishLayers(packages, { root, pending } = {}) {
  const graph = dependencyGraph(packages, { root })
  const requested = pending ?? graph.keys()
  const remaining = new Set([...requested].filter((name) => graph.has(name)))
  if (remaining.size === 0) return []

  const deps = new Map(
    [...remaining].map((name) => [
      name,
      new Set([...(graph.get(name) ?? [])].filter((dep) => dep !== name && remaining.has(dep))),
    ]),
  )

  // Tarjan's strongly connected components over the pending dependency graph.
  let nextIndex = 0
  const indices = new Map()
  const lowLinks = new Map()
  const stack = []
  const onStack = new Set()
  const components = []
  const componentOf = new Map()
  const visit = (name) => {
    indices.set(name, nextIndex)
    lowLinks.set(name, nextIndex)
    nextIndex++
    stack.push(name)
    onStack.add(name)
    for (const dep of deps.get(name)) {
      if (!indices.has(dep)) {
        visit(dep)
        lowLinks.set(name, Math.min(lowLinks.get(name), lowLinks.get(dep)))
      } else if (onStack.has(dep)) {
        lowLinks.set(name, Math.min(lowLinks.get(name), indices.get(dep)))
      }
    }
    if (lowLinks.get(name) === indices.get(name)) {
      const component = []
      let member
      do {
        member = stack.pop()
        onStack.delete(member)
        component.push(member)
        componentOf.set(member, components.length)
      } while (member !== name)
      component.sort()
      components.push(component)
    }
  }
  for (const name of [...remaining].sort()) if (!indices.has(name)) visit(name)

  // Layering the condensed DAG: a component waits only for its own dependencies.
  const componentDeps = components.map(() => new Set())
  for (const [name, nameDeps] of deps) {
    const from = componentOf.get(name)
    for (const dep of nameDeps) {
      const to = componentOf.get(dep)
      if (from !== to) componentDeps[from].add(to)
    }
  }
  const unplaced = new Set(components.keys())
  const layers = []
  while (unplaced.size > 0) {
    const ready = [...unplaced].filter((id) => [...componentDeps[id]].every((dep) => !unplaced.has(dep)))
    if (ready.length === 0) throw new Error('dependency graph changed while planning publish layers')
    layers.push(ready.flatMap((id) => components[id]).sort())
    for (const id of ready) unplaced.delete(id)
  }
  return layers
}
