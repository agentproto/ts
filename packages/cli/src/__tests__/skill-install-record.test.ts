/**
 * Install record + stale removal for the flat-dir and claude-plugin skill
 * installers, and the `--status` report. Everything runs in temp dirs; the
 * real home directories are never touched.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { installFlatDir, pruneFlatDir } from "../commands/skill-install/flat-dir.js"
import { installClaudePlugin } from "../commands/skill-install/claude-plugin.js"
import { readInstallRecord, removeStaleEntries } from "../commands/skill-install/shared.js"
import { collectSkillStatus, formatSkillStatus } from "../commands/skill-install/status.js"
import type { SkillInfo } from "../commands/skill-install/types.js"

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agentproto-skill-record-"))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** Build a pack dir at `<root>/<id>` holding the named skills. */
async function makePack(id: string, version: string, names: string[]): Promise<{ dir: string; skills: SkillInfo[] }> {
  const dir = join(root, id)
  await mkdir(join(dir, ".claude-plugin"), { recursive: true })
  await writeFile(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "p", version }))
  const skills: SkillInfo[] = []
  for (const name of names) {
    const sd = join(dir, "skills", name)
    await mkdir(sd, { recursive: true })
    await writeFile(join(sd, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n`)
    skills.push({ name, description: "d", dir: sd })
  }
  return { dir, skills }
}

async function installFlat(skills: SkillInfo[], dir: string, version: string): Promise<void> {
  for (const s of skills) {
    await installFlatDir(
      s,
      { force: true, dryRun: false, slug: "agentproto-pack", dir, packVersion: version, packId: "p" },
      "hermes",
    )
  }
  await pruneFlatDir(dir, skills.map((s) => s.name), { dryRun: false, packId: "p" })
}

describe("flat-dir installer", () => {
  it("removes a skill that left the pack, keeps the rest and a hand-added skill", async () => {
    const target = join(root, "target-flat")
    const v1 = await makePack("v1", "1.0.0", ["a", "b", "c"])
    const v2 = await makePack("v2", "2.0.0", ["a", "b"])

    await installFlat(v1.skills, target, "1.0.0")
    await mkdir(join(target, "mine"), { recursive: true })
    await writeFile(join(target, "mine", "SKILL.md"), "hand")

    await installFlat(v2.skills, target, "2.0.0")

    expect(existsSync(join(target, "a", "SKILL.md"))).toBe(true)
    expect(existsSync(join(target, "b", "SKILL.md"))).toBe(true)
    expect(existsSync(join(target, "mine", "SKILL.md"))).toBe(true)
    expect(existsSync(join(target, "c"))).toBe(false)
    const rec = await readInstallRecord(target)
    expect(rec?.packVersion).toBe("2.0.0")
    expect(rec?.entries).toEqual(["a", "b"])
  })

  it("never removes a skill that is not in the record, even when its name matches a stale one later", async () => {
    const target = join(root, "target-flat2")
    const v1 = await makePack("v1", "1.0.0", ["a"])
    await mkdir(join(target, "x"), { recursive: true })
    await installFlat(v1.skills, target, "1.0.0")
    await installFlat([], target, "2.0.0")
    expect(existsSync(join(target, "x"))).toBe(true)
    expect(existsSync(join(target, "a"))).toBe(false)
  })
})

describe("claude-plugin installer", () => {
  it("removes a skill that left the pack, keeps the rest and a hand-added skill", async () => {
    const out = join(root, "plugin-out")
    const v1 = await makePack("v1", "1.0.0", ["a", "b", "c"])
    const v2 = await makePack("v2", "2.0.0", ["a", "b"])
    const run = (dir: string, version: string) =>
      installClaudePlugin(
        v1.skills[0]!,
        { force: true, dryRun: false, slug: "agentproto-pack", outDir: out, packDir: dir, packVersion: version, packId: "p" },
        "claude-code",
      )

    await run(v1.dir, "1.0.0")
    await mkdir(join(out, "skills", "mine"), { recursive: true })
    await writeFile(join(out, "skills", "mine", "SKILL.md"), "hand")

    await run(v2.dir, "2.0.0")

    expect(existsSync(join(out, "skills", "a", "SKILL.md"))).toBe(true)
    expect(existsSync(join(out, "skills", "b", "SKILL.md"))).toBe(true)
    expect(existsSync(join(out, "skills", "mine", "SKILL.md"))).toBe(true)
    expect(existsSync(join(out, "skills", "c"))).toBe(false)
    const rec = await readInstallRecord(out)
    expect(rec?.packVersion).toBe("2.0.0")
    expect(rec?.entries).not.toContain("skills/c/SKILL.md")
    expect(rec?.entries).not.toContain("skills/mine/SKILL.md")
    expect(JSON.parse(await readFile(join(out, ".claude-plugin", "plugin.json"), "utf8")).version).toBe("2.0.0")
  })
})

describe("symlinked entries", () => {
  it("claude-plugin: a skill dir symlinked to a source checkout is left alone, source file untouched", async () => {
    const out = join(root, "plugin-link")
    const v1 = await makePack("v1", "1.0.0", ["a", "c"])
    const v2 = await makePack("v2", "2.0.0", ["a"])
    const run = (dir: string, version: string) =>
      installClaudePlugin(
        v1.skills[0]!,
        { force: true, dryRun: false, slug: "agentproto-pack", outDir: out, packDir: dir, packVersion: version, packId: "p" },
        "claude-code",
      )
    await run(v1.dir, "1.0.0")
    // The user replaces skills/c with a link to their own checkout.
    const source = join(root, "my-checkout", "c")
    await mkdir(source, { recursive: true })
    await writeFile(join(source, "SKILL.md"), "mine")
    await rm(join(out, "skills", "c"), { recursive: true })
    await symlink(source, join(out, "skills", "c"))

    await run(v2.dir, "2.0.0")

    expect(await readFile(join(source, "SKILL.md"), "utf8")).toBe("mine")
  })
})

describe("safety of removal", () => {
  it("rejects traversal entries, even through a missing early component", async () => {
    const target = join(root, "tgt")
    const victim = join(root, "victim")
    await mkdir(target)
    await mkdir(victim)
    await writeFile(join(victim, "f"), "keep")
    const removed = await removeStaleEntries(
      target,
      ["missing/../../victim", "../victim", "skills/../../victim"],
      new Set(),
    )
    expect(removed).toEqual([])
    expect(existsSync(join(victim, "f"))).toBe(true)
  })

  it("flat-dir: a whole-pack install does not prune a skill another pack placed", async () => {
    const target = join(root, "tgt-multi")
    const other = await makePack("other", "1.0.0", ["foo"])
    const main = await makePack("main", "1.0.0", ["a"])
    await installFlatDir(
      other.skills[0]!,
      { force: true, dryRun: false, slug: "foo", dir: target, packVersion: "1.0.0", packId: "other" },
      "hermes",
    )
    await installFlat(main.skills, target, "1.0.0")
    expect(existsSync(join(target, "foo", "SKILL.md"))).toBe(true)
  })

  it("flat-dir dry-run does not announce a symlinked or absent skill", async () => {
    const target = join(root, "tgt-dry")
    const v1 = await makePack("v1", "1.0.0", ["a", "b", "c"])
    await installFlat(v1.skills, target, "1.0.0")
    await rm(join(target, "b"), { recursive: true })
    const source = join(root, "src-c")
    await mkdir(source)
    await rm(join(target, "c"), { recursive: true })
    await symlink(source, join(target, "c"))
    expect(await pruneFlatDir(target, ["a"], { dryRun: true, packId: "p" })).toEqual([])
  })

  it("claude-plugin: the emitted archive's directory record is written after zipping", async () => {
    const out = join(root, "plugin-zip")
    const v1 = await makePack("v1", "1.0.0", ["a"])
    await installClaudePlugin(
      v1.skills[0]!,
      { force: true, dryRun: false, slug: "agentproto-pack", outDir: out, packDir: v1.dir, packVersion: "1.0.0", packId: "p" },
      "claude-code",
    )
    const { spawnSync } = await import("node:child_process")
    const z = spawnSync("unzip", ["-l", `${out}.zip`], { encoding: "utf8" })
    if (z.status === 0) expect(z.stdout).not.toContain(".agentproto-install.json")
    expect(existsSync(join(out, ".agentproto-install.json"))).toBe(true)
  })
})

describe("--status report", () => {
  it("shows the installed and the available version per target", async () => {
    const flat = join(root, "t-flat")
    const out = join(root, "t-plugin")
    const v1 = await makePack("v1", "1.0.0", ["a"])
    await installFlat(v1.skills, flat, "1.0.0")
    await installClaudePlugin(
      v1.skills[0]!,
      { force: true, dryRun: false, slug: "agentproto-pack", outDir: out, packDir: v1.dir, packVersion: "1.0.0", packId: "p" },
      "claude-code",
    )

    const rows = await collectSkillStatus(
      [
        { target: "hermes", dir: flat },
        { target: "claude-code", dir: out },
        { target: "empty", dir: join(root, "nope") },
        { target: "claude-desktop", dir: null },
      ],
      "2.0.0",
    )
    expect(rows.map((r) => [r.target, r.installed, r.available, r.state])).toEqual([
      ["hermes", "1.0.0", "2.0.0", "outdated"],
      ["claude-code", "1.0.0", "2.0.0", "outdated"],
      ["empty", null, "2.0.0", "not-installed"],
      ["claude-desktop", null, "2.0.0", "untracked"],
    ])
    const text = formatSkillStatus(rows)
    const bare = join(root, "bare")
    await mkdir(bare)
    const [noRec] = await collectSkillStatus([{ target: "old", dir: bare }], "2.0.0")
    expect(noRec?.state).toBe("no-record")
    expect(text).toContain("hermes: installed 1.0.0, available 2.0.0 (outdated)")
  })
})
