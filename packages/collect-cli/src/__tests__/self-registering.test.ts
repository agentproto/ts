import { describe, expect, it } from "vitest"
import { cli, workdir } from "./helpers"
import { join } from "node:path"

describe("a module that registers its own connector", () => {
  it("is listed once, not reported as defined twice", async () => {
    const dir = workdir("selfreg")
    const file = join(__dirname, "fixtures/self-registering.mjs")
    const r = await cli(["connectors", "--connector", file, "--json"], { cwd: dir })
    expect(r.code).toBe(0)
    expect(r.json<Array<{ id: string }>>().map((c) => c.id)).toEqual(["selfreg"])
  })
})
