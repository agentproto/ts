import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { join } from "node:path"

const sdkRoot = join(process.env.RUNNER_TEMP, "mastracode-probe-sdk")
const require = createRequire(join(sdkRoot, "package.json"))
const { Sandbox } = require("e2b")
const probe = await readFile(new URL("./probe.sh", import.meta.url), "utf8")
const box = await Sandbox.create("agentproto-workstation", { timeoutMs: 410_000 })
const probePath = "/home/user/mastracode-free-probe.sh"

function redact(output) {
  const credential = process.env.OPENROUTER_API_KEY
  return credential ? output.replaceAll(credential, "<redacted>") : output
}

try {
  await box.files.write(probePath, probe)
  let failed = false
  for (const [phase, timeoutMs] of [["setup", 140_000], ["zen", 160_000], ["openrouter", 80_000]]) {
    console.log(`=== ${phase} ===`)
    const result = await box.commands.run(`bash ${probePath} ${phase}`, {
      timeoutMs,
      requestTimeoutMs: timeoutMs + 5000,
      envs: phase === "openrouter" ? { OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY } : {},
    })
    process.stdout.write(redact(result.stdout))
    process.stderr.write(redact(result.stderr))
    if (phase !== "setup" && !result.stdout.split("\n").some((line) => /^PONG[.!]?$/i.test(line.trim()))) {
      console.log(`${phase}: no PONG from MastraCode`)
      failed = true
    }
  }
  if (failed) process.exitCode = 1
} finally {
  await box.kill()
}
