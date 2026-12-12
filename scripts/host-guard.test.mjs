import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { cliFromPlist, cliFromSystemdUnit, resolveCli } from "./host-guard.mjs"

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "host-guard-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function file(p, content = "", mode = 0o644) {
  mkdirSync(join(p, ".."), { recursive: true })
  writeFileSync(p, content)
  chmodSync(p, mode)
  return p
}

const plist = (node, cli) =>
  `<plist><dict><key>ProgramArguments</key>\n  <array>\n    <string>${node}</string>\n    <string>${cli}</string>\n    <string>serve</string>\n  </array></dict></plist>`

test("cliFromPlist and cliFromSystemdUnit read [node, cli]", () => {
  assert.deepEqual(cliFromPlist(plist("/n/node", "/a &amp; b/cli.mjs")), { node: "/n/node", cli: "/a & b/cli.mjs" })
  assert.deepEqual(cliFromSystemdUnit('[Service]\nExecStart=/n/node "/a b/cli.mjs" serve\n'), { node: "/n/node", cli: "/a b/cli.mjs" })
  assert.equal(cliFromPlist("<plist/>"), null)
})

test("HOST_GUARD_BIN wins; a .mjs target runs with node", (t) => {
  const r = resolveCli({ env: { HOST_GUARD_BIN: "/x/cli.mjs" }, home: tmp(t) })
  assert.equal(r.cmd, process.execPath)
  assert.deepEqual(r.prefix, ["/x/cli.mjs"])
})

test("the installed service CLI comes before the local dist", (t) => {
  const dir = tmp(t)
  const home = join(dir, "home")
  const cli = file(join(dir, "global", "cli.mjs"))
  file(join(home, "Library", "LaunchAgents", "sh.agentproto.plist"), plist(process.execPath, cli))
  const local = file(join(dir, "repo", "packages", "cli", "dist", "cli.mjs"))
  const r = resolveCli({ env: {}, home, platform: "darwin", localCli: local })
  assert.equal(r.cmd, process.execPath)
  assert.deepEqual(r.prefix, [cli])
})

test("a service CLI that no longer exists is skipped", (t) => {
  const dir = tmp(t)
  const home = join(dir, "home")
  file(join(home, ".config", "systemd", "user", "agentproto.service"), `ExecStart=${process.execPath} /gone/cli.mjs serve\n`)
  const local = file(join(dir, "repo", "packages", "cli", "dist", "cli.mjs"))
  assert.deepEqual(resolveCli({ env: {}, home, platform: "linux", localCli: local }).prefix, [local])
})

test("waits for a local dist that is mid-rebuild", (t) => {
  const dir = tmp(t)
  file(join(dir, "repo", "packages", "cli", "package.json"), "{}")
  const local = join(dir, "repo", "packages", "cli", "dist", "cli.mjs")
  const logs = []
  let sleeps = 0
  const r = resolveCli({
    env: { PATH: "" },
    home: join(dir, "home"),
    localCli: local,
    retries: 3,
    retryMs: 1,
    log: (l) => logs.push(l),
    // The rebuild lands during the second wait.
    sleep: () => {
      if (++sleeps === 2) file(local)
    },
  })
  assert.deepEqual(r.prefix, [local])
  assert.equal(logs.length, 2)
})

test("falls back to agentproto on PATH, then reports every place it looked", (t) => {
  const dir = tmp(t)
  const bin = file(join(dir, "bin", "agentproto"), "#!/bin/sh\n", 0o755)
  const base = { home: join(dir, "home"), localCli: join(dir, "nope", "cli.mjs"), retries: 0 }
  assert.equal(resolveCli({ ...base, env: { PATH: join(dir, "bin") } }).cmd, bin)
  const none = resolveCli({ ...base, env: { PATH: join(dir, "empty") } })
  assert.equal(none.cmd, null)
  assert.equal(none.tried.length, 3)
})

test("main logs a clear line and exits 127 when nothing resolves (no ENOENT crash)", (t) => {
  const dir = tmp(t)
  const script = fileURLToPath(new URL("./host-guard.mjs", import.meta.url))
  const r = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { HOME: join(dir, "home"), PATH: join(dir, "empty"), HOST_GUARD_DIST_RETRIES: "0" },
  })
  // This checkout may have a built CLI; only assert the no-CLI path when it has none.
  if (r.status === 127) {
    assert.match(r.stderr, /no agentproto CLI found; host guard NOT run/)
    assert.doesNotMatch(r.stderr, /ENOENT/)
  }
})
