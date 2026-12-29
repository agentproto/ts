import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { execFileSync } from "node:child_process"
import { scanSourceMap, scanText, scanPackageDir } from "./check-published-paths.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const kinds = text => scanText(text).map(h => h.kind)

test("flags a posix, windows, home and volume path with a real-looking name", () => {
  assert.deepEqual(kinds("// see /Users/mireille/code/app"), ["posix-users"])
  assert.deepEqual(kinds("// see /home/mireille/app"), ["posix-home"])
  assert.deepEqual(kinds("C:\\Users\\mireille\\app"), ["windows-users"])
  assert.deepEqual(kinds("C:\\\\Users\\\\mireille\\\\app"), ["windows-users"]) // JSON-escaped form
  assert.deepEqual(kinds("/Volumes/MireilleDisk/Code"), ["macos-volume"])
})

test("allows generic placeholders", () => {
  for (const ok of ["/Users/me/repo", "/home/user/job.sh", "/Users/<name>/x", "/Users/…", "/home/$USER/x", "C:\\Users\\you\\x", "/Users/Shared/x"]) {
    assert.deepEqual(kinds(ok), [], ok)
  }
})

test("flags the local user name as a path segment, case-insensitively", () => {
  assert.equal(scanText("users/Mireille", { users: ["mireille"] }).length, 1)
  assert.equal(scanText("users/ada", { users: ["mireille"] }).length, 0)
})

test("never echoes the matched name", () => {
  const [h] = scanText("/Users/mireille/x")
  assert.equal(h.shape.includes("mireille"), false)
})

test("source map: absolute entry in sources is rejected", () => {
  const map = JSON.stringify({ version: 3, sources: ["/build/agent/src/a.ts"], sourcesContent: ["x"], mappings: "" })
  assert.deepEqual(scanSourceMap(map).map(h => h.kind), ["absolute-source-entry"])
})

test("source map: path embedded in sourcesContent is rejected", () => {
  const map = JSON.stringify({ version: 3, sources: ["../src/a.ts"], sourcesContent: ["// cwd /Users/mireille/work\n"], mappings: "" })
  assert.deepEqual(scanSourceMap(map).map(h => h.kind), ["posix-users"])
})

test("source map: relative sources and placeholder content pass", () => {
  const map = JSON.stringify({ version: 3, sources: ["../src/a.ts"], sourcesContent: ["// cwd /Users/me/work\n"], mappings: "" })
  assert.deepEqual(scanSourceMap(map), [])
})

function withPackage(files, fn) {
  const dir = mkdtempSync(join(HERE, ".published-paths-test-"))
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), body)
    }
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const pkg = JSON.stringify({ name: "@x/p", version: "1.0.0", files: ["dist"] })

test("package scan: a leaking map inside `files` fails", () => {
  const map = JSON.stringify({ version: 3, sources: ["../src/a.ts"], sourcesContent: ["// /Users/mireille/w"], mappings: "" })
  withPackage({ "package.json": pkg, "dist/a.mjs.map": map }, dir => {
    const r = scanPackageDir(dir)
    assert.equal(r.findings.length, 1)
    assert.equal(r.findings[0].file, join("dist", "a.mjs.map"))
  })
})

test("package scan: a clean package passes, files outside `files` are ignored", () => {
  withPackage({ "package.json": pkg, "dist/a.mjs": "export {}", "src/a.ts": "// /Users/mireille/w" }, dir => {
    assert.deepEqual(scanPackageDir(dir).findings, [])
  })
})

test("CLI exits non-zero on a leak and zero when clean", () => {
  const run = dir => {
    try {
      execFileSync("node", [join(HERE, "check-published-paths.mjs"), "--dir", dir], { stdio: "pipe" })
      return 0
    } catch (e) {
      assert.equal(String(e.stderr).includes("mireille"), false)
      return e.status
    }
  }
  withPackage({ "package.json": pkg, "dist/a.mjs": "// /home/mireille/x" }, dir => assert.equal(run(dir), 1))
  withPackage({ "package.json": pkg, "dist/a.mjs": "// /home/user/x" }, dir => assert.equal(run(dir), 0))
})

test("flags a French mobile number, allows the documented fakes", () => {
  assert.deepEqual(kinds("call +33 6 98 76 54 32"), ["fr-mobile-number"])
  assert.deepEqual(kinds('contactRef: "+33712345670"'), ["fr-mobile-number"])
  assert.deepEqual(kinds("tel 06.98.76.54.32"), ["fr-mobile-number"])
  for (const ok of ["+33600000000", "+33600000002", "+33612345678", "06 12 34 56 78", "+15550100"]) {
    assert.deepEqual(kinds(ok), [], ok)
  }
})

test("flags a long token in a URL, allows short or templated ones, never echoes it", () => {
  const long = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v"
  assert.deepEqual(kinds(`https://x.test/ui#token=${long}`), ["token-in-url"])
  assert.deepEqual(kinds(`https://x.test/mcp?a=1&token=${long}`), ["token-in-url"])
  for (const ok of ["https://x.test/ui#token=<TOKEN>", "http://127.0.0.1/mcp?token=SECRET", "?token=${bearer}", "#token=…"]) {
    assert.deepEqual(kinds(ok), [], ok)
  }
  const [h] = scanText(`#token=${long}`)
  assert.equal(JSON.stringify(h).includes(long), false)
})

test("a volume named SSD or Code is no longer a placeholder", () => {
  assert.deepEqual(kinds("/Volumes/SSD/Code/x"), ["macos-volume"])
  assert.deepEqual(kinds("/Volumes/Code/x"), ["macos-volume"])
})
