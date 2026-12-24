import { describe, it, expect } from "vitest"
import { interpolateTemplate } from "../compile-workflow.js"
import type { Bindings } from "../types.js"

/** Bindings whose input throws after a bounded number of reads, so a template
 *  that never finishes fails fast instead of hanging the test run. */
function bounded(input: Record<string, unknown>, limit = 500): Bindings {
  let reads = 0
  const guarded = new Proxy(input, {
    get(target, key, receiver) {
      if (++reads > limit) throw new Error("template did not terminate")
      return Reflect.get(target, key, receiver)
    },
  })
  return { input: guarded, item: undefined, index: undefined, steps: {} } as Bindings
}

describe("interpolateTemplate renders in a single pass", () => {
  it("emits a value holding its own section and tag verbatim, and terminates", () => {
    const v = "x {{#a}}{{a}}{{/a}} {{a}} y"
    expect(interpolateTemplate("[{{#a}}{{a}}{{/a}}]", bounded({ a: v }))).toBe(`[${v}]`)
  })

  it("emits a value holding another tag verbatim, inside and outside a section", () => {
    const b = bounded({ a: "see {{b}}", b: "SECRET" })
    expect(interpolateTemplate("{{#a}}{{a}}{{/a}}", b)).toBe("see {{b}}")
    expect(interpolateTemplate("{{a}}", b)).toBe("see {{b}}")
    expect(interpolateTemplate("{{#a}}{{/a}}{{a}}", b)).toBe("see {{b}}")
  })

  it("does not re-read a value in two nested sections", () => {
    const b = bounded({ a: "1 {{b}} {{#b}}z{{/b}}", b: "SECRET" })
    expect(interpolateTemplate("{{#a}}<{{#b}}{{a}}|{{b}}{{/b}}>{{/a}}", b)).toBe(
      "<1 {{b}} {{#b}}z{{/b}}|SECRET>",
    )
  })

  it("does not re-read a value in an inverted section", () => {
    const b = bounded({ a: "{{b}}", b: "SECRET", off: false })
    expect(interpolateTemplate("{{^off}}{{a}}{{/off}} {{#a}}{{^off}}{{a}}{{/off}}{{/a}}", b)).toBe(
      "{{b}} {{b}}",
    )
  })

  it("keeps the standalone-line rendering", () => {
    const b = bounded({ a: "A", off: false })
    expect(interpolateTemplate("Intro.\n{{#a}}\nUse {{a}}\n{{/a}}\nOutro.", b)).toBe(
      "Intro.\nUse A\nOutro.",
    )
    expect(interpolateTemplate("Intro.\n  {{#off}}\nno\n  {{/off}}\nOutro.", b)).toBe(
      "Intro.\nOutro.",
    )
  })

  describe("sections of the same name nest", () => {
    const run = (t: string, a: unknown) => interpolateTemplate(t, bounded({ a }))
    it("renders a nested same-name section when true", () => {
      expect(run("{{#a}}x{{#a}}y{{/a}}z{{/a}}", true)).toBe("xyz")
    })
    it("drops the whole outer block when false", () => {
      expect(run("{{#a}}x{{#a}}y{{/a}}z{{/a}}", false)).toBe("")
    })
    it("balances an inverted section inside a conditional of the same name", () => {
      expect(run("{{#a}}x{{^a}}y{{/a}}z{{/a}}", true)).toBe("xz")
      expect(run("{{^a}}x{{#a}}y{{/a}}z{{/a}}", false)).toBe("xz")
    })
    it("nests sections of different names", () => {
      expect(interpolateTemplate("{{#a}}x{{#b}}y{{/b}}z{{/a}}", bounded({ a: 1, b: 1 }))).toBe("xyz")
      expect(interpolateTemplate("{{#a}}x{{#b}}y{{/b}}z{{/a}}", bounded({ a: 1, b: 0 }))).toBe("xz")
    })
    it("leaves an open that is never closed as text", () => {
      expect(run("{{#a}}x", true)).toBe("{{#a}}x")
      expect(run("{{#a}}x{{#a}}y{{/a}}", true)).toBe("x{{#a}}y")
      expect(run("{{#a}}x{{#b}}y{{/a}}", true)).toBe("x{{#b}}y")
    })
  })
})
