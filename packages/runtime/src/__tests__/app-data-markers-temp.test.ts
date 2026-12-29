import { describe, it, expect } from "vitest"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { APP_DATA_MARKER_FILE, readAppDataMarkerAt, writeAppDataMarker } from "../apps/data-markers.js"

describe("the app marker is written under an unpredictable temp name", () => {
  it("never follows a link left at the old, guessable temp file name", async () => {
    const root = await mkdtemp(join(tmpdir(), "marker-tmp-"))
    try {
      const dataDir = join(root, "data")
      const outside = join(root, "outside.txt")
      await writeFile(outside, "keep", "utf8")
      await mkdir(dataDir)
      await symlink(outside, join(dataDir, `${APP_DATA_MARKER_FILE}.tmp.${process.pid}`))

      writeAppDataMarker(dataDir, "@test/app", "root-1")

      expect(await readFile(outside, "utf8")).toBe("keep")
      expect(readAppDataMarkerAt(dataDir)).toBeDefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
