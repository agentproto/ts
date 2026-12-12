/** Writes self-contained declarations for the cli surface subpaths into `outDir` (default: dist). */
export declare function emitSurfaceTypes(options?: {
  outDir?: string
}): Promise<{ files: string[] }>
