/** The key of the button values: readable by its owner alone, and never replaced by a later mint. */

import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mintButtonValue } from "../button-value.js"

describe("the button key file", () => {
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-button-key-"))
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  it.skipIf(process.platform === "win32")("is created with mode 0600 and kept as it is", async () => {
    const path = join(dir, "keys", "owner_button_hmac")
    const claims = { app: "@acme/notes", account: "42", bot: "7", exp: 2_000_000_000, epoch: 0 }
    const first = mintButtonValue(claims, path)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    const key = await readFile(path, "utf8")
    expect(mintButtonValue(claims, path)).toBe(first)
    expect(await readFile(path, "utf8")).toBe(key)
  })
})
