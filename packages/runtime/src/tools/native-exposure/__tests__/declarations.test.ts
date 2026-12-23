/**
 * Every native tool is either declared (`../declarations.ts`) or listed in
 * `../frozen-undeclared.json`, never both. The list can only shrink: a new
 * tool must be declared, not added to the list.
 */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { READ_ONLY_NATIVE_TOOLS } from "../../../permissions/default-action-declarations.js"
import { DAEMON_TOOL_NAMES } from "../../daemon-tool-names.generated.js"
import { NATIVE_TOOL_DECLARATIONS } from "../declarations.js"

const frozen = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "frozen-undeclared.json"), "utf8"),
) as { maxEntries: number; names: string[] }

const real = new Set<string>(DAEMON_TOOL_NAMES)
const declared = new Set(NATIVE_TOOL_DECLARATIONS.map(d => d.name))
const HOW =
  "Declare the tool in packages/runtime/src/tools/native-exposure/declarations.ts " +
  "(name, access, optional exceptions). Do not add it to frozen-undeclared.json: that list can only shrink."

describe("native tool declarations", () => {
  it("declares each tool once, only real tools", () => {
    expect(declared.size).toBe(NATIVE_TOOL_DECLARATIONS.length)
    expect([...declared].filter(n => !real.has(n))).toEqual([])
  })

  it("gives every exception a non-empty reason", () => {
    for (const d of NATIVE_TOOL_DECLARATIONS) {
      for (const [surface, reason] of Object.entries(d.exceptions ?? {})) {
        expect(reason?.trim(), `${d.name}.${surface}`).toBeTruthy()
      }
    }
  })

  it("covers every daemon tool exactly once between declarations and the frozen list", () => {
    const listed = new Set(frozen.names)
    expect(listed.size, "frozen-undeclared.json has a duplicate name").toBe(frozen.names.length)
    expect(frozen.names.filter(n => !real.has(n)), "frozen list names that are not real tools").toEqual([])
    expect(frozen.names.filter(n => declared.has(n)), "declared AND listed: delete it from the list").toEqual([])
    const missing = DAEMON_TOOL_NAMES.filter(n => !declared.has(n) && !listed.has(n))
    expect(missing, `Native tool(s) without a declaration. ${HOW}`).toEqual([])
  })

  it("keeps the frozen list from growing", () => {
    expect(
      frozen.names.length,
      frozen.names.length > frozen.maxEntries
        ? `The frozen list grew. ${HOW}`
        : `The frozen list shrank: lower maxEntries to ${frozen.names.length} in frozen-undeclared.json.`,
    ).toBe(frozen.maxEntries)
  })

  // cron_runs only reads the ledger but was never added to the action gate's
  // hand-kept list; classifying it changes the gate, which is out of scope here.
  const NOT_YET_IN_ACTION_GATE_LIST = new Set(["cron_runs"])

  it("agrees with READ_ONLY_NATIVE_TOOLS on access: read", () => {
    const readOnly = new Set(READ_ONLY_NATIVE_TOOLS)
    for (const d of NATIVE_TOOL_DECLARATIONS) {
      if (NOT_YET_IN_ACTION_GATE_LIST.has(d.name)) {
        expect(readOnly.has(d.name), `${d.name} is now in the list: drop it from the exemption`).toBe(false)
      } else {
        expect(readOnly.has(d.name), d.name).toBe(d.access === "read")
      }
    }
  })
})
