import { describe, it, expect } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import { defineApp } from "../define-app.js"
import { loadAppHandle } from "../load-app.js"
import { normalizeManifestFields } from "../manifest-fields.js"
import { moduleRoleAccess, moduleRoleRequired } from "../types.js"

const soloAgent = () =>
  defineAgent({ schema: "agent/v1", id: "solo", description: "Solo agent.", model: "claude-sonnet-5", workflows: [{ ref: "do-it" }] })
const doIt = () =>
  defineWorkflow({
    id: "do-it",
    name: "Do it",
    description: "Does it.",
    version: "0.1.0",
    inputs: {},
    outputs: {},
    steps: [{ id: "s", kind: "tool", tool: "noop" }],
  })

const fail = (msg: string) => new Error(msg)
const declared = { agents: [], workflows: ["do-it"] }

const slot = (over: Record<string, unknown> = {}) => ({
  id: "video-type",
  version: "1.0.0",
  schema: ".agentproto/slots/video-type.schema.json",
  roles: { produce: { kind: "workflow", required: true }, projects: { kind: "tool" , required: false } },
  ...over,
})
const slotsOf = (...s: unknown[]) => normalizeManifestFields({ moduleSlots: s }, declared, fail)

const requires = { requires: { apps: ["@acme/studio"] } }
const exposes = { exposes: { agents: [], workflows: ["do-it"] } }
const binding = (over: Record<string, unknown> = {}) => ({
  app: "@acme/studio",
  slot: "video-type",
  version: "^1",
  descriptor: ".agentproto/video-type.yaml",
  roles: { produce: "do-it" },
  ...over,
})
const bindingsOf = (...b: unknown[]) => normalizeManifestFields({ ...requires, ...exposes, moduleOf: b }, declared, fail)

