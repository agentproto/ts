/**
 * The real `openInBrowserChecked`, in a Node process of its own with a fake launcher first on the PATH (never a browser). A process whose only
 * pending work is the opener must stay alive until the answer is known: the in-process tests inject the opener and cannot see that.
 */
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import ts from "typescript"

const posix = process.platform !== "win32"
let dir: string
let modulePath: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "open-browser-checked-"))
  const source = readFileSync(fileURLToPath(new URL("../lib/open-browser-checked.ts", import.meta.url)), "utf8")
  modulePath = join(dir, "open.mjs")
  writeFileSync(modulePath, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A launcher directory with `open` and `xdg-open` that run `body`. */
function launcher(name: string, body: string | undefined): string {
  const bin = join(dir, name)
  mkdirSync(bin, { recursive: true })
  if (body !== undefined) {
    for (const opener of ["open", "xdg-open"]) {
      const file = join(bin, opener)
      writeFileSync(file, `#!/bin/sh\n${body}\n`)
      chmodSync(file, 0o755)
    }
  }
  return bin
}

function run(bin: string, waitMs: number): { status: number | null; stdout: string } {
  const script = `import { openInBrowserChecked } from ${JSON.stringify(modulePath)}\nconst ok = await openInBrowserChecked("http://127.0.0.1:1/x#code=y", ${waitMs})\nconsole.log("answer:" + ok)\n`
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: `${bin}:/bin:/usr/bin` }, encoding: "utf8", timeout: 20_000 })
  return { status: res.status, stdout: res.stdout }
}

describe.skipIf(!posix)("openInBrowserChecked, for real", () => {
  it("says true when the opener exits 0 and false when it exits 1, and the process finishes with its answer", () => {
    // The opener lives long enough for the event loop to have nothing else to do while it is awaited.
    expect(run(launcher("ok", "sleep 1; exit 0"), 5_000)).toEqual({ status: 0, stdout: "answer:true\n" })
    expect(run(launcher("fails", "sleep 1; exit 1"), 5_000)).toEqual({ status: 0, stdout: "answer:false\n" })
  })

  it("says false when there is no opener at all", () => {
    expect(run(launcher("none", undefined), 5_000)).toEqual({ status: 0, stdout: "answer:false\n" })
  })

  it("says true for an opener that stays up past the wait, and does not hold the process open", () => {
    const pidFile = join(dir, "stay.pid")
    const a = run(launcher("stays", `echo $$ > ${pidFile}; exec sleep 30`), 400)
    try {
      expect(a).toEqual({ status: 0, stdout: "answer:true\n" })
    } finally {
      if (existsSync(pidFile)) { try { process.kill(Number(readFileSync(pidFile, "utf8").trim())) } catch { /* already gone */ } }
    }
  })
})
