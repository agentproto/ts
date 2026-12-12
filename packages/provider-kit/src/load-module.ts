/**
 * Typed dynamic import. `spec` is imported at runtime, the namespace is
 * checked by `guard`, and only then is it handed back as `T`. The import is
 * kept opaque to bundlers, so a builtin whose `node:` prefix a bundler would
 * strip (e.g. `node:sqlite`) still resolves.
 */
export async function loadModule<T>(spec: string, guard: (mod: unknown) => mod is T): Promise<T> {
  const mod: unknown = await import(/* @vite-ignore */ spec)
  if (!guard(mod)) throw new Error(`module "${spec}" does not have the expected shape`)
  return mod
}
