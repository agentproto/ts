import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  installDaemonLogRotation,
  rotateRedirectedLog,
} from "../commands/_log-rotation.js"

const dirs: string[] = []
const fds: number[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentproto-log-rotation-"))
  dirs.push(dir)
  return dir
}

function openAppend(path: string): number {
  const fd = openSync(path, "a")
  fds.push(fd)
  return fd
}

afterEach(() => {
  for (const fd of fds.splice(0)) {
    try {
      closeSync(fd)
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("rotateRedirectedLog", () => {
  it("truncates in place and the next append lands at offset 0 while path.1 holds the old bytes", async () => {
    const dir = tempDir()
    const logPath = join(dir, "daemon.log")
    const fd = openAppend(logPath)
    const old = `${"x".repeat(200)}\n`
    writeSync(fd, old)

    const rotated = await rotateRedirectedLog({
      path: logPath,
      maxBytes: 64,
      stdoutFd: fd,
    })

    expect(rotated).toBe(true)
    expect(readFileSync(logPath, "utf8")).toBe("")
    expect(readFileSync(`${logPath}.1`, "utf8")).toBe(old)

    const next = "next line\n"
    writeSync(fd, next)
    expect(statSync(logPath).size).toBe(next.length)
    expect(readFileSync(logPath, "utf8")).toBe(next)
  })

  it("shifts existing generations and never creates a fourth when keep is 3", async () => {
    const dir = tempDir()
    const logPath = join(dir, "daemon.log")
    writeFileSync(`${logPath}.1`, "one")
    writeFileSync(`${logPath}.2`, "two")
    writeFileSync(`${logPath}.3`, "three")
    const fd = openAppend(logPath)
    const old = `${"y".repeat(500)}\n`
    writeSync(fd, old)

    const rotated = await rotateRedirectedLog({
      path: logPath,
      maxBytes: 100,
      stdoutFd: fd,
    })

    expect(rotated).toBe(true)
    expect(readFileSync(`${logPath}.1`, "utf8")).toBe(old)
    expect(readFileSync(`${logPath}.2`, "utf8")).toBe("one")
    expect(readFileSync(`${logPath}.3`, "utf8")).toBe("two")
    expect(existsSync(`${logPath}.4`)).toBe(false)
    expect(readFileSync(logPath, "utf8")).toBe("")
  })

  it("does nothing when stdout is another file", async () => {
    const dir = tempDir()
    const logPath = join(dir, "daemon.log")
    const otherPath = join(dir, "other.log")
    const logFd = openAppend(logPath)
    const otherFd = openAppend(otherPath)
    const old = `${"z".repeat(300)}\n`
    writeSync(logFd, old)

    const rotated = await rotateRedirectedLog({
      path: logPath,
      maxBytes: 64,
      stdoutFd: otherFd,
    })

    expect(rotated).toBe(false)
    expect(readFileSync(logPath, "utf8")).toBe(old)
    expect(existsSync(`${logPath}.1`)).toBe(false)
  })

  it("does nothing when stdout is not a regular file", async () => {
    const dir = tempDir()
    const logPath = join(dir, "daemon.log")
    const fd = openAppend(logPath)
    const old = `${"w".repeat(300)}\n`
    writeSync(fd, old)

    const rotated = await rotateRedirectedLog({
      path: logPath,
      maxBytes: 64,
      stdoutFd: fd,
      fstat: async () => ({ dev: 1, ino: 1, size: 0, isFile: () => false }),
    })

    expect(rotated).toBe(false)
    expect(readFileSync(logPath, "utf8")).toBe(old)
    expect(existsSync(`${logPath}.1`)).toBe(false)
  })

  it("does nothing while the log is at or under the limit", async () => {
    const dir = tempDir()
    const logPath = join(dir, "daemon.log")
    const fd = openAppend(logPath)
    const content = "small\n"
    writeSync(fd, content)

    const rotated = await rotateRedirectedLog({
      path: logPath,
      maxBytes: content.length,
      stdoutFd: fd,
    })

    expect(rotated).toBe(false)
    expect(readFileSync(logPath, "utf8")).toBe(content)
    expect(existsSync(`${logPath}.1`)).toBe(false)
  })

  it("installDaemonLogRotation rotates once at boot and returns an unref'ed timer", async () => {
    const dir = tempDir()
    const logPath = join(dir, "daemon.log")
    const fd = openAppend(logPath)
    writeSync(fd, `${"q".repeat(300)}\n`)

    const timer = await installDaemonLogRotation({
      path: logPath,
      maxBytes: 64,
      stdoutFd: fd,
      intervalMs: 60_000,
    })
    try {
      expect(readFileSync(logPath, "utf8")).toBe("")
      expect(existsSync(`${logPath}.1`)).toBe(true)
      expect(timer.hasRef()).toBe(false)
    } finally {
      clearInterval(timer)
    }
  })
})
