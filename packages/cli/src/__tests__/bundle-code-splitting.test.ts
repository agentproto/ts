/**
 * The cli entries (cli, index, the discovery worker, registry/*, ...) share
 * most of their code. Without code splitting esbuild inlines a full copy of
 * the bundled runtime into each of them, which more than doubled the package.
 *
 * Splitting moves shared modules into chunks, and several of them find files
 * relative to `import.meta.url` (the discovery worker, stageboard.js, the tool
 * docs in `../docs`). They resolve as if they were in `dist/cli.mjs`, so chunks
 * must land directly in `dist/`, whatever directory the entry is in.
 *
 * This builds a fixture through the real build configs.
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const CLI_DIR = join(import.meta.dirname, "..", "..")

describe.each(["tsup.config.ts", "tsup.surface.config.ts"])("%s", (configFile) => {
  let dir: string
  let dist: string

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "cli-code-splitting-")))
    dist = join(dir, "dist")
    mkdirSync(join(dir, "registry"))
    writeFileSync(join(dir, "package.json"), '{"type":"module"}')
    writeFileSync(join(dir, "shared.ts"), 'export const here = { marker: "SHARED_ONCE", url: import.meta.url }\n')
    writeFileSync(join(dir, "cli.ts"), '#!/usr/bin/env node\nexport { here } from "./shared"\n')
    writeFileSync(join(dir, "registry", "sub.ts"), 'export { here } from "../shared"\n')

    const options = {
      config: join(CLI_DIR, configFile),
      silent: true,
      entry: { cli: join(dir, "cli.ts"), "registry/sub": join(dir, "registry", "sub.ts") },
      outDir: dist,
      dts: false,
    }
    const script = `
      const { build } = await import("tsup")
      await build({ ...${JSON.stringify(options)}, onSuccess: undefined })
    `
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: CLI_DIR,
      encoding: "utf8",
    })
    expect(run.status, run.stderr.slice(0, 400)).toBe(0)
  }, 60_000)

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("emits code shared by two entries once", () => {
    const withShared = readdirSync(dist, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".mjs"))
      .filter((file) => readFileSync(join(dist, file), "utf8").includes("SHARED_ONCE"))
    expect(withShared).toHaveLength(1)
  })

  it("keeps the base directory of shared code at dist/, and the shebang first", async () => {
    for (const entry of ["cli.mjs", "registry/sub.mjs"]) {
      const mod = (await import(/* @vite-ignore */ pathToFileURL(join(dist, entry)).href)) as {
        here: { url: string }
      }
      expect(dirname(fileURLToPath(mod.here.url)), entry).toBe(dist)
    }
    expect(readFileSync(join(dist, "cli.mjs"), "utf8")).toMatch(/^#!\/usr\/bin\/env node\n/)
  })
})
