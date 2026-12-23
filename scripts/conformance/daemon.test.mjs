import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { startDaemon } from "./daemon.mjs"

// Healthy at once, but runtime.json is first empty, then complete: what a
// reader sees when it lands in the middle of the daemon's own write. /mcp
// always refuses, so the boot fails after the token was read.
const FAKE_CLI = `
import { mkdirSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
const arg = (name) => process.argv[process.argv.indexOf(name) + 1]
const meta = arg("--workspace") + "/.agentproto/runtime.json"
mkdirSync(arg("--workspace") + "/.agentproto", { recursive: true })
writeFileSync(arg("--workspace") + "/pid", String(process.pid))
writeFileSync(meta, "")
let completed = false
createServer((req, res) => {
  if (req.url === "/health") {
    res.end("ok")
    if (!completed) {
      completed = true
      setTimeout(() => {
        writeFileSync(meta, JSON.stringify({ token: "t" }))
        writeFileSync(arg("--workspace") + "/completed", "")
      }, 700)
    }
    return
  }
  res.statusCode = 500
  res.end()
}).listen(Number(arg("--port")), "127.0.0.1")
`

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test("startDaemon waits for a complete runtime.json and stops the daemon when the boot fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "conformance-daemon-"))
  const workspace = join(root, "ws")
  let pid
  try {
    const cli = join(root, "cli.mjs")
    await writeFile(cli, FAKE_CLI)
    const error = await startDaemon({ cli, home: join(root, "home"), workspace, env: { PATH: process.env.PATH } }).then(
      () => null,
      (e) => e,
    )
    pid = Number(await readFile(join(workspace, "pid"), "utf8"))
    assert.ok(error, "the fake daemon refuses /mcp, so the boot must fail")
    assert.ok(!(error instanceof SyntaxError), `read a half-written runtime.json: ${error.message}`)
    await readFile(join(workspace, "completed"))
    assert.equal(alive(pid), false, "the daemon outlived its failed boot")
  } finally {
    if (pid && alive(pid)) process.kill(pid, "SIGKILL")
    await rm(root, { recursive: true, force: true })
  }
})
