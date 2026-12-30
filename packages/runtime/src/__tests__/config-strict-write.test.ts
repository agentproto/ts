/** The runtime's own writers (`config_set`, the tool-mode tools) and `loadConfigStrict` against a `config.json` that cannot be read. Throwaway AGENTPROTO_HOME only. */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { configSet } from "../config/config-tools.js"
import { CONFIG_VERSION, ConfigUnreadableError, loadConfigStrict, saveConfig, updateConfig } from "../config/config.js"
import { loadConfigStrictWithRaw } from "../config/config-strict.js"
import { createRuntimeEvents } from "../events.js"
import { toolModesSet } from "../tool-mode/mcp-tools.js"
import { applyAccountSlotPrefer, applyAccountSlotSwap } from "../accounts/slots.js"

let home: string
const prev = process.env["AGENTPROTO_HOME"]
const file = () => join(home, "config.json")

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agp-strict-rt-"))
  process.env["AGENTPROTO_HOME"] = home
})
afterEach(() => {
  if (prev === undefined) delete process.env["AGENTPROTO_HOME"]
  else process.env["AGENTPROTO_HOME"] = prev
  rmSync(home, { recursive: true, force: true })
})

const BROKEN = ['{ "daemon": { "port": 1234 ', "[1, 2]", "null", '"text"', "", '{"access":{"doors":{"telegram":"registry"}},"access":{}}']

describe("loadConfigStrict", () => {
  it("reads a good file, treats an absent one as {}, and throws on anything that exists but is not a JSON object", async () => {
    expect(await loadConfigStrict()).toEqual({})
    writeFileSync(file(), '{ "titler": { "model": "x" } }')
    expect(await loadConfigStrict()).toMatchObject({ titler: { model: "x" } })
    for (const content of BROKEN) {
      writeFileSync(file(), content)
      await expect(loadConfigStrict(), content).rejects.toBeInstanceOf(ConfigUnreadableError)
    }
    rmSync(file())
    mkdirSync(file()) // a directory where the file should be: unreadable, not absent
    await expect(loadConfigStrict()).rejects.toBeInstanceOf(ConfigUnreadableError)
  })
})

describe("a key written twice beside an access section", () => {
  it.each([
    ['{"access":{"doors":{"telegram":"registry"}},"access":{}}'],
    ['{"access":{"doors":{"telegram":"registry"}},"access":null}'],
    ['{"access":{},"daemon":{"port":1,"port":2}}'],
  ])("stops the strict read, unless the reader judges it itself: %s", async content => {
    const file = join(home, "config.json")
    writeFileSync(file, content)
    await expect(loadConfigStrict(file)).rejects.toThrow(/names a key twice/)
    await expect(loadConfigStrictWithRaw(file)).rejects.toThrow(/names a key twice/)
    await expect(loadConfigStrictWithRaw(file, { allowDuplicateKeys: true })).resolves.toMatchObject({ raw: content })
  })

  it("leaves a file with no access section as readable as before", async () => {
    const file = join(home, "config.json")
    writeFileSync(file, '{"daemon":{"port":1,"port":2}}')
    await expect(loadConfigStrict(file)).resolves.toEqual({ daemon: { port: 2 } })
  })

  it("can refuse duplicates even without an access section on both read and update", async () => {
    const raw = '{"daemon":{"port":1,"port":2}}'
    writeFileSync(file(), raw)
    await expect(loadConfigStrict(file(), { rejectDuplicateKeys: true })).rejects.toThrow(/names a key twice/)
    await expect(updateConfig(() => { throw new Error("mutation should not run") }, {
      path: file(), rejectDuplicateKeys: true,
    })).rejects.toThrow(/names a key twice/)
    expect(readFileSync(file(), "utf8")).toBe(raw)
  })
})

describe("preserveVersion", () => {
  it("keeps a supplied version or its absence when requested, stamps by default", async () => {
    await saveConfig({ version: 17 }, file(), { preserveVersion: true })
    expect(await loadConfigStrict()).toEqual({ version: 17 })
    await updateConfig(current => ({ config: { ...current, daemon: { port: 4321 } }, value: undefined }), { preserveVersion: true })
    expect(await loadConfigStrict()).toEqual({ version: 17, daemon: { port: 4321 } })
    await saveConfig({}, file(), { preserveVersion: true })
    await updateConfig(current => ({ config: { ...current, daemon: { port: 4321 } }, value: undefined }), { preserveVersion: true })
    expect(await loadConfigStrict()).toEqual({ daemon: { port: 4321 } })
    await saveConfig({ version: 17 }, file())
    expect(await loadConfigStrict()).toEqual({ version: CONFIG_VERSION })
  })
})

describe("the runtime writers", () => {
  for (const content of BROKEN) {
    it(`config_set and tool_modes_set leave ${JSON.stringify(content.slice(0, 20))} untouched`, async () => {
      writeFileSync(file(), content)
      const events = createRuntimeEvents()
      const set = await configSet({ key: "titler.model", value: "foo" }, { configPath: () => file(), bootConfig: {}, events })
      expect(set).toMatchObject({ ok: false })
      // A structured refusal, like `config_set`: the promise resolves, it does not reject.
      const modes = await toolModesSet({ target: "app:crm/send_mail", mode: "approve" }, {})
      expect(modes).toMatchObject({ ok: false, error: "invalid_config" })
      expect((modes as { message: string }).message).toMatch(/nothing was written/)
      expect(readFileSync(file(), "utf8")).toBe(content)
    })
  }
})

describe("the account slot writers read strictly", () => {
  for (const content of BROKEN) {
    it(`swap and prefer report ${JSON.stringify(content.slice(0, 20))} as unreadable (not as a slot that changed) and leave it untouched`, async () => {
      writeFileSync(file(), content)
      await expect(applyAccountSlotSwap({} as never, file())).rejects.toBeInstanceOf(ConfigUnreadableError)
      await expect(applyAccountSlotPrefer({} as never, file())).rejects.toBeInstanceOf(ConfigUnreadableError)
      expect(readFileSync(file(), "utf8")).toBe(content)
    })
  }
})
