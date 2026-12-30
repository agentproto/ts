import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { IMPORTED_MCPS_PATH } from "../../mcp/imports.js"

/** Declares the imports a test calls: the proxy refuses a name no import has. Call it once the home is set. */
export function seedImports(...aliases: Array<string | { alias: string; id: string }>): void {
  const imports = aliases.map(a => (typeof a === "string" ? { alias: a, id: `test:${a}` } : a)).map(({ alias, id }) => ({
    id,
    alias,
    addedAt: "",
    snapshot: { id, name: alias, source: "workspace", scope: "cli", type: "stdio", command: "unused" },
  }))
  mkdirSync(dirname(IMPORTED_MCPS_PATH()), { recursive: true })
  writeFileSync(IMPORTED_MCPS_PATH(), JSON.stringify({ version: 1, imports }))
}
