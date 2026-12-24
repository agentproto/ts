import { describe, it, expect } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { applyPersist } from "../lib/setup-prompts.js"

/** Persist through a command that writes the value it received into a file
 *  inside a temporary directory, and read that file back. */
async function persisted(value: string, template = "printf %s ${value} > OUT"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "persist-"))
  try {
    const out = join(dir, "out.txt")
    const cmd = template.replaceAll("OUT", `'${out}'`)
    const ledger = {} as Parameters<typeof applyPersist>[2]
    await applyPersist({ cmd } as Parameters<typeof applyPersist>[0], value, ledger)
    return await readFile(out, "utf8")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe("applyPersist cmd", () => {
  for (const value of ["x$", "a$$b", "a$&b", "a$`b", "it's", "plain", "$'"]) {
    it(`keeps ${JSON.stringify(value)} as it is`, async () => {
      expect(await persisted(value)).toBe(value)
    })
  }

  it("fills ${value} twice", async () => {
    expect(await persisted("v$$", "printf %s-%s ${value} ${value} > OUT")).toBe("v$$-v$$")
  })
})
