/**
 * `fromFrontmatter(schema, define)`: the one place the frontmatter →
 * definition cast lives.
 *
 * Every scaffolded doctype package has a `<x>FromManifest(manifest)`
 * that feeds the zod-validated frontmatter of a parsed `.md` into its
 * `define<X>()`. The frontmatter type (inferred from the JSON-Schema
 * generated zod schema) and the hand-written `<X>Definition` interface
 * describe the same document but are not assignable to each other
 * (generated unions, `z.any()` refs, branded or readonly fields), so
 * each package used to repeat `frontmatter as unknown as <X>Definition`.
 * This helper does that cast once, with the frontmatter side typed from
 * the schema so a manifest of the wrong doctype is still a type error.
 *
 * Runtime behaviour is exactly `define(manifest.frontmatter, ...rest)`:
 * the schema is only a type anchor, it is not re-run (the manifest was
 * already validated by `parse<X>Manifest`).
 *
 * This module has no imports, so it is safe to pull from browser-side
 * `/manifest` entries; it is published as `@agentproto/manifest/from-frontmatter`.
 */

/**
 * Structural view of a Standard Schema (zod 4 implements it), reduced to
 * what is needed to read the validated output type. Keeps this package
 * free of a zod dependency.
 */
export interface FrontmatterSchema<TFrontmatter> {
  readonly "~standard": {
    readonly types?: { readonly output: TFrontmatter } | undefined
  }
}

/** A parsed manifest: at least the validated frontmatter. */
export interface ParsedFrontmatter<TFrontmatter> {
  readonly frontmatter: TFrontmatter
}

export function fromFrontmatter<TFrontmatter, TDefinition, THandle, TRest extends unknown[] = []>(
  _schema: FrontmatterSchema<TFrontmatter>,
  define: (definition: TDefinition, ...rest: TRest) => THandle,
): (manifest: ParsedFrontmatter<TFrontmatter>, ...rest: TRest) => THandle {
  return (manifest, ...rest) => define(manifest.frontmatter as unknown as TDefinition, ...rest)
}
