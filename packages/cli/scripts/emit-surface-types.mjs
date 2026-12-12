/**
 * Emit self-contained declarations for the cli surface subpaths
 * (src/surface/*.ts, see src/surface/entries.ts).
 *
 * Each surface module re-exports a runtime subpath or `@agentproto/decision`,
 * both bundled into this package and absent from its published dependencies.
 * tsup's declaration bundler can't inline them (its resolver ignores package
 * `exports`), so this script does it from their already-built declarations:
 *
 *   1. copy each source package's declaration file, plus every relative file
 *      it imports, into `<outDir>/types/<package dir>/...`;
 *   2. write `<outDir>/<name>.d.ts` = the surface module with its specifier
 *      rewritten to the copied file;
 *   3. fail if a copied file imports a bare module the cli does not depend on,
 *      since a consumer could not resolve it.
 *
 * Usage: node scripts/emit-surface-types.mjs [outDir]   (default: dist)
 */
import { builtinModules } from "node:module"
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { existsSync, realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// Module specifiers of `import`/`export ... from "x"` and side-effect
// `import "x"` statements. Anchored at line start (multiline), so prose in a
// comment line (` * import x from "y"`) or a string literal elsewhere doesn't
// match. Inputs are tsup/tsc declaration output and the re-export-only
// src/surface modules, which keep each statement keyword at line start.
const SPECIFIER_RE =
  /^\s*(?:import|export)\b(?:[^'";]*?\bfrom)?\s*['"]([^'"]+)['"]/gm

/** Module specifiers a declaration or re-export module imports from. */
export function declarationSpecifiers(text) {
  return [...text.matchAll(SPECIFIER_RE)].map((m) => m[1])
}

/**
 * Packages a published declaration may import: the cli's `dependencies` and
 * `peerDependencies`. Not `optionalDependencies`, which may be absent.
 */
export function allowedTypeImports(cliManifest) {
  return new Set([
    ...Object.keys(cliManifest.dependencies ?? {}),
    ...Object.keys(cliManifest.peerDependencies ?? {}),
  ])
}

/** Bare package name of a specifier: `@a/b/c` -> `@a/b`, `zod/v4` -> `zod`. */
export function packageName(specifier) {
  const parts = specifier.split("/")
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]
}

/** Resolve `<pkg>[/<subpath>]`'s declaration file through its `exports`. */
async function resolveTypes(specifier) {
  const pkg = packageName(specifier)
  const pkgDir = realpathSync(path.join(CLI_DIR, "node_modules", pkg))
  const manifest = JSON.parse(await readFile(path.join(pkgDir, "package.json"), "utf8"))
  const key = "." + specifier.slice(pkg.length)
  const types = manifest.exports?.[key]?.types
  if (typeof types !== "string") {
    throw new Error(`emit-surface-types: ${specifier} has no "types" export`)
  }
  return { pkg, pkgDir, file: path.join(pkgDir, types) }
}

/** Relative `.js`/`.mjs` specifier -> the declaration file next to the importer. */
export function relativeDeclaration(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier)
  for (const candidate of [
    base.replace(/\.(m?js)$/, (_, ext) => (ext === "mjs" ? ".d.mts" : ".d.ts")),
    `${base}.d.ts`,
    path.join(base, "index.d.ts"),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`emit-surface-types: cannot resolve ${specifier} from ${fromFile}`)
}

/**
 * @param {{ outDir?: string }} [options]
 * @returns {Promise<{ files: string[] }>} every file written, relative to outDir
 */
export async function emitSurfaceTypes({ outDir = path.join(CLI_DIR, "dist") } = {}) {
  const SURFACE_ENTRIES = await readEntries()
  const cliManifest = JSON.parse(await readFile(path.join(CLI_DIR, "package.json"), "utf8"))
  const allowed = allowedTypeImports(cliManifest)
  const written = new Set()

  const copyClosure = async (file, pkgDir, pkg) => {
    const rel = path.relative(pkgDir, file)
    const target = path.join(outDir, "types", pkg, rel)
    const key = path.relative(outDir, target)
    if (written.has(key)) return target
    written.add(key)
    await mkdir(path.dirname(target), { recursive: true })
    await copyFile(file, target)
    const source = await readFile(file, "utf8")
    for (const spec of declarationSpecifiers(source)) {
      if (spec.startsWith(".")) {
        await copyClosure(relativeDeclaration(file, spec), pkgDir, pkg)
      } else if (
        !spec.startsWith("node:") &&
        !builtinModules.includes(spec) &&
        !allowed.has(packageName(spec))
      ) {
        throw new Error(
          `emit-surface-types: ${rel} (${pkg}) imports ${spec}, which is not a dependency of @agentproto/cli`,
        )
      }
    }
    return target
  }

  for (const [name, src] of Object.entries(SURFACE_ENTRIES)) {
    let surface = await readFile(path.join(CLI_DIR, src), "utf8")
    const specs = declarationSpecifiers(surface)
    if (specs.length === 0) throw new Error(`emit-surface-types: ${src} re-exports nothing`)
    for (const spec of specs) {
      const { pkg, pkgDir, file } = await resolveTypes(spec)
      const target = await copyClosure(file, pkgDir, pkg)
      let rel = path.relative(outDir, target).split(path.sep).join("/")
      rel = "./" + rel.replace(/\.d\.ts$/, ".js")
      surface = surface.replaceAll(`"${spec}"`, `"${rel}"`)
    }
    await writeFile(path.join(outDir, `${name}.d.ts`), surface)
    written.add(`${name}.d.ts`)
  }
  return { files: [...written].sort() }
}

/**
 * Read the `name -> source` map from src/surface/entries.ts (plain node, no TS
 * loader). Only lines of the form `  name: "src/surface/<file>.ts",` count,
 * so a comment can't add an entry.
 */
async function readEntries() {
  const text = await readFile(path.join(CLI_DIR, "src/surface/entries.ts"), "utf8")
  const SURFACE_ENTRIES = {}
  const ENTRY_RE = /^\s+"?([\w-]+)"?:\s*"(src\/surface\/[\w-]+\.ts)",?\s*$/gm
  for (const [, key, value] of text.matchAll(ENTRY_RE)) {
    SURFACE_ENTRIES[key] = value
  }
  if (Object.keys(SURFACE_ENTRIES).length === 0) {
    throw new Error("emit-surface-types: no entries found in src/surface/entries.ts")
  }
  return SURFACE_ENTRIES
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const outDir = path.resolve(process.argv[2] ?? path.join(CLI_DIR, "dist"))
  const { files } = await emitSurfaceTypes({ outDir })
  console.log(`emit-surface-types: wrote ${files.length} files to ${outDir}`)
}