describe("moduleSlots (rule 19)", () => {
  it("reads a slot and resolves an omitted tool access to read", () => {
    const { moduleSlots } = slotsOf(slot())
    expect(moduleSlots?.[0]?.id).toBe("video-type")
    expect(moduleRoleAccess(moduleSlots![0]!.roles.projects!)).toBe("read")
    expect(moduleRoleAccess({ kind: "tool", access: "write", required: false })).toBe("write")
  })

  it("accepts a role without `required` and resolves it to false", () => {
    const role = slotsOf(slot({ roles: { a: { kind: "tool" } } })).moduleSlots![0]!.roles.a!
    expect(role.required).toBeUndefined()
    expect(moduleRoleRequired(role)).toBe(false)
    expect(moduleRoleRequired({ kind: "workflow", required: true })).toBe(true)
  })

  it("leaves a manifest with neither field unchanged", () => {
    const out = normalizeManifestFields({}, declared, fail)
    expect(out.moduleSlots).toBeUndefined()
    expect(out.moduleOf).toBeUndefined()
  })

  it.each([
    ["an empty list", () => normalizeManifestFields({ moduleSlots: [] }, declared, fail), /moduleSlots' must be an array of one or more/],
    ["a duplicate id", () => slotsOf(slot(), slot()), /duplicate slot id 'video-type'/],
    ["an unknown key", () => slotsOf(slot({ app: "@acme/x" })), /moduleSlots\[0\]\.app' is not a supported slot field/],
    ["a bad id", () => slotsOf(slot({ id: "Video" })), /moduleSlots\[0\]\.id'/],
    ["a version with a suffix", () => slotsOf(slot({ version: "1.0.0-rc1" })), /moduleSlots\[0\]\.version'/],
    ["a version with a leading zero", () => slotsOf(slot({ version: "01.0.0" })), /moduleSlots\[0\]\.version'/],
    ["a schema that is not json", () => slotsOf(slot({ schema: "s/slot.yaml" })), /moduleSlots\[0\]\.schema'/],
    ["a schema with a .. segment", () => slotsOf(slot({ schema: "../slot.json" })), /moduleSlots\[0\]\.schema'/],
    ["an absolute schema", () => slotsOf(slot({ schema: "/etc/slot.json" })), /moduleSlots\[0\]\.schema'/],
    ["a schema with an empty segment", () => slotsOf(slot({ schema: "a//b.json" })), /moduleSlots\[0\]\.schema'/],
    ["no roles", () => slotsOf(slot({ roles: {} })), /moduleSlots\[0\]\.roles' must be an object of one or more/],
    ["a blank role name", () => slotsOf(slot({ roles: { " ": { kind: "tool", required: true } } })), /role name/],
    ["a role name with surrounding whitespace", () => slotsOf(slot({ roles: { " a": { kind: "tool", required: true } } })), /role name/],
    ["a role name over 64 characters", () => slotsOf(slot({ roles: { ["a".repeat(65)]: { kind: "tool", required: true } } })), /role name/],
    ["a role with an unknown key", () => slotsOf(slot({ roles: { a: { kind: "tool", required: true, x: 1 } } })), /roles\.a\.x' is not a supported role field/],
    ["a bad role kind", () => slotsOf(slot({ roles: { a: { kind: "agent", required: true } } })), /roles\.a\.kind'/],
    ["access on a workflow role", () => slotsOf(slot({ roles: { a: { kind: "workflow", access: "read", required: true } } })), /must not be set on a workflow role/],
    ["an approve role", () => slotsOf(slot({ roles: { a: { kind: "tool", access: "approve", required: true } } })), /never delegated to a slot/],
    ["a non-boolean required", () => slotsOf(slot({ roles: { a: { kind: "tool", required: "yes" } } })), /roles\.a\.required' must be a boolean/],
  ])("refuses %s", (_name, run, message) => {
    expect(run).toThrow(message)
  })
})

describe("moduleOf (rule 20)", () => {
  it("reads a binding that names the module's own entry", () => {
    expect(bindingsOf(binding()).moduleOf).toEqual([binding()])
  })

  it.each([
    ["an empty list", () => bindingsOf(), /moduleOf' must be an array of one or more/],
    ["a duplicate (app, slot) pair", () => bindingsOf(binding(), binding()), /duplicate binding for app '@acme\/studio' and slot 'video-type'/],
    ["an unknown key", () => bindingsOf(binding({ extra: 1 })), /moduleOf\[0\]\.extra' is not a supported binding field/],
    ["an app absent from requires.apps", () => bindingsOf(binding({ app: "@acme/other" })), /moduleOf\[0\]\.app' names '@acme\/other'/],
    ["a bad slot id", () => bindingsOf(binding({ slot: "Video_Type" })), /moduleOf\[0\]\.slot'/],
    ["a version that is not a range", () => bindingsOf(binding({ version: ">=1" })), /moduleOf\[0\]\.version' invalid version range/],
    ["a descriptor with a .. segment", () => bindingsOf(binding({ descriptor: "a/../b.yaml" })), /moduleOf\[0\]\.descriptor'/],
    ["an absolute descriptor", () => bindingsOf(binding({ descriptor: "/d.yaml" })), /moduleOf\[0\]\.descriptor'/],
    ["no roles", () => bindingsOf(binding({ roles: {} })), /moduleOf\[0\]\.roles' must be an object of one or more/],
    ["a role naming an entry the app does not expose", () => bindingsOf(binding({ roles: { produce: "nope" } })), /roles\.produce' must be the id of one of this app's own exposes/],
    ["a non-string role value", () => bindingsOf(binding({ roles: { produce: 3 } })), /roles\.produce' must be the id/],
  ])("refuses %s", (_name, run, message) => {
    expect(run).toThrow(message)
  })

  it("refuses an entry that fills two slots", () => {
    const run = () =>
      normalizeManifestFields(
        { requires: { apps: ["@acme/studio", "@acme/reader"] }, ...exposes, moduleOf: [binding(), binding({ app: "@acme/reader" })] },
        declared,
        fail,
      )
    expect(run).toThrow(/entry 'do-it' already fills a role of moduleOf\[0\]/)
  })

  it("is refused by defineApp with its own error type", () => {
    expect(() =>
      defineApp({ agents: [{ agent: soloAgent(), body: "Solo." }], workflows: [doIt()], moduleOf: [binding()] as never }),
    ).toThrow(/moduleOf\[0\]\.app/)
  })
})

describe("module declarations through emit and loadAppHandle", () => {
  async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const d = await mkdtemp(join(tmpdir(), "app-kit-module-slots-"))
    try {
      return await fn(d)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  }
  const files = async (dir: string, ...paths: string[]) => {
    for (const p of paths) {
      await mkdir(join(dir, p, ".."), { recursive: true })
      await writeFile(join(dir, p), "{}")
    }
  }
  const both = () =>
    defineApp({
      id: "@acme/both",
      agents: [{ agent: soloAgent(), body: "Solo." }],
      workflows: [doIt()],
      requires: { apps: ["@acme/studio"] },
      exposes: { agents: [], workflows: ["do-it"] },
      moduleSlots: [slot() as never],
      moduleOf: [binding() as never],
    })

  it("round-trips both fields with a stable key order", async () => {
    await withDir(async dir => {
      const app = both()
      const { appPath } = await app.emit(dir)
      await files(dir, ".agentproto/slots/video-type.schema.json", ".agentproto/video-type.yaml")
      const loaded = await loadAppHandle(dir)
      expect(loaded.moduleSlots).toEqual(app.moduleSlots)
      expect(loaded.moduleOf).toEqual(app.moduleOf)
      const src = await readFile(appPath, "utf8")
      expect(src.indexOf("moduleSlots:")).toBeLessThan(src.indexOf("moduleOf:"))
    })
  })

  it("refuses a bundle missing the slot schema file", async () => {
    await withDir(async dir => {
      await both().emit(dir)
      await files(dir, ".agentproto/video-type.yaml")
      await expect(loadAppHandle(dir)).rejects.toThrow(/moduleSlots\[0\]\.schema' names '.agentproto\/slots\/video-type.schema.json'/)
    })
  })

  it("refuses a bundle missing the descriptor file", async () => {
    await withDir(async dir => {
      await both().emit(dir)
      await files(dir, ".agentproto/slots/video-type.schema.json")
      await expect(loadAppHandle(dir)).rejects.toThrow(/moduleOf\[0\]\.descriptor' names/)
    })
  })

  it("leaves a manifest that declares neither field without either key", async () => {
    await withDir(async dir => {
      const { appPath } = await defineApp({ agents: [{ agent: soloAgent(), body: "Solo." }], workflows: [doIt()] }).emit(dir)
      const src = await readFile(appPath, "utf8")
      expect(src).not.toMatch(/moduleSlots|moduleOf/)
      const loaded = await loadAppHandle(dir)
      expect(loaded.moduleSlots).toBeUndefined()
      expect(loaded.moduleOf).toBeUndefined()
    })
  })
})
