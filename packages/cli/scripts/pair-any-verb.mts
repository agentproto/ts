/**
 * Drive ANY `agentproto <verb>` — or any raw HTTP request — against the daemon
 * of a paired host, without the verb whitelist `pair exec` enforces.
 *
 * `agentproto pair exec` already does `openPairChannel` + `createLoopbackBridge`,
 * but it hard-refuses every verb except `sessions list` / `sessions start`
 * (see `commands/pair.ts#runExec`). The bridge itself forwards ANY request (see
 * the `util/pair-transport.ts` header), so this driver is that same bridge
 * without the whitelist: it points `AGENTPROTO_DAEMON_URL` at the loopback
 * server and runs the verb as a child process, which then reaches the paired
 * daemon exactly as if it were local.
 *
 * Usage:
 *   pnpm dlx tsx packages/cli/scripts/pair-any-verb.mts <fingerprint|name> \
 *     <verb> [args…] [:: <verb> [args…]]…
 *
 * Groups are separated by `::`, so one channel serves several commands. A group
 * that starts with `POST` or `GET` is a raw request rather than a verb:
 *   <target> POST /sessions '{"prompt":"hi"}'   POST <path> [json body]
 *   <target> GET /health                        GET [path], default /health
 *
 * The pairing must already exist on this machine (`agentproto pair ls`). The
 * `agentproto` binary comes from $AGENTPROTO_CLI when set, else from PATH. The
 * child gets the bridge URL in AGENTPROTO_DAEMON_URL, an empty
 * AGENTPROTO_DAEMON_TOKEN (the bridge injects the daemon's own bearer on the far
 * side) and AGENTPROTO_PAIR_EXEC=1 — the flag `pair exec` sets too, so an
 * explicit `--cwd` stays verbatim instead of being resolved against this
 * machine's working directory.
 *
 * Exit code is that of the last group, and non-zero as soon as a raw request
 * comes back non-2xx.
 *
 * Dev-only: nothing under `src/` imports it, and the package's tsconfig covers
 * `src/**` only, so neither the build nor `check-types` sees it. It needs a
 * runner that maps these `x.js` specifiers onto the `.ts` sources, i.e. tsx —
 * which is not a dependency of this package nor of the workspace root, so the
 * usage above pulls it on demand.
 */
import { spawn } from "node:child_process"
import { findClientPairing } from "../src/util/client-pairings.js"
import { openPairChannel, createLoopbackBridge } from "../src/util/pair-transport.js"

const CLI = process.env.AGENTPROTO_CLI || "agentproto"
const MAX_BODY = 400_000
const USAGE =
  "usage: pair-any-verb.mts <fingerprint|name> <verb> [args…] [:: <verb> [args…]]…\n"

const [target, ...rest] = process.argv.slice(2)
if (!target || target === "-h" || target === "--help") {
  process.stderr.write(USAGE)
  process.exit(2)
}

const groups: string[][] = []
let cur: string[] = []
for (const a of rest) {
  if (a === "::") {
    if (cur.length) groups.push(cur)
    cur = []
  } else {
    cur.push(a)
  }
}
if (cur.length) groups.push(cur)
if (groups.length === 0) {
  process.stderr.write("pair-any-verb: nothing to run\n")
  process.exit(2)
}

const pairing = await findClientPairing(target)
if (!pairing) {
  process.stderr.write(
    `pair-any-verb: no client-side pairing "${target}". Run \`agentproto pair ls\`.\n`,
  )
  process.exit(2)
}

let channel: Awaited<ReturnType<typeof openPairChannel>>
let bridge: Awaited<ReturnType<typeof createLoopbackBridge>>
try {
  channel = await openPairChannel(pairing)
  bridge = await createLoopbackBridge(channel.client)
} catch (err) {
  // Same shape as `pair exec`: one line, not an unhandled-rejection stack.
  process.stderr.write(
    `pair-any-verb: ${err instanceof Error ? err.message : String(err)}\n`,
  )
  process.exit(1)
}

const env = {
  ...process.env,
  AGENTPROTO_DAEMON_URL: bridge.url,
  AGENTPROTO_DAEMON_TOKEN: "",
  AGENTPROTO_PAIR_EXEC: "1",
}

let code = 0
let rawFailed = false
try {
  for (const args of groups) {
    const [method, path, body] = args
    if (method === "POST" || method === "GET") {
      // Reject trailing tokens instead of silently dropping them.
      if (args.length > (method === "POST" ? 3 : 2)) {
        process.stderr.write(
          `pair-any-verb: ${method} takes a path${
            method === "POST" ? " and an optional JSON body" : ""
          }, nothing else\n`,
        )
        process.exit(2)
      }
      const route = path ?? "/health"
      process.stderr.write(`\n$ ${method} ${route}\n`)
      const res = await fetch(`${bridge.url}${route}`, {
        method,
        ...(method === "POST"
          ? { headers: { "content-type": "application/json" }, body: body ?? "{}" }
          : {}),
      })
      process.stdout.write(`${res.status}\n${(await res.text()).slice(0, MAX_BODY)}\n`)
      rawFailed = rawFailed || !res.ok
      code = res.ok ? 0 : 1
      process.stderr.write(`[exit ${code}]\n`)
      continue
    }
    process.stderr.write(`\n$ agentproto ${args.join(" ")}\n`)
    code = await new Promise<number>(resolve => {
      const child = spawn(CLI, args, { stdio: "inherit", env })
      child.once("exit", c => resolve(c ?? 1))
      child.once("error", () => resolve(1))
    })
    process.stderr.write(`[exit ${code}]\n`)
  }
} finally {
  await bridge.close().catch(() => {})
  await channel.close().catch(() => {})
}
// Let buffered stdout drain: a raw response can be up to MAX_BODY.
process.exitCode = rawFailed ? 1 : code
