#!/usr/bin/env node
/**
 * Writes dist/tool-surface.json: every daemon tool with its description, input
 * JSON schema and MCP profiles, read from a real booted gateway. Runs after
 * tsup in the runtime build and fails the build if the gateway does not boot.
 *
 *   pnpm --filter @agentproto/runtime build
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// HOME must be replaced before ANY runtime module loads (some read
// ~/.agentproto at import). bootToolSurface() then does the same for its own
// boot; this guards the import of the bundle itself.
const home = mkdtempSync(join(tmpdir(), "gen-tool-surface-"))
process.env.HOME = home
process.env.AGENTPROTO_HOME = join(home, ".agentproto")

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
let code = 0
try {
  const { bootToolSurface, renderToolSurface, diffToolNames } = await import(pathToFileURL(join(root, "dist", "tool-surface.mjs")).href)
  const surface = await bootToolSurface()
  try {
    const { missing, extra } = diffToolNames(surface.tools)
    if (missing.length || extra.length) {
      throw new Error(`tool surface differs from DAEMON_TOOL_NAMES: missing [${missing.join(", ")}], extra [${extra.join(", ")}]`)
    }
    const out = join(root, "dist", "tool-surface.json")
    writeFileSync(out, renderToolSurface(surface.tools))
    console.log(`wrote ${out} (${surface.tools.length} tools)`)
  } finally {
    await surface.close()
  }
} catch (err) {
  console.error("gen-tool-surface failed:", err)
  code = 1
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
