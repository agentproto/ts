import { spawn, execFileSync, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export interface Daemon {
  stateDir: string
  listen: string
  proc: ChildProcess
  stop(): Promise<void>
  log(): string
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Starts the real daemon binary in a fresh state dir under TMPDIR. */
export async function startDaemon(bin: string, extraArgs: string[] = []): Promise<Daemon> {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "sbl-"))
  const stateDir = path.join(root, "state")
  const pass = path.join(root, "pass")
  fs.writeFileSync(pass, "test-passphrase-not-a-real-secret\n", { mode: 0o600 })
  execFileSync(bin, ["init", "--state", stateDir, "--passphrase-file", pass], { stdio: "pipe" })
  const proc = spawn(bin, ["serve", "--state", stateDir, "--listen", "127.0.0.1:0", "--unknown", "closed", "--passphrase-file", pass, ...extraArgs], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  let out = ""
  proc.stdout!.on("data", (d) => (out += d))
  proc.stderr!.on("data", (d) => (out += d))
  for (let i = 0; i < 100 && !fs.existsSync(path.join(stateDir, "serve.json")); i++) await sleep(50)
  for (let i = 0; i < 100 && !fs.existsSync(path.join(stateDir, "agent.sock")); i++) await sleep(50)
  const listen = (JSON.parse(fs.readFileSync(path.join(stateDir, "serve.json"), "utf8")) as { listen: string }).listen
  return {
    stateDir,
    listen,
    proc,
    log: () => out,
    async stop() {
      proc.kill("SIGTERM")
      await new Promise((r) => (proc.exitCode !== null ? r(null) : proc.once("exit", () => r(null))))
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}
