import { afterEach, describe, expect, it } from "vitest"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import matter from "gray-matter"

import {
  AgentAppPackError,
  aggregateSha256,
  assertDistinctNames,
  assertOnlyListedFiles,
  packApp,
  RELEASE_DEFAULT_EXCLUDE,
  globToRegExp,
  unpackApp,
} from "../pack.js"

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})
async function mktmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "app-kit-pack-"))
  roots.push(d)
  return d
}

async function fixture(root: string): Promise<string> {
  const appDir = join(root, "demo-app")
  await mkdir(join(appDir, ".agentproto", "agents", "scout"), { recursive: true })
  await mkdir(join(appDir, "ui", "node_modules", "dep"), { recursive: true })
  await mkdir(join(appDir, "notes"), { recursive: true })
  await writeFile(
    join(appDir, ".agentproto", "APP.md"),
    `---\nid: demo-app\nname: Demo\nversion: 1.2.3\nagents:\n  - id: scout\n    path: .agentproto/agents/scout/AGENT.md\n---\n# Demo\n`,
  )
  await writeFile(join(appDir, ".agentproto", "agents", "scout", "AGENT.md"), "---\nid: scout\n---\nhi\n")
  await writeFile(join(appDir, "notes", "a.md"), "alpha\n")
  await writeFile(join(appDir, "ui", "node_modules", "dep", "x.js"), "skip me\n")
  return appDir
}

