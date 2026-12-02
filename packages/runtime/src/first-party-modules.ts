/**
 * Static loaders for first-party provider packages.
 *
 * The provider registries (sandbox, remote, sentinel, tunnel through the
 * shared probe in `provider-probes.ts`; voice and billing through their
 * family's `importPackage`) load a provider by its package NAME:
 * `import(packageName)`. That only works while the package sits in a
 * `node_modules` the importing module can resolve from. Once a first-party
 * provider is bundled into `@agentproto/cli` instead of installed next to it,
 * there is no package to resolve and the provider reads as "not installed".
 *
 * A bundler can only inline an import whose specifier is a literal. So every
 * first-party provider gets a literal `() => import("@agentproto/<pkg>")`
 * here, registered by the package that declares the dependency: the runtime
 * registers the providers it depends on (below), the CLI registers the ones
 * it depends on (`packages/cli/src/first-party-modules.ts`). The registries
 * look a name up here first and fall back to the dynamic import, which stays
 * the path for third-party packages.
 *
 * Behavior while the providers are still installed packages: identical. A
 * literal import of an installed (external) package resolves exactly like
 * the dynamic one.
 */

import type { ProviderModule } from "./provider-probes.js"

/** Loads one provider package's module namespace. */
export type FirstPartyModuleLoader = () => Promise<ProviderModule>

/**
 * The registry lives on `globalThis` under a `Symbol.for` key, not in a
 * module-level variable: `@agentproto/runtime` is built as one standalone
 * file per subpath export, so a bundle that imports several subpaths (the CLI
 * does) carries several copies of this module. A module-level map would
 * split into one registry per copy, and the CLI's registrations would miss
 * the copy a registry probes from. Every copy, and any other bundle in the
 * same process, shares this one map.
 */
const REGISTRY_KEY = Symbol.for("agentproto.runtime.firstPartyModules")

function registry(): Map<string, FirstPartyModuleLoader> {
  const slot = globalThis as unknown as Record<symbol, Map<string, FirstPartyModuleLoader> | undefined>
  let map = slot[REGISTRY_KEY]
  if (!map) {
    map = new Map()
    slot[REGISTRY_KEY] = map
  }
  return map
}

/**
 * Register literal loaders, keyed by package name. A later registration for
 * the same name replaces the earlier one (a host overriding a provider).
 */
export function registerFirstPartyModules(
  map: Readonly<Record<string, FirstPartyModuleLoader>>,
): void {
  const loaders = registry()
  for (const [name, load] of Object.entries(map)) loaders.set(name, load)
}

/** Whether `specifier` has a registered static loader. */
export function hasFirstPartyModule(specifier: string): boolean {
  return registry().has(specifier)
}

/** Registered package names, sorted (diagnostics and tests). */
export function firstPartyModuleNames(): string[] {
  return [...registry().keys()].sort()
}

/**
 * Load a provider package: its registered static loader when there is one,
 * otherwise a dynamic `import()` of the name (third-party packages).
 */
export function importProviderModule(specifier: string): Promise<ProviderModule> {
  const load = registry().get(specifier)
  if (load) return load()
  return import(/* @vite-ignore */ specifier) as Promise<ProviderModule>
}

// Providers this package itself depends on (package.json `dependencies`).
registerFirstPartyModules({
  "@agentproto/sandbox-computer": () =>
    import("@agentproto/sandbox-computer") as unknown as Promise<ProviderModule>,
  "@agentproto/sandbox-e2b": () =>
    import("@agentproto/sandbox-e2b") as unknown as Promise<ProviderModule>,
})
