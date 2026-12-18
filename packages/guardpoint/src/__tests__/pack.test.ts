import { afterEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadPack } from "../pack.js"
import { rulesDigest } from "../digest.js"
import { computeSignals } from "../signals.js"

const tempDirs: string[] = []

async function writePack(manifest: string, files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "guardpoint-"))
  tempDirs.push(dir)
  await writeFile(join(dir, "manifest.yaml"), manifest, "utf8")
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, "utf8")
  }
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe("loadPack", () => {
  it("loads the generic example pack and exposes its declared fields", async () => {
    const dir = fileURLToPath(new URL("../../../../examples/tool-call-guard", import.meta.url))
    const result = await loadPack(dir)
    if (!result.ok) throw new Error(result.errors.join("; "))

    expect(result.pack.manifest).toMatchObject({
      id: "tool-call-guard",
      version: "1.0.0",
      seam: "before-tool-call",
      patterns: "./patterns",
      cases: "./cases",
    })
    expect(result.pack.manifest.modes).toEqual({
      "require-evidence": "enforce",
      "scope-creep": "shadow",
    })
    expect(result.pack.manifest.maxFpRateUpper95).toBe(0.1)

    expect(result.pack.rules).toHaveLength(2)
    const structural = result.pack.rules.find(rule => rule.id === "require-evidence")
    expect(structural).toMatchObject({
      family: "structural",
      dispositions: ["block", "rewrite"],
      on_abstain: "pass-counted",
    })
    const semantic = result.pack.rules.find(rule => rule.id === "scope-creep")
    expect(semantic).toMatchObject({
      family: "semantic",
      fires: {
        min: 2,
        signals: ["form.scope", "form.evidence"],
      },
    })

    expect(result.pack.patterns).toHaveLength(2)
    const evidence = result.pack.patterns.find(file => file.name === "evidence")
    expect(evidence?.patterns).toEqual(["missing-test", "untested-change"])

    expect(result.pack.cases).toHaveLength(4)
    expect(result.pack.cases.map(file => file.path)).toEqual([
      "cases/broad-scope.json",
      "cases/clean-change.yaml",
      "cases/intended-scope-broadening.yaml",
      "cases/missing-evidence.yaml",
    ])
    expect(new TextDecoder().decode(result.pack.cases[1]?.bytes)).toContain("id: clean-change")
    expect(result.digest).toMatch(/^[0-9a-f]{64}$/)
  })

  it("loads a pattern directive and uses it in computeSignals end to end", async () => {
    const dir = await writePack(
      `id: directive-pack
version: 1.0.0
rules: []
patterns: ./patterns
`,
      { "patterns/quote.txt": "#! ignore-quotes: true\ndelegate\n" },
    )
    const result = await loadPack(dir)
    if (!result.ok) throw new Error(result.errors.join("; "))

    expect(result.pack.patterns[0]).toMatchObject({
      name: "quote",
      patterns: ["delegate"],
      directives: ["#! ignore-quotes: true"],
    })
    expect(computeSignals(result.pack, { text: 'He wrote "delegate"' })["form.quote"]).toBe(false)
    expect(computeSignals(result.pack, { text: "delegate" })["form.quote"]).toBe(true)
  })

  it("rejects an unknown pattern directive", async () => {
    const dir = await writePack(
      `id: unknown-directive
version: 1.0.0
rules: []
patterns: ./patterns
`,
      { "patterns/bad.txt": "#! unknown: true\nalpha\n" },
    )
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes("patterns/bad.txt") && error.includes("unknown directive"))).toBe(true)
  })

  it("rejects a pattern directive placed after the first pattern", async () => {
    const dir = await writePack(
      `id: misplaced-directive
version: 1.0.0
rules: []
patterns: ./patterns
`,
      { "patterns/bad.txt": "alpha\n#! ignore-quotes: true\n" },
    )
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(
      result.errors.some(
        error => error.includes("patterns/bad.txt") && error.includes("before the first pattern"),
      ),
    ).toBe(true)
  })

  it("reports a missing declared rule file with its path", async () => {
    const dir = await writePack(`id: missing-rule
version: 1.0.0
rules:
  - ./rules/missing.yaml
`)
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes("rules/missing.yaml"))).toBe(true)
  })

  it("loads maxFpRateUpper95 and rejects a value out of range or not a number", async () => {
    const valid = await writePack(`id: with-fp-ceiling
version: 1.0.0
rules: []
maxFpRateUpper95: 0.25
`)
    const loaded = await loadPack(valid)
    if (!loaded.ok) throw new Error(loaded.errors.join("; "))
    expect(loaded.pack.manifest.maxFpRateUpper95).toBe(0.25)

    for (const bounds of ["0", "1"]) {
      const dir = await writePack(`id: at-bound
version: 1.0.0
rules: []
maxFpRateUpper95: ${bounds}
`)
      const result = await loadPack(dir)
      if (!result.ok) throw new Error(result.errors.join("; "))
      expect(result.pack.manifest.maxFpRateUpper95).toBe(Number(bounds))
    }

    for (const bad of ["-0.1", "1.5", '"0.25"', ".nan"]) {
      const dir = await writePack(`id: bad-fp-ceiling
version: 1.0.0
rules: []
maxFpRateUpper95: ${bad}
`)
      const result = await loadPack(dir)
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(
        result.errors.some(error =>
          error.includes('field "maxFpRateUpper95" must be a number between 0 and 1'),
        ),
      ).toBe(true)
    }
  })

  it("loads a manifest without maxFpRateUpper95", async () => {
    const dir = await writePack(`id: without-fp-ceiling
version: 1.0.0
rules: []
`)
    const result = await loadPack(dir)
    if (!result.ok) throw new Error(result.errors.join("; "))
    expect(result.pack.manifest.maxFpRateUpper95).toBeUndefined()
  })

  it("rejects an unknown manifest field", async () => {
    const dir = await writePack(`id: unknown-manifest
version: 1.0.0
rules: []
extra: true
`)
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes('unknown field "extra"'))).toBe(true)
  })

  it("rejects an unknown rule field", async () => {
    const dir = await writePack(
      `id: unknown-rule
version: 1.0.0
rules:
  - ./rules/one.yaml
`,
      {
        "rules/one.yaml": `id: one
version: 1.0.0
family: structural
when: { field: "ready", eq: true }
extra: true
`,
      },
    )
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes('unknown field "extra"'))).toBe(true)
  })

  it("rejects a non-semver version", async () => {
    const dir = await writePack(`id: bad-version
version: 1.0
rules: []
`)
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes("semver"))).toBe(true)
  })

  it("rejects duplicate rule ids", async () => {
    const dir = await writePack(
      `id: duplicate-rule
version: 1.0.0
rules:
  - ./rules/*.yaml
`,
      {
        "rules/a.yaml": `id: same-id
version: 1.0.0
family: structural
when: { field: "ready", eq: true }
`,
        "rules/b.yaml": `id: same-id
version: 1.0.0
family: semantic
`,
      },
    )
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes('duplicate rule id "same-id"'))).toBe(true)
  })

  it("rejects a digest mismatch", async () => {
    const dir = await writePack(`id: bad-digest
version: 1.0.0
rules: []
digest: deadbeef
`)
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes("digest mismatch"))).toBe(true)
  })

  it("reports all detected errors together", async () => {
    const dir = await writePack(`id: two-errors
version: 1.0.0
rules:
  - ./rules/missing.yaml
extra: true
`)
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors).toHaveLength(2)
    expect(result.errors.some(error => error.includes('unknown field "extra"'))).toBe(true)
    expect(result.errors.some(error => error.includes("rules/missing.yaml"))).toBe(true)
  })

  it("normalizes trailing slashes in loaded paths and digest input", async () => {
    const files = {
      "rules/one.yaml": `id: one
version: 1.0.0
family: structural
when: { field: "ready", eq: true }
`,
      "patterns/sample.txt": "alpha\n",
      "cases/one.yaml": "name: one\n",
    }
    const slashDir = await writePack(
      `id: trailing-slash
version: 1.0.0
rules:
  - ./rules/one.yaml
patterns: ./patterns/
cases: ./cases/
`,
      files,
    )
    const plainDir = await writePack(
      `id: trailing-slash
version: 1.0.0
rules:
  - ./rules/one.yaml
patterns: ./patterns
cases: ./cases
`,
      files,
    )
    const withSlash = await loadPack(slashDir)
    const withoutSlash = await loadPack(plainDir)
    if (!withSlash.ok) throw new Error(withSlash.errors.join("; "))
    if (!withoutSlash.ok) throw new Error(withoutSlash.errors.join("; "))
    expect(withSlash.pack.patterns[0]?.name).toBe("sample")
    expect(withSlash.pack.cases[0]?.path).toBe("cases/one.yaml")
    expect(withoutSlash.pack.cases[0]?.path).toBe("cases/one.yaml")

    const canonicalDigest = async (dir: string): Promise<string> =>
      rulesDigest([
        { path: "manifest.yaml", bytes: new Uint8Array(await readFile(join(dir, "manifest.yaml"))) },
        {
          path: "rules/one.yaml",
          bytes: new Uint8Array(await readFile(join(dir, "rules", "one.yaml"))),
        },
        {
          path: "patterns/sample.txt",
          bytes: new Uint8Array(await readFile(join(dir, "patterns", "sample.txt"))),
        },
        {
          path: "cases/one.yaml",
          bytes: new Uint8Array(await readFile(join(dir, "cases", "one.yaml"))),
        },
      ])
    expect(withSlash.digest).toBe(await canonicalDigest(slashDir))
    expect(withoutSlash.digest).toBe(await canonicalDigest(plainDir))
  })

  it("rejects a directory path that normalizes to the pack root", async () => {
    const dir = await writePack(`id: dot-directory
version: 1.0.0
rules: []
patterns: ./
`)
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes('patterns: path "./" escapes the pack directory'))).toBe(true)
  })

  it("deduplicates overlapping rule entries", async () => {
    const dir = await writePack(
      `id: overlapping-rules
version: 1.0.0
rules:
  - ./rules/*.yaml
  - ./rules/a.yaml
`,
      {
        "rules/a.yaml": `id: a
version: 1.0.0
family: structural
when: { field: "ready", eq: true }
`,
      },
    )
    const result = await loadPack(dir)
    if (!result.ok) throw new Error(result.errors.join("; "))
    expect(result.pack.rules).toHaveLength(1)
    expect(result.pack.rules[0]?.path).toBe("rules/a.yaml")
  })

  it("hashes a file shared by patterns and cases once", async () => {
    const dir = await writePack(
      `id: shared-directory
version: 1.0.0
rules: []
patterns: ./shared
cases: ./shared
`,
      { "shared/a.txt": "alpha\n" },
    )
    const result = await loadPack(dir)
    if (!result.ok) throw new Error(result.errors.join("; "))
    const manifestBytes = new Uint8Array(await readFile(join(dir, "manifest.yaml")))
    const sharedBytes = new Uint8Array(await readFile(join(dir, "shared", "a.txt")))
    expect(result.digest).toBe(
      rulesDigest([
        { path: "manifest.yaml", bytes: manifestBytes },
        { path: "shared/a.txt", bytes: sharedBytes },
      ]),
    )
  })

  it("reports a glob that matches no files", async () => {
    const dir = await writePack(`id: empty-glob
version: 1.0.0
rules:
  - ./rules/*.yaml
`)
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes('no files matched "./rules/*.yaml"'))).toBe(true)
  })

  it("rejects paths escaping the pack directory", async () => {
    const dir = await writePack(`id: escaping
version: 1.0.0
rules:
  - ../outside.yaml
  - /etc/passwd
patterns: ../patterns
cases: /tmp/cases
`)
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    const joined = result.errors.join("\n")
    expect(joined).toContain('rules: path "../outside.yaml" escapes the pack directory')
    expect(joined).toContain('rules: path "/etc/passwd" must be relative')
    expect(joined).toContain('patterns: path "../patterns" escapes the pack directory')
    expect(joined).toContain('cases: path "/tmp/cases" must be relative')
  })

  it("rejects a symlink that resolves outside the pack directory", async () => {
    const outside = await mkdtemp(join(tmpdir(), "guardpoint-outside-"))
    tempDirs.push(outside)
    const target = join(outside, "rule.yaml")
    await writeFile(
      target,
      `id: escaped
version: 1.0.0
family: structural
when: { field: "ready", eq: true }
`,
      "utf8",
    )
    const dir = await writePack(`id: symlink-escape
version: 1.0.0
rules:
  - ./rules/escape.yaml
`)
    await mkdir(join(dir, "rules"), { recursive: true })
    await symlink(target, join(dir, "rules", "escape.yaml"))
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes("resolves outside the pack directory"))).toBe(true)
  })

  it("allows in-pack paths whose names begin with two dots", async () => {
    const dir = await writePack(
      `id: dot-prefix
version: 1.0.0
rules:
  - ./..foo/rule.yaml
`,
      {
        "..foo/rule.yaml": `id: dot-prefix-rule
version: 1.0.0
family: structural
when: { field: "ready", eq: true }
`,
      },
    )
    const result = await loadPack(dir)
    if (!result.ok) throw new Error(result.errors.join("; "))
    expect(result.pack.rules[0]?.path).toBe("..foo/rule.yaml")
  })

  it("reports invalid YAML in the manifest and rule files", async () => {
    const badManifest = await writePack("id: [unclosed\n")
    const manifestResult = await loadPack(badManifest)
    expect(manifestResult.ok).toBe(false)
    if (!manifestResult.ok) {
      expect(manifestResult.errors.some(error => error.includes("manifest.yaml: invalid YAML"))).toBe(true)
    }

    const badRule = await writePack(
      `id: bad-rule-yaml
version: 1.0.0
rules:
  - ./rules/a.yaml
`,
      { "rules/a.yaml": "id: [unclosed\n" },
    )
    const ruleResult = await loadPack(badRule)
    expect(ruleResult.ok).toBe(false)
    if (!ruleResult.ok) {
      expect(ruleResult.errors.some(error => error.includes("rules/a.yaml: invalid YAML"))).toBe(true)
    }
  })
})
