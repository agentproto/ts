import { describe, expect, it } from "vitest"
import { cli, workdir } from "./helpers"
import { fileURLToPath } from "node:url"

describe("a module that registers its own connector", () => {
  it("is listed once, not reported as defined twice", async () => {
    const dir = workdir("selfreg")
    const file = fileURLToPath(new URL("./fixtures/self-registering.mjs", import.meta.url))
    const r = await cli(["connectors", "--connector", file, "--json"], { cwd: dir })
    expect(r.code).toBe(0)
    expect(r.json<Array<{ id: string }>>().map((c) => c.id)).toEqual(["web", "hackernews", "reddit", "selfreg"])
  })
})