describe("packApp / unpackApp", () => {
  it("round-trips: manifest, sorted files, node_modules skipped, no manifest.json restored", async () => {
    const root = await mktmp()
    const appDir = await fixture(root)
    const out = join(root, "out", "demo.agentapp")

    const { file, manifest } = await packApp({ appDir, out })
    expect(file).toBe(out)
    expect(manifest.format).toBe("agentapp/v1")
    expect(manifest.id).toBe("demo-app")
    expect(manifest.version).toBe("1.2.3")
    expect(manifest.agents).toEqual(["scout"])
    expect(manifest.files).toEqual([...manifest.files].sort())
    expect(manifest.files).toContain("notes/a.md")
    expect(manifest.files.some((f) => f.includes("node_modules"))).toBe(false)
    expect(manifest.sha256).toBe(await aggregateSha256(appDir, manifest.files))

    const dest = join(root, "restored")
    const res = await unpackApp({ file, dest })
    expect(res.dir).toBe(dest)
    expect(res.manifest.sha256).toBe(manifest.sha256)
    expect(existsSync(join(dest, "manifest.json"))).toBe(false)
    expect(await readFile(join(dest, "notes", "a.md"), "utf8")).toBe("alpha\n")
    expect(existsSync(join(dest, "ui", "node_modules"))).toBe(false)
  })

  it("packApp rejects a dir without .agentproto/APP.md", async () => {
    const root = await mktmp()
    await expect(packApp({ appDir: root, out: join(root, "x.agentapp") })).rejects.toMatchObject({
      code: "not-an-app",
    })
  })

  it("unpackApp refuses a tampered bundle and creates nothing at dest", async () => {
    const root = await mktmp()
    const appDir = await fixture(root)
    const { file } = await packApp({ appDir, out: join(root, "demo.agentapp") })

    const scratch = join(root, "scratch")
    await mkdir(scratch)
    expect(spawnSync("tar", ["-xzf", file, "-C", scratch]).status).toBe(0)
    await writeFile(join(scratch, "notes", "a.md"), "tampered\n")
    const bad = join(root, "bad.agentapp")
    expect(spawnSync("tar", ["-czf", bad, ".agentproto", "manifest.json", "notes"], { cwd: scratch }).status).toBe(0)

    const dest = join(root, "dest")
    const err = await unpackApp({ file: bad, dest }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AgentAppPackError)
    expect((err as AgentAppPackError).code).toBe("digest-mismatch")
    expect(existsSync(dest)).toBe(false)
  })

  it("unpackApp refuses a manifest listing a path outside the bundle root", async () => {
    const root = await mktmp()
    const appDir = await fixture(root)
    const { file } = await packApp({ appDir, out: join(root, "demo.agentapp") })

    const scratch = join(root, "scratch")
    await mkdir(scratch)
    spawnSync("tar", ["-xzf", file, "-C", scratch])
    const manifest = JSON.parse(await readFile(join(scratch, "manifest.json"), "utf8"))
    manifest.files.push("../escape.txt")
    await writeFile(join(scratch, "manifest.json"), JSON.stringify(manifest))
    const bad = join(root, "bad.agentapp")
    spawnSync("tar", ["-czf", bad, ".agentproto", "manifest.json", "notes", "ui"], { cwd: scratch })

    await expect(unpackApp({ file: bad, dest: join(root, "dest") })).rejects.toMatchObject({ code: "unsafe-path" })
  })

  it("unpackApp reports a missing bundle and a missing manifest", async () => {
    const root = await mktmp()
    await expect(unpackApp({ file: join(root, "nope.agentapp") })).rejects.toMatchObject({ code: "bundle-not-found" })
    await mkdir(join(root, "s"))
    await writeFile(join(root, "s", "f.txt"), "x")
    const bundle = join(root, "nomanifest.agentapp")
    spawnSync("tar", ["-czf", bundle, "f.txt"], { cwd: join(root, "s") })
    await expect(unpackApp({ file: bundle, dest: join(root, "d") })).rejects.toMatchObject({ code: "missing-manifest" })
  })

  it("globToRegExp: ** spans segments, * stays in one", () => {
    expect(globToRegExp("ui/**").test("ui/src/a.ts")).toBe(true)
    expect(globToRegExp("**/dev/**").test("ui/dev/x.html")).toBe(true)
    expect(globToRegExp("**/dev/**").test("dev/x.html")).toBe(true)
    expect(globToRegExp("**/*.log").test(".agentproto/ui-build.log")).toBe(true)
    expect(globToRegExp("*.md").test("notes/a.md")).toBe(false)
    expect(globToRegExp(".agentproto/**").test(".agentproto/APP.md")).toBe(true)
    expect(RELEASE_DEFAULT_EXCLUDE).toContain("ui/**")
    // A shipped agent named `dev` must survive the release defaults.
    const defaults = RELEASE_DEFAULT_EXCLUDE.map(globToRegExp)
    expect(defaults.some((re) => re.test(".agentproto/agents/dev/AGENT.md"))).toBe(false)
    expect(defaults.some((re) => re.test("dev/fixture.json"))).toBe(true)
  })

  async function releaseFixture(root: string, opts: { built: boolean; extraFront?: string }): Promise<string> {
    const appDir = join(root, "rel-app")
    await mkdir(join(appDir, ".agentproto", "ui"), { recursive: true })
    await mkdir(join(appDir, "ui", "src"), { recursive: true })
    await mkdir(join(appDir, "ui", "dev"), { recursive: true })
    await mkdir(join(appDir, "docs"), { recursive: true })
    await mkdir(join(appDir, "data"), { recursive: true })
    await writeFile(
      join(appDir, ".agentproto", "APP.md"),
      "---\nid: rel-app\nversion: 0.2.0\nui:\n  path: .agentproto/ui/index.html\n  build:\n    command: pnpm run build\n    cwd: ui\n" +
        (opts.extraFront ?? "") +
        "---\n# Rel\n",
    )
    if (opts.built) await writeFile(join(appDir, ".agentproto", "ui", "index.html"), "<html></html>\n")
    await writeFile(join(appDir, ".agentproto", "ui-build.log"), "log\n")
    await writeFile(join(appDir, "ui", "src", "main.tsx"), "src\n")
    await writeFile(join(appDir, "ui", "dev", "x.html"), "dev\n")
    await writeFile(join(appDir, "docs", "README.md"), "docs\n")
    await writeFile(join(appDir, "data", "shot.png"), "png\n")
    await writeFile(join(appDir, "ui", "bundle.js.map"), "map\n")
    return appDir
  }

  it("release pack ships only .agentproto (no sources/docs/data/logs/maps) and strips ui.build", async () => {
    const root = await mktmp()
    const appDir = await releaseFixture(root, { built: true })
    const out = join(root, "rel.agentapp")
    const { manifest } = await packApp({ appDir, out, release: true })
    expect(manifest.files).toEqual([".agentproto/APP.md", ".agentproto/ui/index.html"])

    const dest = join(root, "rel-restored")
    await unpackApp({ file: out, dest })
    const fm = matter(await readFile(join(dest, ".agentproto", "APP.md"), "utf8")).data as {
      ui: Record<string, unknown>
    }
    expect(fm.ui.path).toBe(".agentproto/ui/index.html")
    expect(fm.ui.build).toBeUndefined()
    expect(existsSync(join(dest, "ui"))).toBe(false)
    expect(existsSync(join(dest, "docs"))).toBe(false)
    // The source APP.md on disk is untouched.
    expect(await readFile(join(appDir, ".agentproto", "APP.md"), "utf8")).toContain("command: pnpm run build")
  })

  it("release pack drops tests, repo docs and tooling config but keeps runtime files and LICENSE", async () => {
    const root = await mktmp()
    const appDir = await releaseFixture(root, { built: true })
    const wf = join(appDir, ".agentproto", "workflows", "attention")
    await mkdir(join(wf, "__tests__"), { recursive: true })
    await mkdir(join(appDir, ".agentproto", "agents", "test"), { recursive: true })
    await mkdir(join(appDir, "test"), { recursive: true })
    await mkdir(join(appDir, "tests"), { recursive: true })
    await mkdir(join(appDir, ".github", "workflows"), { recursive: true })
    const files: Record<string, string> = {
      // runtime: must ship
      ".agentproto/workflows/attention/WORKFLOW.md": "---\nid: attention\n---\n",
      ".agentproto/workflows/attention/entry.mjs": "export default 1\n",
      ".agentproto/workflows/attention/rules.mjs": "export const r = 1\n",
      ".agentproto/agents/test/AGENT.md": "---\nid: test\n---\n",
      "LICENSE": "MIT\n",
      // dev only: must not ship
      ".agentproto/workflows/attention/rules.test.mjs": "test\n",
      ".agentproto/workflows/attention/rules.spec.ts": "spec\n",
      ".agentproto/workflows/attention/__tests__/a.mjs": "test\n",
      "test/attention.test.mjs": "test\n",
      "tests/fixture.json": "{}\n",
      "README.md": "# app\n",
      "CHANGELOG.md": "# changes\n",
      ".github/workflows/ci.yml": "on: push\n",
      ".gitignore": "node_modules\n",
      "tsconfig.json": "{}\n",
      "vitest.config.ts": "export default {}\n",
      "eslint.config.mjs": "export default []\n",
    }
    for (const [rel, body] of Object.entries(files)) await writeFile(join(appDir, rel), body)

    const { manifest } = await packApp({ appDir, out: join(root, "clean.agentapp"), release: true })
    expect(manifest.files).toEqual([
      ".agentproto/APP.md",
      ".agentproto/agents/test/AGENT.md",
      ".agentproto/ui/index.html",
      ".agentproto/workflows/attention/WORKFLOW.md",
      ".agentproto/workflows/attention/entry.mjs",
      ".agentproto/workflows/attention/rules.mjs",
      "LICENSE",
    ])

    // A non-release pack still ships everything (the defaults are release-only).
    const { manifest: debug } = await packApp({ appDir, out: join(root, "debug.agentapp") })
    expect(debug.files).toContain("README.md")
    expect(debug.files).toContain("test/attention.test.mjs")
  })

  it("release pack fails with missing-ui when ui.path was never built", async () => {
    const root = await mktmp()
    const appDir = await releaseFixture(root, { built: false })
    await expect(packApp({ appDir, out: join(root, "x.agentapp"), release: true })).rejects.toMatchObject({
      code: "missing-ui",
    })
  })

  it("package.stripBuild:false keeps ui.build; package.exclude adds to the release defaults", async () => {
    const root = await mktmp()
    const appDir = await releaseFixture(root, {
      built: true,
      extraFront: "package:\n  stripBuild: false\n  exclude:\n    - \".agentproto/ui/*.html.bak\"\n",
    })
    await writeFile(join(appDir, ".agentproto", "ui", "old.html.bak"), "bak\n")
    const out = join(root, "keep.agentapp")
    const { manifest } = await packApp({ appDir, out, release: true })
    expect(manifest.files).not.toContain(".agentproto/ui/old.html.bak")
    const dest = join(root, "keep-restored")
    await unpackApp({ file: out, dest })
    expect(await readFile(join(dest, ".agentproto", "APP.md"), "utf8")).toContain("command: pnpm run build")
  })

  it("package.include restricts a non-release pack; invalid package block is rejected", async () => {
    const root = await mktmp()
    const appDir = await fixture(root)
    await writeFile(
      join(appDir, ".agentproto", "APP.md"),
      `---\nid: demo-app\nversion: 1.2.3\npackage:\n  include:\n    - ".agentproto/**"\n---\n# Demo\n`,
    )
    const { manifest } = await packApp({ appDir, out: join(root, "inc.agentapp") })
    expect(manifest.files.every((f) => f.startsWith(".agentproto/"))).toBe(true)
    expect(manifest.files).not.toContain("notes/a.md")

    await writeFile(join(appDir, ".agentproto", "APP.md"), `---\nid: demo-app\npackage: nope\n---\n`)
    await expect(packApp({ appDir, out: join(root, "bad.agentapp") })).rejects.toMatchObject({
      code: "invalid-package",
    })
  })
})

