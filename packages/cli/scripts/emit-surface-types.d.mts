/** Writes self-contained declarations for the cli surface subpaths into `outDir` (default: dist). */
export declare function emitSurfaceTypes(options?: {
  outDir?: string
}): Promise<{ files: string[] }>

/** Module specifiers a declaration or re-export module imports from. */
export declare function declarationSpecifiers(text: string): string[]
/** Packages a published declaration may import (cli dependencies and peers). */
export declare function allowedTypeImports(cliManifest: {
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}): Set<string>
/** Bare package name of a specifier: `@a/b/c` -> `@a/b`. */
export declare function packageName(specifier: string): string
/** Relative `.js`/`.mjs` specifier -> the declaration file next to the importer; throws if none. */
export declare function relativeDeclaration(fromFile: string, specifier: string): string
