import { realpath, stat } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { bundledModulePaths } from "./module-slots.js"

/**
 * The first slot `schema` or binding `descriptor` the bundle does not carry, as a message; undefined when all are there.
 * "Carry" means a regular file whose real path stays inside the bundle (a symlink out of it does not count), and, when
 * `packagedFiles` is given (pack), a file that goes into the archive.
 */
export async function moduleBundleProblem(
  dir: string,
  decl: { readonly moduleSlots?: unknown; readonly moduleOf?: unknown },
  packagedFiles?: ReadonlySet<string>,
): Promise<string | undefined> {
  const entries = bundledModulePaths(decl)
  if (entries.length === 0) return undefined
  const root = await realpath(dir)
  for (const { field, path } of entries) {
    const missing = `'${field}' names '${path}', which the bundle does not carry.`
    let actual: string
    try {
      actual = await realpath(resolve(root, path))
      if (!(await stat(actual)).isFile()) return missing
    } catch {
      return missing
    }
    const inside = relative(root, actual)
    if (!inside || isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) {
      return `'${field}' names '${path}', which resolves outside the app bundle.`
    }
    if (packagedFiles !== undefined && !packagedFiles.has(path)) return `'${field}' names '${path}', which is excluded from the package.`
  }
  return undefined
}
