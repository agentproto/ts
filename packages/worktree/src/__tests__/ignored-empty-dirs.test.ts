/** An ignored directory tree without a single file holds nothing a removal could lose. */
import { afterEach, describe, expect, it } from "vitest"
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execGit } from "../exec.js"
import { listPreciousIgnoredEntries } from "../ignored-artifacts.js"

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
})

async function repo(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ignored-empty-")))
  cleanup.push(root)
  await execGit(root, ["init", "-q", "-b", "main"])
  await writeFile(join(root, ".gitignore"), "data/\n.tmp-test/\n")
  return root
}
const precious = (root: string) => listPreciousIgnoredEntries(root, root, ["node_modules"])

describe("listPreciousIgnoredEntries: empty ignored directories", () => {
  it("ignores an empty directory and a tree of empty directories", async () => {
    const root = await repo()
    await mkdir(join(root, "data"))
    await mkdir(join(root, "pkg/.tmp-test/a/b"), { recursive: true })
    expect(await precious(root)).toEqual([])
  })

  it("still reports a directory holding a file, however deep, even an empty file", async () => {
    const root = await repo()
    await mkdir(join(root, "deep/data/a/b"), { recursive: true })
    await writeFile(join(root, "deep/data/a/b/note"), "")
    expect(await precious(root)).toEqual(["deep/data/"])
  })

  it("still reports a directory holding only a link", async () => {
    const root = await repo()
    await mkdir(join(root, "data"))
    await symlink("/nowhere", join(root, "data/link"))
    expect(await precious(root)).toEqual(["data/"])
  })

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("still reports a directory it cannot read", async () => {
    const root = await repo()
    await mkdir(join(root, "data/locked"), { recursive: true })
    await chmod(join(root, "data/locked"), 0o000)
    try {
      expect(await precious(root)).toEqual(["data/"])
    } finally {
      await chmod(join(root, "data/locked"), 0o755)
    }
  })
})