describe("unpackApp: the archive holds what the manifest lists", () => {
  /** Pack the fixture, let `change` alter the extracted tree and its manifest, pack it again. */
  async function altered(
    change: (dir: string, manifest: { files: string[]; id: string; version: string }) => Promise<void> | void,
  ): Promise<{ file: string; dest: string }> {
    const root = await mktmp()
    const { file } = await packApp({ appDir: await fixture(root), out: join(root, "demo.agentapp") })
    const dir = join(root, "scratch")
    await mkdir(dir)
    expect(spawnSync("tar", ["-xzf", file, "-C", dir]).status).toBe(0)
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"))
    await change(dir, manifest)
    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest))
    const out = join(root, "altered.agentapp")
    expect(spawnSync("tar", ["-czf", out, ...(await readdir(dir))], { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: "1" } }).status).toBe(0)
    return { file: out, dest: join(root, "dest") }
  }

  async function refusal(input: { file: string; dest: string }): Promise<string> {
    const err = await unpackApp(input).then(() => undefined, (e: unknown) => e)
    expect(err).toBeInstanceOf(AgentAppPackError)
    expect(existsSync(input.dest)).toBe(false)
    return (err as AgentAppPackError).code
  }

  it("accepts an archive packed again as it was", async () => {
    const { file, dest } = await altered(() => {})
    await unpackApp({ file, dest })
    expect(existsSync(join(dest, "notes", "a.md"))).toBe(true)
  })

  it("refuses a file the manifest does not list", async () => {
    for (const path of ["extra.js", "notes/extra.js", ".agentproto/tools/extra.mjs", "node_modules/dep/index.js"]) {
      const bundle = await altered(async dir => {
        await mkdir(dirname(join(dir, path)), { recursive: true })
        await writeFile(join(dir, path), "extra\n")
      })
      expect(await refusal(bundle)).toBe("unlisted-file")
    }
  })

  it.skipIf(process.platform === "win32")("refuses a link, listed or not", async () => {
    expect(await refusal(await altered(dir => symlink("notes/a.md", join(dir, "link.md"))))).toBe("unsafe-path")
    const listed = await altered(async dir => {
      await rm(join(dir, "notes", "a.md"))
      await symlink("../.agentproto/APP.md", join(dir, "notes", "a.md"))
    })
    expect(await refusal(listed)).toBe("unsafe-path")
  })

  it("refuses a file listed twice, however it is written", async () => {
    for (const again of ["notes/a.md", "./notes/a.md", "notes//a.md"]) {
      expect(await refusal(await altered((_dir, m) => void m.files.push(again)))).toBe("malformed-manifest")
    }
  })

  it("refuses a listed file that is not there, and a manifest that lists itself", async () => {
    expect(await refusal(await altered(dir => rm(join(dir, "notes", "a.md"))))).toBe("malformed-manifest")
    expect(await refusal(await altered((_dir, m) => void m.files.push("manifest.json")))).toBe("malformed-manifest")
  })

  it("refuses a directory that holds no listed file", async () => {
    for (const path of ["empty", "notes/empty", "empty/deeper", ".agentproto/tools"]) {
      expect(await refusal(await altered(async dir => void (await mkdir(join(dir, path), { recursive: true }))))).toBe("unlisted-file")
    }
    // Nothing but macOS metadata in it: empty once that is deleted.
    const root = await mktmp()
    await writeFile(join(root, "a.md"), "x")
    await mkdir(join(root, "empty"))
    await writeFile(join(root, "empty", "._x"), "x")
    await expect(assertOnlyListedFiles(root, ["a.md"])).rejects.toMatchObject({ code: "unlisted-file" })
  })

  it("packApp never ships an empty directory: an app that has some packs and opens", async () => {
    for (const release of [false, true]) {
      const root = await mktmp()
      const appDir = await fixture(root)
      await mkdir(join(appDir, "empty", "deeper"), { recursive: true })
      await mkdir(join(appDir, ".agentproto", "tools"))
      // Every file of this directory is left out of a release.
      await mkdir(join(appDir, ".agentproto", "logs"))
      await writeFile(join(appDir, ".agentproto", "logs", "run.log"), "log\n")
      const { file } = await packApp({ appDir, out: join(root, "demo.agentapp"), release })
      const { dir } = await unpackApp({ file, dest: join(root, "dest") })
      expect(existsSync(join(dir, "empty"))).toBe(false)
      expect(existsSync(join(dir, ".agentproto", "tools"))).toBe(false)
      if (release) expect(existsSync(join(dir, ".agentproto", "logs"))).toBe(false)
    }
  })

  const composed = "caf\u00e9.md"
  const decomposed = "cafe\u0301.md"

  it("refuses two listed paths that are one name written differently", async () => {
    const bundle = await altered(async (dir, m) => {
      await writeFile(join(dir, composed), "x")
      m.files.push(composed, decomposed)
    })
    expect(await refusal(bundle)).toBe("malformed-manifest")
  })

  it("refuses two files that are one name written differently, as a duplicate and not as an unlisted file", async ctx => {
    const root = await mktmp()
    await writeFile(join(root, composed), "x")
    await writeFile(join(root, decomposed), "y")
    // macOS keeps a single file for both spellings: nothing to refuse there.
    if ((await readdir(root)).length === 1) return ctx.skip()
    await expect(assertOnlyListedFiles(root, [composed])).rejects.toMatchObject({
      code: "malformed-manifest",
      message: expect.stringContaining("two files with the same name"),
    })
  })

  it("packApp refuses two files that are one name written differently, and writes no bundle", async ctx => {
    expect(() => assertDistinctNames(["a.md", `notes/${composed}`, composed])).not.toThrow()
    expect(() => assertDistinctNames([composed, "a.md", decomposed])).toThrow(expect.objectContaining({ code: "duplicate-name", message: expect.stringMatching(/two files with the same name/) }))
    const root = await mktmp()
    const appDir = await fixture(root)
    await writeFile(join(appDir, "notes", composed), "x")
    await writeFile(join(appDir, "notes", decomposed), "y")
    // macOS keeps a single file for both spellings: such an app cannot exist there.
    if ((await readdir(join(appDir, "notes"))).length === 2) return ctx.skip()
    const out = join(root, "demo.agentapp")
    await expect(packApp({ appDir, out })).rejects.toMatchObject({ code: "duplicate-name" })
    expect(existsSync(out)).toBe(false)
  })

  it("deletes the macOS metadata files that are not listed", async () => {
    const root = await mktmp()
    const files = [".agentproto/APP.md", "notes/._kept", "manifest.json", "._notes", ".agentproto/._APP.md"]
    for (const f of files) {
      await mkdir(dirname(join(root, f)), { recursive: true })
      await writeFile(join(root, f), "x")
    }
    await assertOnlyListedFiles(root, [".agentproto/APP.md", "notes/._kept"])
    expect((await readdir(root, { recursive: true })).sort()).toEqual([".agentproto", ".agentproto/APP.md", "manifest.json", "notes", "notes/._kept"].map(p => join(p)).sort())
  })

  it("refuses a manifest whose id or version is not the one of APP.md", async () => {
    expect(await refusal(await altered((_dir, m) => void (m.id = "other-app")))).toBe("manifest-mismatch")
    expect(await refusal(await altered((_dir, m) => void (m.version = "9.9.9")))).toBe("manifest-mismatch")
  })
})
