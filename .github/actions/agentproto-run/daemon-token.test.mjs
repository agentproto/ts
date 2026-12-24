import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { pickDaemonToken, registryDirFor } from "./daemon-token.mjs"

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "agp-driver-token-"))
  const registryDir = join(root, "home", ".agentproto", "daemons")
  const runtimeJsonPath = join(root, "ws", ".agentproto", "runtime.json")
  mkdirSync(registryDir, { recursive: true })
  mkdirSync(join(root, "ws", ".agentproto"), { recursive: true })
  const write = (path, meta) => writeFileSync(path, JSON.stringify(meta))
  return { root, registryDir, runtimeJsonPath, write, done: () => rmSync(root, { recursive: true, force: true }) }
}
const alive = pid => pid === 1
const common = t => ({ port: 18790, registryDir: t.registryDir, runtimeJsonPath: t.runtimeJsonPath, isPidAlive: alive })

test("a stale entry of a killed daemon is not read; the good entry written later is", async () => {
  const t = setup()
  try {
    t.write(join(t.registryDir, "18790.json"), { port: 18790, pid: 99, token: "old-daemon" })
    assert.equal(await pickDaemonToken(common(t)), null)
    t.write(join(t.registryDir, "18790.json"), { port: 18790, pid: 1, token: "new-daemon" })
    assert.equal(await pickDaemonToken(common(t)), "new-daemon")
  } finally {
    t.done()
  }
})

test("a runtime.json alone (an older daemon) still gives its token; without a token, or with a dead pid, it does not", async () => {
  const t = setup()
  try {
    t.write(t.runtimeJsonPath, { port: 18790, pid: 1, token: "ws-token" })
    assert.equal(await pickDaemonToken(common(t)), "ws-token")
    t.write(t.runtimeJsonPath, { port: 18790, pid: 1 })
    assert.equal(await pickDaemonToken(common(t)), null)
    t.write(t.runtimeJsonPath, { port: 18790, pid: 99, token: "stale" })
    assert.equal(await pickDaemonToken(common(t)), null)
  } finally {
    t.done()
  }
})

test("nothing at all, or an entry that names another port: no token", async () => {
  const t = setup()
  try {
    assert.equal(await pickDaemonToken(common(t)), null)
    t.write(join(t.registryDir, "18790.json"), { port: 18791, pid: 1, token: "misfiled" })
    assert.equal(await pickDaemonToken(common(t)), null)
  } finally {
    t.done()
  }
})

test("the entry is preferred over the workspace file", async () => {
  const t = setup()
  try {
    t.write(join(t.registryDir, "18790.json"), { port: 18790, pid: 1, token: "entry" })
    t.write(t.runtimeJsonPath, { port: 18790, pid: 1, token: "workspace" })
    assert.equal(await pickDaemonToken(common(t)), "entry")
  } finally {
    t.done()
  }
})

test("the registry directory follows the daemon's environment, not the driver's", () => {
  assert.equal(registryDirFor({ AGENTPROTO_HOME: "/x/own", HOME: "/h" }), "/x/own/daemons")
  assert.equal(registryDirFor({ HOME: "/h" }), "/h/.agentproto/daemons")
  assert.equal(registryDirFor({ AGENTPROTO_HOME: "  ", HOME: "/h" }), "/h/.agentproto/daemons")
})

test("with the pid of the process that was started, an entry of another pid is not read even if that pid is alive", async () => {
  const t = setup()
  try {
    t.write(join(t.registryDir, "18790.json"), { port: 18790, pid: 1, token: "older-daemon-same-pid-reused" })
    assert.equal(await pickDaemonToken({ ...common(t), isPidAlive: () => true, expectedPid: 7 }), null)
    t.write(join(t.registryDir, "18790.json"), { port: 18790, pid: 7, token: "started-daemon" })
    assert.equal(await pickDaemonToken({ ...common(t), isPidAlive: () => true, expectedPid: 7 }), "started-daemon")
  } finally {
    t.done()
  }
})
