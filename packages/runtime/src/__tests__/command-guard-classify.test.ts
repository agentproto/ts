/**
 * Unit tests for the command guard classifier and the shared memory parsers.
 * The shim embeds the same functions (see command-guard-shim.test.ts for the
 * end-to-end runs).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { join } from "node:path"

import { commandGuardClassifier } from "../command-guard/classify.js"
import { HOST_MEM_PRESSURE_LIMITS, hostMemoryParsers } from "../command-guard/memory-probe.js"
import { parseSwapUsage } from "../host/load.js"

const c = commandGuardClassifier(fs, path)
const NO_REPO = tmpdir()
const kind = (name: string, ...argv: string[]): string => c.classify(name, argv, NO_REPO).kind

describe("heavy packages", () => {
  const heavy = (...argv: string[]) => c.classify("pnpm", argv, NO_REPO, { heavyPackages: ["@acme/big"] })

  it.each([
    [["--filter=@acme/big", "check-types"], "check-types"],
    [["-F", "@acme/big", "run", "typecheck"], "typecheck"],
    [["--filter", "@acme/big", "exec", "tsc", "--noEmit"], "tsc"],
    [["--filter", "@acme/big", "tsc", "-p", "."], "tsc"],
    [["--filter=@acme/small", "--filter=@acme/big", "check-types"], "check-types"],
  ])("a filtered type check of a heavy package is heavy: %j", (argv, expected) => {
    expect(heavy(...argv)).toMatchObject({ kind: expected })
    expect(heavy(...argv).broad).toBeUndefined()
  })

  it.each([
    [["--filter=@acme/small", "check-types"]],
    [["--filter=@acme/big", "test"]],
    [["--filter=@acme/big", "build"]],
    [["--filter=./packages/big", "check-types"]],
    [["--filter=@acme/big", "exec", "tsc", "--watch"]],
    [["--filter=@acme/big", "check-types", "--watch"]],
    [["--filter=@acme/big", "check-types", "-w"]],
    [["--filter=@acme/big", "check-types", "--watch=true"]],
    [["--filter=@acme/big", "exec", "tsc", "src/a.ts"]],
  ])("anything else stays targeted: %j", argv => {
    expect(heavy(...argv).kind).toBe("targeted")
  })

  it("no list: every filtered type check stays targeted", () => {
    expect(kind("pnpm", "--filter=@acme/big", "check-types")).toBe("targeted")
  })

  it("is not broad from a workspace root", () => {
    const ws = mkdtempSync(join(tmpdir(), "cg-heavy-"))
    try {
      writeFileSync(join(ws, "pnpm-workspace.yaml"), "packages: []\n")
      const r = c.classify("pnpm", ["--filter=@acme/big", "check-types"], ws, { heavyPackages: ["@acme/big"] })
      expect(r).toEqual({ kind: "check-types", verb: "check-types" })
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })
})

describe("commandGuardClassifier", () => {
  it.each([
    ["pnpm", ["build"], "build"],
    ["pnpm", ["install"], "install"],
    ["pnpm", ["-r", "--filter", "x", "test"], "test"],
    ["pnpm", ["--filter=./packages/**", "check-types"], "check-types"],
    ["pnpm", ["turbo", "run", "build"], "turbo"],
    ["pnpm", ["exec", "tsc", "-p", "."], "tsc"],
    ["pnpm", ["dlx", "tsup"], "build"],
    ["npm", ["exec", "--", "vitest", "run"], "test"],
    ["npx", ["--yes", "turbo@2", "run", "test"], "turbo"],
    ["turbo", ["run", "build", "--concurrency", "4"], "turbo"],
    ["turbo", ["build", "--affected"], "turbo"],
    ["tsup", ["--format", "esm"], "build"],
    ["tsc", [], "tsc"],
    ["tsc", ["--build", "tsconfig.json"], "tsc"],
    ["vitest", [], "test"],
    ["vitest", ["run", "--reporter", "dot"], "test"],
    ["pnpm", ["typecheck"], "typecheck"],
    ["pnpm", ["run", "type-check"], "type-check"],
  ])("%s %j is heavy (%s)", (name, argv, expected) => {
    expect(kind(name, ...argv)).toBe(expected)
  })

  it.each([
    ["pnpm", ["--filter", "@acme/x", "build"]],
    ["pnpm", ["--filter", "x", "turbo", "run", "build"]],
    ["pnpm", ["test", "src/a.test.ts"]],
    ["turbo", ["run", "build", "-F", "@acme/x"]],
    ["tsc", ["src/a.ts", "src/b.ts"]],
    ["vitest", ["run", "src/a.test.ts"]],
    ["vitest", ["related", "src/a.ts"]],
    ["vitest", ["run", "--project", "unit"]],
  ])("%s %j is targeted", (name, argv) => {
    expect(kind(name, ...argv)).toBe("targeted")
  })

  it.each([
    ["pnpm", ["lint"]],
    ["pnpm", ["--version"]],
    ["npx", ["prettier", "--check", "."]],
    ["turbo", ["run", "lint"]],
    ["turbo", ["--version"]],
    ["tsup", ["--watch"]],
    ["tsc", ["--watch"]],
    ["vitest", ["watch"]],
    ["vitest", ["--help"]],
  ])("%s %j is not judged", (name, argv) => {
    expect(kind(name, ...argv)).toBe("none")
  })

  it("does not judge a bare vitest in an interactive terminal (watch by default), but does judge vitest run", () => {
    expect(c.classify("vitest", [], NO_REPO, { watchDefault: true }).kind).toBe("none")
    expect(c.classify("vitest", ["run"], NO_REPO, { watchDefault: true }).kind).toBe("test")
    expect(c.classify("vitest", [], NO_REPO).kind).toBe("test")
  })

  it("scopes turbo to the package when run below the repo root", () => {
    const root = mkdtempSync(join(tmpdir(), "cg-classify-"))
    try {
      mkdirSync(join(root, "packages", "x"), { recursive: true })
      writeFileSync(join(root, "turbo.json"), "{}")
      expect(c.classify("turbo", ["run", "build"], join(root, "packages", "x")).kind).toBe("targeted")
      expect(c.classify("turbo", ["run", "build"], root).kind).toBe("turbo")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("references nothing outside its own body (the shim embeds its source)", () => {
    const standalone = new Function(`return (${commandGuardClassifier.toString()})`)() as typeof commandGuardClassifier
    expect(standalone(fs, path).classify("tsc", ["-p", "."], NO_REPO).kind).toBe("tsc")
  })
})

describe("broad (workspace-wide) commands", () => {
  let ws: string
  let pkg: string
  const at = (cwd: string, name: string, ...argv: string[]) => c.classify(name, argv, cwd)

  beforeAll(() => {
    ws = mkdtempSync(join(tmpdir(), "cg-ws-"))
    writeFileSync(join(ws, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
    writeFileSync(join(ws, "turbo.json"), "{}")
    pkg = join(ws, "packages", "a")
    mkdirSync(pkg, { recursive: true })
    // A package-level turbo config extends the root: it does not make a root.
    writeFileSync(join(pkg, "turbo.json"), '{ "extends": ["//"], "tasks": {} }')
  })
  afterAll(() => rmSync(ws, { recursive: true, force: true }))

  it.each([
    ["pnpm", ["build"]],
    ["pnpm", ["run", "test"]],
    ["pnpm", ["check-types"]],
    ["pnpm", ["turbo", "run", "build"]],
    ["turbo", ["run", "build", "test"]],
    ["npm", ["run", "build"]],
  ])("%s %j at the workspace root is broad", (name, argv) => {
    const r = at(ws, name, ...argv)
    expect(c.isHeavy(r)).toBe(true)
    expect(r.broad).toBe(true)
  })

  it("-C / --dir / --prefix move the cwd the command is judged from", () => {
    // A subdirectory that is not a workspace root is not broad.
    expect(at(ws, "pnpm", "-C", "packages/a", "build").broad).toBeFalsy()
    expect(at(ws, "npm", "--prefix", "packages/a", "run", "build").broad).toBeFalsy()
    expect(at(ws, "pnpm", "--dir", "packages/a", "test").broad).toBeFalsy()
    // Paths that resolve to the workspace root are broad, however they are written.
    expect(at(ws, "pnpm", "-C", ".", "build").broad).toBe(true)
    expect(at(pkg, "pnpm", "-C", "..", "build").broad).toBeFalsy() // packages/, not the root
    expect(at(pkg, "pnpm", "-C", "../..", "build").broad).toBe(true)
    expect(at(ws, "pnpm", "-C", "packages/..", "build").broad).toBe(true)
    expect(at(pkg, "pnpm", "--prefix", ws, "run", "build").broad).toBe(true)
  })

  it("the --flag=<path> forms move the cwd too", () => {
    expect(at(pkg, "pnpm", "--dir=" + ws, "build").broad).toBe(true)
    expect(at(pkg, "pnpm", "--dir=../..", "build").broad).toBe(true)
    expect(at(pkg, "npm", "--prefix=" + ws, "run", "build").broad).toBe(true)
    expect(at(ws, "pnpm", "--prefix=packages/..", "build").broad).toBe(true)
    expect(at(pkg, "pnpm", "--cwd=../..", "build").broad).toBe(true)
    expect(at(pkg, "pnpm", "-C=../..", "build").broad).toBe(true)
    expect(at(ws, "pnpm", "--dir=packages/a", "build").broad).toBeFalsy()
    // The last flag wins, each resolved against the starting cwd.
    expect(at(ws, "pnpm", "--dir=packages/a", "--dir=.", "build").broad).toBe(true)
    expect(at(ws, "pnpm", "-C", ".", "--dir=packages/a", "build").broad).toBeFalsy()
  })

  it("a package.json workspaces root is broad too", () => {
    const npmWs = mkdtempSync(join(tmpdir(), "cg-npmws-"))
    try {
      writeFileSync(join(npmWs, "package.json"), '{ "workspaces": ["packages/*"] }')
      expect(at(npmWs, "npm", "run", "build").broad).toBe(true)
    } finally {
      rmSync(npmWs, { recursive: true, force: true })
    }
  })

  it("a JSONC root turbo.json (comments, BOM) still marks the root", () => {
    const jsonc = mkdtempSync(join(tmpdir(), "cg-jsonc-"))
    try {
      writeFileSync(join(jsonc, "turbo.json"), '\uFEFF// root\n{ "tasks": { "build": {}, }, }\n')
      expect(at(jsonc, "turbo", "run", "build").broad).toBe(true)
    } finally {
      rmSync(jsonc, { recursive: true, force: true })
    }
  })

  it("-r is broad from anywhere", () => {
    expect(at(pkg, "pnpm", "-r", "build").broad).toBe(true)
  })

  it.each([
    ["pnpm", ["build"], "build"],
    ["pnpm", ["install"], "install"],
    ["tsc", ["-p", "."], "tsc"],
  ])("%s %j in a package dir is heavy, not broad", (name, argv, kind) => {
    const r = at(pkg, name, ...argv)
    expect(r.kind).toBe(kind)
    expect(r.broad).toBeUndefined()
  })

  it("turbo in a package with its own extending turbo.json stays targeted", () => {
    expect(at(pkg, "turbo", "run", "build").kind).toBe("targeted")
  })

  it("install at the root is heavy, never broad", () => {
    const r = at(ws, "pnpm", "install")
    expect(r.kind).toBe("install")
    expect(r.broad).toBeUndefined()
  })

  it.each([
    ["turbo", ["run", "build", "--filter=@acme/cli^..."]],
    ["turbo", ["run", "build", "--filter", "@acme/cli..."]],
    ["pnpm", ["turbo", "run", "build", "--filter=...@acme/cli"]],
    ["pnpm", ["--filter", "@acme/cli...", "build"]],
  ])("%s %j (graph filter) is heavy, not broad, from a package dir too", (name, argv) => {
    for (const cwd of [ws, pkg]) {
      const r = at(cwd, name, ...argv)
      expect(c.isHeavy(r)).toBe(true)
      expect(r.broad).toBeUndefined()
    }
  })

  it.each([
    ["pnpm", ["--filter", "@acme/a", "build"]],
    ["pnpm", ["test", "src/a.test.ts"]],
    ["turbo", ["run", "build", "--filter=@acme/a"]],
  ])("%s %j at the root stays targeted", (name, argv) => {
    expect(at(ws, name, ...argv).kind).toBe("targeted")
  })
})

describe("hostMemoryParsers", () => {
  const p = hostMemoryParsers()

  it("parses sysctl vm.swapusage with or without its key prefix", () => {
    const bare = "total = 7168.00M  used = 6144.00M  free = 1024.00M  (encrypted)"
    expect(p.swapUsage(bare)).toEqual({ totalBytes: 7168 * 1024 ** 2, usedBytes: 6144 * 1024 ** 2 })
    expect(p.swapUsage(`vm.swapusage: ${bare}`)).toEqual(p.swapUsage(bare))
    expect(parseSwapUsage(bare)?.percent).toBe(85.7)
  })

  it("parses memory_pressure free percentage", () => {
    expect(p.memoryPressureFreePercent("The system has 17179869184 (1048576 pages with a page size of 16384).\n\nSystem-wide memory free percentage: 41%\n")).toBe(41)
    expect(p.memoryPressureFreePercent("System-wide memory free percentage: 3.5%")).toBe(3.5)
    expect(p.memoryPressureFreePercent("no percentage here")).toBeUndefined()
  })

  it("parses vm_stat available pages", () => {
    const text = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               10.",
      "Pages inactive:                           20.",
      "Pages speculative:                         5.",
      "Pages purgeable:                           5.",
    ].join("\n")
    expect(p.vmStatAvailable(text)).toBe(40 * 16384)
  })

  it("parses /proc/meminfo", () => {
    const text = "MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 300 kB\nCached: 50 kB\nSwapTotal: 200 kB\nSwapFree: 50 kB\n"
    expect(p.meminfo(text)).toMatchObject({ totalBytes: 1000 * 1024, availableBytes: 300 * 1024, swapTotalBytes: 200 * 1024, swapUsedBytes: 150 * 1024 })
  })

  it("calls memory exhausted on Linux only when swap and RAM are both past the limits", () => {
    expect(p.memoryExhausted(96, 3, HOST_MEM_PRESSURE_LIMITS)).toBe(true)
    expect(p.memoryExhausted(96, 40, HOST_MEM_PRESSURE_LIMITS)).toBe(false)
    expect(p.memoryExhausted(50, 3, HOST_MEM_PRESSURE_LIMITS)).toBe(false)
    expect(p.memoryExhausted(50, 3, HOST_MEM_PRESSURE_LIMITS, "linux")).toBe(false)
  })

  it("calls memory exhausted on macOS from free memory alone, ignoring swap", () => {
    expect(p.memoryExhausted(91, 41, HOST_MEM_PRESSURE_LIMITS, "darwin")).toBe(false)
    expect(p.memoryExhausted(96, 40, HOST_MEM_PRESSURE_LIMITS, "darwin")).toBe(false)
    expect(p.memoryExhausted(20, 3, HOST_MEM_PRESSURE_LIMITS, "darwin")).toBe(true)
    expect(p.memoryExhausted(96, 5, HOST_MEM_PRESSURE_LIMITS, "darwin")).toBe(true)
    expect(p.memoryExhausted(null, 3, HOST_MEM_PRESSURE_LIMITS, "darwin")).toBe(true)
    expect(p.memoryExhausted(null, 3, HOST_MEM_PRESSURE_LIMITS, "linux")).toBe(false)
  })

  it("references nothing outside its own body (the shim embeds its source)", () => {
    const standalone = new Function(`return (${hostMemoryParsers.toString()})`)() as typeof hostMemoryParsers
    expect(standalone().sizeToBytes("2G")).toBe(2 * 1024 ** 3)
  })
})
