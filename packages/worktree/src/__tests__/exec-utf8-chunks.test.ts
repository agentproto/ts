/**
 * A child's output arrives in chunks cut at arbitrary bytes. A multi-byte
 * character split across two chunks must come out whole: file lists from
 * `git ls-files -z` feed guards that would otherwise look up a garbled name
 * and conclude that the file is gone.
 */
import { afterEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { execArgv, execGit, execShell } from "../exec.js"

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
})

/** Writes every byte of `text` as its own chunk, spaced so the pipe cannot join them. */
const byteByByte = (stream: "stdout" | "stderr", text: string): string =>
  `const b = Buffer.from(${JSON.stringify(text)}); let i = 0;
   const next = () => { if (i < b.length) process.${stream}.write(b.subarray(i, ++i), () => setTimeout(next, 15)) }; next()`

const NAME = "é€😀.txt"

describe("child output decoding", () => {
  it.each(["stdout", "stderr"] as const)("execArgv keeps a multi-byte name split across %s chunks", async (stream) => {
    const chunks: string[] = []
    const res = await execArgv(process.execPath, ["-e", byteByByte(stream, NAME)], tmpdir(), {
      onOutput: (text, from) => {
        if (from === stream) chunks.push(text)
      },
    })
    expect(res.exitCode).toBe(0)
    expect(res[stream]).toBe(NAME)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join("")).toBe(NAME)
  })

  it.skipIf(process.platform === "win32")("execShell keeps it too", async () => {
    const res = await execShell(`'${process.execPath}' -e "$SCRIPT"`, tmpdir(), {
      env: { SCRIPT: byteByByte("stdout", NAME) },
    })
    expect(res).toMatchObject({ exitCode: 0, stdout: NAME })
  })

  it("still reports a truncated character at the end of the output", async () => {
    const res = await execArgv(process.execPath, ["-e", "process.stdout.write(Buffer.from([0x61, 0xc3]))"], tmpdir())
    expect(res.stdout).toBe("a\uFFFD")
  })

  it("git ls-files -z returns every name of a listing larger than a pipe buffer", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "exec-utf8-")))
    cleanup.push(dir)
    await execGit(dir, ["init", "-q"])
    // 3-byte characters and a varying ASCII prefix: chunk limits fall inside characters.
    const names = Array.from({ length: 1500 }, (_, i) => `d/${i}-${"語".repeat(60)}.txt`)
    await mkdir(join(dir, "d"))
    for (let i = 0; i < names.length; i += 100) {
      await Promise.all(names.slice(i, i + 100).map((n) => writeFile(join(dir, n), "")))
    }
    const res = await execGit(dir, ["ls-files", "-z", "--others"])
    expect(res.stdout.split("\0").filter((n) => n.includes("\uFFFD"))).toEqual([])
    expect(res.stdout.split("\0").filter(Boolean).sort()).toEqual([...names].sort())
  })
})
