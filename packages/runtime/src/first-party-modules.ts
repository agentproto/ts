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
 *
 * A registered name skips the probe cache's sync preflight (a bundled package
 * has nothing to resolve). A package that may be genuinely absent, such as
 * an optional dependency whose install failed, registers through
 * {@link guardedLoader}, which runs that preflight itself, so a missing
 * package still never reaches Node's async ESM loader.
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

/**
 * Synchronous "can this specifier resolve from here?", with the same resolver
 * base and `import` conditions a dynamic `import()` from this module uses.
 * Only `ERR_MODULE_NOT_FOUND` means missing; no `import.meta.resolve` (module
 * runners that rewrite `import.meta`) or any other error means "let the
 * import decide". Mirrors `missingSyncDefault` in provider-probes.ts, which
 * imports this module, so it cannot be imported back here.
 */
export function resolvesSync(specifier: string): boolean {
  const meta = import.meta as ImportMeta & { resolve?: (s: string) => string }
  if (typeof meta.resolve !== "function") return true
  try {
    meta.resolve(specifier)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND"
  }
}

/**
 * A static loader for a package that may not be installed (an optional
 * dependency): it rejects without importing when `specifier` does not
 * resolve, so a missing package never enters the async ESM loader. Not for a
 * package bundled into the host, which never resolves by name: the host
 * registers that one with a plain loader, replacing this one.
 */
export function guardedLoader(
  specifier: string,
  load: FirstPartyModuleLoader,
  resolves: (specifier: string) => boolean = resolvesSync,
): FirstPartyModuleLoader {
  return () => {
    if (!resolves(specifier)) {
      const err = new Error(`Cannot find package '${specifier}'`) as NodeJS.ErrnoException
      err.code = "ERR_MODULE_NOT_FOUND"
      return Promise.reject(err)
    }
    return load()
  }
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

// Providers this package depends on. Both are `optionalDependencies`, so
// they may be absent: guarded. A host that bundles or hard-depends on them
// (the CLI) registers them again with plain loaders.
registerFirstPartyModules({
  "@agentproto/sandbox-computer": guardedLoader(
    "@agentproto/sandbox-computer",
    () => import("@agentproto/sandbox-computer") as unknown as Promise<ProviderModule>,
  ),
  "@agentproto/sandbox-e2b": guardedLoader(
    "@agentproto/sandbox-e2b",
    () => import("@agentproto/sandbox-e2b") as unknown as Promise<ProviderModule>,
  ),
})
