/**
 * The two halves of the codex guard PATH agree: what every session start of the
 * daemon passes (`withSessionCommandGuardEnv`) is what makes the harness hand
 * codex a command PATH with the shims first. Runs the real driver against a
 * stand-in for the codex bridge that only records its env.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { createAgentCliRuntime, defineHarness } from "@agentproto/harness"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { withSessionCommandGuardEnv } from "../../command-guard-shim.js"

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "codex-guard-path-"))
  await mkdir(join(root, "codex-home"))
  await writeFile(join(root, "bridge"), '#!/bin/sh\nprintf "%s" "${CODEX_CONFIG-unset}" > "$OUT"\n', "utf8")
  await chmod(join(root, "bridge"), 0o755)
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("AGENTPROTO_COMMAND_GUARD") || name === "AGENTPROTO_SESSION_ID") vi.stubEnv(name, undefined)
  }
  vi.stubEnv("CODEX_CONFIG", undefined)
  vi.stubEnv("CODEX_HOME", join(root, "codex-home"))
  vi.stubEnv("OUT", join(root, "out"))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function configFor(env: Record<string, string>): Promise<string> {
  const runtime = createAgentCliRuntime(
    defineHarness({
      name: "test-codex",
      id: "codex",
      description: "test double",
      version: "0.1.0",
      bin: join(root, "bridge"),
      install: [{ method: "npm", package: "x" }],
      version_check: { cmd: "true", parse: "(\\d+)", range: ">=0.0.0" },
      sandbox: "./SANDBOX.md",
      protocol: "acp",
      acp: "./codex-acp.ACP.md",
    }),
  )
  // The stand-in speaks no ACP: the start fails once it has written its env.
  await expect(runtime.start({ cwd: root, env })).rejects.toThrow()
  return readFile(join(root, "out"), "utf8")
}

it("a guarded codex session gets the daemon's PATH for its commands; an unguarded one gets no config", async () => {
  const shimDir = join(root, "shims")
  const base = { PATH: ["/opt/tools/bin", "/usr/bin", "/bin", dirname(process.execPath)].join(delimiter) }

  const guarded = await withSessionCommandGuardEnv(base, { shimDir, processEnv: {} })
  expect(guarded.PATH).toBe([shimDir, base.PATH].join(delimiter))
  const config = await configFor(guarded)
  expect(config).not.toBe("unset")
  expect(JSON.parse(config)).toEqual({ shell_environment_policy: { set: { PATH: guarded.PATH } } })

  const off = await withSessionCommandGuardEnv(base, { shimDir, processEnv: { AGENTPROTO_COMMAND_GUARD: "off" } })
  expect(await configFor(off)).toBe("unset")
}, 30_000)
