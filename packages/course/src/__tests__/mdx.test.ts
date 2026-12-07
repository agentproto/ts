import { describe, expect, it } from "vitest"
import { compileMdx, walkComponents } from "../mdx.js"

const messages = (src: string) => compileMdx(src).issues.map((i) => i.message)

describe("safe MDX", () => {
  it("keeps markdown raw and lists allowed components", () => {
    const { tree, issues } = compileMdx('Some *text* with `{code}` and \\{escaped\\}.\n\n<Field id="a" />\n\n<Hint>\nA tip\n</Hint>\n\n```js\nconst x = {a: 1}\nimport y from "z"\n```\n')
    expect(issues).toEqual([])
    expect(walkComponents(tree).map((c) => c.name)).toEqual(["Field", "Hint"])
    expect(tree[0]).toMatchObject({ type: "markdown" })
  })

  it("refuses imports, exports, expressions, raw HTML and unknown components", () => {
    expect(messages('import x from "y"\n')[0]).toMatch(/import/)
    expect(messages("export const a = 1\n")[0]).toMatch(/export/)
    expect(messages("Total: {1 + 1}")[0]).toMatch(/expression/)
    expect(messages("<div>hi</div>")[0]).toMatch(/unknown component/)
    expect(messages("<script>alert(1)</script>")[0]).toMatch(/unknown component/)
    expect(messages("<!-- note -->")[0]).toMatch(/raw HTML|comment/)
    expect(messages('<Evil id="a" />')[0]).toMatch(/unknown component <Evil>/)
    expect(messages('<Field id={x} />')[0]).toMatch(/malformed|expression/)
  })

  it("checks attributes, closing and nesting", () => {
    expect(messages("<Field />")[0]).toMatch(/needs the attribute "id"/)
    expect(messages('<Field id="a" color="red" />')[0]).toMatch(/no attribute "color"/)
    expect(messages('<Field id="a">x</Field>')[0]).toMatch(/self-closing/)
    expect(messages("<Hint>never closed")[0]).toMatch(/never closed/)
    expect(messages("<Hint />")[0]).toMatch(/needs content/)
    expect(messages("</Hint>")[0]).toMatch(/unexpected/)
    expect(messages("a < b and 3 <= 4")).toEqual([])
  })
})
