/** The imports file is written under the system lock too, so the CLI and the daemon cannot overwrite each other. */

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { withConfigLock } from "../../config/config-lock.js"
import { withImportsLock } from "../imports.js"

describe("withImportsLock", () => {
  it("waits for a writer of another process holding the file's lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agp-imports-lock-"))
    const file = join(dir, "imported-mcps.json")
    const order: string[] = []
    let release!: () => void
    const held = new Promise<void>(r => (release = r))
    let locked!: () => void
    const isLocked = new Promise<void>(r => (locked = r))
    const other = withConfigLock(file, async () => {
      locked()
      await held
      order.push("other")
    })
    await isLocked
    const mine = withImportsLock(async () => void order.push("mine"), file)
    await new Promise(r => setTimeout(r, 80))
    expect(order).toEqual([])
    release()
    await Promise.all([other, mine])
    expect(order).toEqual(["other", "mine"])
    await rm(dir, { recursive: true, force: true })
  })
})
