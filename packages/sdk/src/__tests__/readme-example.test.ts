/**
 * The first example in the README must keep running. This test pulls the first
 * ```js block out of README.md, swaps each `@agentproto/sdk/*` and `zod` import
 * for the matching module from source, and runs it.
 */
import { readFile } from "node:fs/promises"
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import * as driver from "../driver.js"
import * as tool from "../tool.js"

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<void>

describe("@agentproto/sdk README example", () => {
  it("runs and prints the echoed message", async () => {
    const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8")
    const code = /```js\n([\s\S]*?)```/.exec(readme)?.[1]
    expect(code, "README.md has a ```js example").toBeTruthy()

    const modules: Record<string, unknown> = {
      "@agentproto/sdk/tool": tool,
      "@agentproto/sdk/driver": driver,
      zod: { z },
    }
    const body = code!.replace(
      /^import (\{[^}]*\}) from "([^"]+)"$/gm,
      (_m, names: string, spec: string) => {
        if (!(spec in modules)) throw new Error(`README example imports unexpected module ${spec}`)
        return `const ${names} = modules[${JSON.stringify(spec)}]`
      },
    )
    expect(body).not.toMatch(/^import /m)

    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      await new AsyncFunction("modules", body)(modules)
      expect(log).toHaveBeenCalledWith({ echo: "hello" })
    } finally {
      log.mockRestore()
    }
  })
})
