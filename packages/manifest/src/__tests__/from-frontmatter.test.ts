import { describe, expect, expectTypeOf, it } from "vitest"
import { z } from "zod"
import { fromFrontmatter, type FrontmatterSchema } from "../from-frontmatter.js"
import { fromFrontmatter as fromRoot } from "../index.js"

// A stand-in for a generated zod schema: only the Standard Schema type
// slot matters to the helper.
interface DocFrontmatter {
  id: string
  tags?: string[]
}
const docSchema: FrontmatterSchema<DocFrontmatter> = { "~standard": {} }

interface DocDefinition {
  readonly id: string
  readonly tags: readonly string[]
}
interface DocHandle extends DocDefinition {
  readonly kind: "doc"
}

describe("fromFrontmatter", () => {
  it("passes the frontmatter object itself to define, unchanged", () => {
    const seen: unknown[] = []
    const define = (def: DocDefinition): DocHandle => {
      seen.push(def)
      return { ...def, kind: "doc" }
    }
    const frontmatter = { id: "a", tags: ["x"] }
    const manifest = { frontmatter, body: "ignored" }
    const handle = fromFrontmatter(docSchema, define)(manifest)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(frontmatter)
    expect(handle).toEqual({ id: "a", tags: ["x"], kind: "doc" })
  })

  it("forwards extra arguments to define", () => {
    const define = (def: DocDefinition, opts: { suffix: string }) => `${def.id}${opts.suffix}`
    const build = fromFrontmatter(docSchema, define)
    expect(build({ frontmatter: { id: "a" } }, { suffix: "!" })).toBe("a!")
  })

  it("propagates errors thrown by define", () => {
    const define = (_def: DocDefinition): DocHandle => {
      throw new Error("defineDoc: invalid")
    }
    expect(() => fromFrontmatter(docSchema, define)({ frontmatter: { id: "a" } })).toThrow(
      "defineDoc: invalid",
    )
  })

  it("is re-exported from the package root", () => {
    expect(fromRoot).toBe(fromFrontmatter)
  })

  it("types the manifest from the schema and the result from define", () => {
    const build = fromFrontmatter(docSchema, (def: DocDefinition): DocHandle => ({ ...def, kind: "doc" }))
    expectTypeOf(build).parameter(0).toEqualTypeOf<{ readonly frontmatter: DocFrontmatter }>()
    expectTypeOf(build).returns.toEqualTypeOf<DocHandle>()
    // @ts-expect-error a frontmatter of another shape is rejected
    build({ frontmatter: { name: 1 } })
  })

  it("infers the frontmatter type from a real zod schema", () => {
    const zodSchema = z.object({ id: z.string(), tags: z.array(z.string()).optional() })
    const build = fromFrontmatter(zodSchema, (def: DocDefinition): DocHandle => ({ ...def, kind: "doc" }))
    expectTypeOf(build).parameter(0).toEqualTypeOf<{
      readonly frontmatter: { id: string; tags?: string[] | undefined }
    }>()
    expect(build({ frontmatter: zodSchema.parse({ id: "z", tags: [] }) })).toEqual({ id: "z", tags: [], kind: "doc" })
    // @ts-expect-error a frontmatter that does not match the zod output is rejected
    build({ frontmatter: { id: 1 } })
  })
})
