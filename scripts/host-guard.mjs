#!/usr/bin/env node
/**
 * host-guard — thin cron wrapper around `agentproto host guard`.
 *
 * There is exactly ONE implementation of the guard policy:
 * `packages/cli/src/commands/host-guard.ts`. This script only locates the CLI
 * and forwards its argv, so a cron line can keep pointing here while the
 * behaviour (reap instead of kill, CRIT floor, work-in-flight/child-alive
 * refusals) stays in one tested place.
 *
 * Cron (every 5 min, escalating from WARN; the crontab line is written with
 * a step expression, kept out of this comment because the sequence star-slash
 * would close it): the guard remembers the last
 * level, so a frequent schedule only escalates when the level changes (see
 * `--escalate-on`, `--renotify-after` in `agentproto host guard --help`):
 *   <every-5-min> node /path/to/agentproto/scripts/host-guard.mjs --escalate-on warn --agent claude-code >> ~/.agentproto/host-guard.cron.log 2>&1
 * A slower every-20-min schedule with the default `--escalate-on crit` works too.
 *
 * Which CLI runs, first hit wins (a cron PATH is minimal, and this checkout's
 * `dist/` disappears for the length of every rebuild, so the stable CLIs come
 * first):
 *   1. `HOST_GUARD_BIN` (an `agentproto` binary, or a `.mjs`/`.js` CLI file
 *      run with this node);
 *   2. the CLI the installed daemon service runs (the launchd plist's or the
 *      systemd unit's `[node, cli.mjs, serve, ...]`);
 *   3. this checkout's `packages/cli/dist/cli.mjs`; when the checkout has a
 *      CLI package but the file is missing (a rebuild in progress), wait and
 *      re-check a few times before moving on;
 *   4. `agentproto` on PATH.
 * When nothing resolves it logs one line naming every place it looked and
 * exits 127, instead of a bare `spawnSync agentproto ENOENT`.
 *
 * Env:
 *   HOST_GUARD_BIN   see 1. above
 *   HOST_GUARD_DIST_RETRIES / HOST_GUARD_DIST_RETRY_MS   rebuild wait
 *                    (default 6 x 5000 ms)
 *   HOST_GUARD_AGENT / HOST_GUARD_NOTIFY_SESSION are forwarded by the CLI
 *                    itself (same env names).
 */

import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, "..")
export const LOCAL_CLI = join(REPO_ROOT, "packages", "cli", "dist", "cli.mjs")

const DEFAULT_DIST_RETRIES = 6
const DEFAULT_DIST_RETRY_MS = 5000

function isFile(p) {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** A CLI file runs with node; anything else is executed directly. */
function invocation(target, nodePath = process.execPath) {
  return /\.(c|m)?js$/.test(target) ? { cmd: nodePath, prefix: [target] } : { cmd: target, prefix: [] }
}

/** `[node, cli.mjs]` from a launchd plist's ProgramArguments, else null. */
export function cliFromPlist(xml) {
  const m = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml)
  if (!m) return null
  const args = [...m[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((x) =>
    x[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&"),
  )
  return args.length >= 2 ? { node: args[0], cli: args[1] } : null
}

/** `[node, cli.mjs]` from a systemd unit's `ExecStart=`, else null. */
export function cliFromSystemdUnit(text) {
  const m = /^ExecStart=(.*)$/m.exec(text)
  if (!m) return null
  const words = []
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g
  let w
  while ((w = re.exec(m[1])) !== null && words.length < 2) {
    words.push(w[1] !== undefined ? w[1].replace(/\\(.)/g, "$1").replace(/%%/g, "%") : w[2])
  }
  return words.length >= 2 ? { node: words[0], cli: words[1] } : null
}

/** The CLI the installed daemon service runs, if any and if it exists. */
export function serviceCli({ home = homedir(), platform = process.platform } = {}) {
  const sources =
    platform === "darwin"
      ? [[join(home, "Library", "LaunchAgents", "sh.agentproto.plist"), cliFromPlist]]
      : platform === "linux"
        ? [[join(home, ".config", "systemd", "user", "agentproto.service"), cliFromSystemdUnit]]
        : []
  for (const [file, parse] of sources) {
    let text
    try {
      text = readFileSync(file, "utf8")
    } catch {
      continue
    }
    const found = parse(text)
    if (found && isFile(found.cli) && isFile(found.node)) return { ...found, source: file }
  }
  return null
}

/** `name` on `pathEnv`, else null. */
export function onPath(name, pathEnv = process.env.PATH ?? "") {
  for (const dir of pathEnv.split(delimiter)) {
    if (dir && isFile(join(dir, name))) return join(dir, name)
  }
  return null
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Resolve the CLI to run. Returns `{ cmd, prefix, source }`, or
 * `{ cmd: null, tried }` when nothing resolves.
 */
export function resolveCli({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  localCli = LOCAL_CLI,
  retries = Number.parseInt(env.HOST_GUARD_DIST_RETRIES ?? "", 10),
  retryMs = Number.parseInt(env.HOST_GUARD_DIST_RETRY_MS ?? "", 10),
  sleep = sleepMs,
  log = () => {},
} = {}) {
  const tried = []
  if (env.HOST_GUARD_BIN) return { ...invocation(env.HOST_GUARD_BIN), source: "HOST_GUARD_BIN" }

  const service = serviceCli({ home, platform })
  if (service) return { cmd: service.node, prefix: [service.cli], source: service.source }
  tried.push("the installed daemon service")

  // A checkout with a CLI package but no dist is mid-rebuild (tsup cleans
  // dist first): give it a moment instead of giving up on it.
  const cliPackage = join(dirname(dirname(localCli)), "package.json")
  const n = existsSync(cliPackage) ? (Number.isInteger(retries) && retries >= 0 ? retries : DEFAULT_DIST_RETRIES) : 0
  const wait = Number.isInteger(retryMs) && retryMs >= 0 ? retryMs : DEFAULT_DIST_RETRY_MS
  for (let i = 0; ; i++) {
    if (isFile(localCli)) return { ...invocation(localCli), source: localCli }
    if (i >= n) break
    log(`host-guard: ${localCli} missing (rebuild in progress?), retry ${i + 1}/${n} in ${wait} ms`)
    sleep(wait)
  }
  tried.push(localCli)

  const fromPath = onPath("agentproto", env.PATH ?? "")
  if (fromPath) return { cmd: fromPath, prefix: [], source: "PATH" }
  tried.push(`agentproto on PATH (${env.PATH ?? ""})`)
  return { cmd: null, tried }
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const cli = resolveCli({ env, log: (line) => process.stderr.write(line + "\n") })
  if (!cli.cmd) {
    process.stderr.write(
      `host-guard: no agentproto CLI found; host guard NOT run. Tried: ${cli.tried.join("; ")}. ` +
        "Set HOST_GUARD_BIN to an agentproto binary or cli.mjs.\n",
    )
    return 127
  }
  const res = spawnSync(cli.cmd, [...cli.prefix, "host", "guard", ...argv], { stdio: "inherit", env })
  if (res.error) {
    process.stderr.write(`host-guard: cannot run ${cli.cmd} (from ${cli.source}): ${res.error.message}\n`)
    return 1
  }
  return res.status ?? 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main()
}
