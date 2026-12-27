import { describe, it, expect } from "vitest"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import { defineApp } from "../define-app.js"
import { loadAppHandle } from "../load-app.js"
import { packApp } from "../pack.js"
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

  it("keeps a slot role named __proto__ as an own key, through defineApp, emit and load, and inherits nothing", async () => {
    await withDir(async dir => {
      const roles = JSON.parse('{"__proto__":{"kind":"tool","required":true},"produce":{"kind":"workflow"}}')
      const app = defineApp({
        id: "@acme/host", agents: [{ agent: soloAgent(), body: "Solo." }], workflows: [doIt()],
        moduleSlots: [slot({ roles }) as never],
      })
      const own = (r: object) => Object.keys(r)
      expect(own(app.moduleSlots![0]!.roles)).toEqual(["__proto__", "produce"])
      expect(Object.getPrototypeOf(app.moduleSlots![0]!.roles)).toBe(Object.prototype)
      expect(({} as Record<string, unknown>).kind).toBeUndefined()
      await app.emit(dir)
      await files(dir, ".agentproto/slots/video-type.schema.json")
      const loaded = await loadAppHandle(dir)
      expect(own(loaded.moduleSlots![0]!.roles)).toEqual(["__proto__", "produce"])
      expect(Object.getOwnPropertyDescriptor(loaded.moduleSlots![0]!.roles, "__proto__")?.value).toEqual({ kind: "tool", required: true })
    })
  })

  it("keeps a moduleOf role named __proto__ as an own key, through defineApp, emit and load", async () => {
    await withDir(async dir => {
      const roles = JSON.parse('{"__proto__":"do-it"}')
      const app = defineApp({
        id: "@acme/mod", agents: [{ agent: soloAgent(), body: "Solo." }], workflows: [doIt()],
        requires: { apps: ["@acme/studio"] }, exposes: { agents: [], workflows: ["do-it"] },
        moduleOf: [binding({ roles }) as never],
      })
      expect(Object.keys(app.moduleOf![0]!.roles)).toEqual(["__proto__"])
      await app.emit(dir)
      await files(dir, ".agentproto/video-type.yaml")
      const loaded = await loadAppHandle(dir)
      expect(Object.keys(loaded.moduleOf![0]!.roles)).toEqual(["__proto__"])
      expect(Object.getOwnPropertyDescriptor(loaded.moduleOf![0]!.roles, "__proto__")?.value).toBe("do-it")
    })
  })

  describe("confinement and packaging of the declared files", () => {
    const emitBoth = async (dir: string) => { await both().emit(dir) }

    it("refuses a descriptor that is a symlink to a file outside the bundle", async () => {
      await withDir(async dir => {
        await withDir(async outside => {
          await emitBoth(dir)
          await files(dir, ".agentproto/slots/video-type.schema.json")
          await writeFile(join(outside, "d.yaml"), "x: 1\n")
          await symlink(join(outside, "d.yaml"), join(dir, ".agentproto", "video-type.yaml"))
          await expect(loadAppHandle(dir)).rejects.toThrow(/moduleOf\[0\]\.descriptor' names '.agentproto\/video-type.yaml', which resolves outside the app bundle/)
        })
      })
    })

    it("refuses a slot schema that is a symlink out of the bundle", async () => {
      await withDir(async dir => {
        await withDir(async outside => {
          await emitBoth(dir)
          await files(dir, ".agentproto/video-type.yaml")
          await writeFile(join(outside, "s.json"), "{}")
          await mkdir(join(dir, ".agentproto", "slots"), { recursive: true })
          await symlink(join(outside, "s.json"), join(dir, ".agentproto", "slots", "video-type.schema.json"))
          await expect(loadAppHandle(dir)).rejects.toThrow(/moduleSlots\[0\]\.schema' names .*resolves outside the app bundle/)
        })
      })
    })

    it("accepts a symlink whose target stays inside the bundle", async () => {
      await withDir(async dir => {
        await emitBoth(dir)
        await files(dir, ".agentproto/slots/video-type.schema.json", "shared/d.yaml")
        await symlink(join(dir, "shared", "d.yaml"), join(dir, ".agentproto", "video-type.yaml"))
        expect((await loadAppHandle(dir)).moduleOf).toHaveLength(1)
      })
    })

    it("packApp refuses a package.exclude that drops a declared schema or descriptor", async () => {
      await withDir(async dir => {
        await emitBoth(dir)
        await files(dir, ".agentproto/slots/video-type.schema.json", ".agentproto/video-type.yaml")
        const md = join(dir, ".agentproto", "APP.md")
        const src = await readFile(md, "utf8")
        await writeFile(md, src.replace(/^---\n/, '---\npackage:\n  exclude:\n    - ".agentproto/slots/**"\n'))
        await expect(packApp({ appDir: dir, out: join(dir, "x.agentapp") })).rejects.toMatchObject({
          code: "invalid-data", message: expect.stringContaining("excluded from the package"),
        })
        await writeFile(md, src)
        await expect(packApp({ appDir: dir, out: join(dir, "y.agentapp") })).resolves.toBeDefined()
      })
    })
  })

  describe("a hand-written APP.md goes through the frontmatter validation of the loader", () => {
    const write = async (dir: string, extra: string) => {
      await defineApp({ id: "@acme/hand", agents: [{ agent: soloAgent(), body: "Solo." }], workflows: [doIt()] }).emit(dir)
      const md = join(dir, ".agentproto", "APP.md")
      await writeFile(md, (await readFile(md, "utf8")).replace(/^---\n/, `---\n${extra}\n`))
    }
    const slotYaml = ["moduleSlots:", "  - id: video-type", "    version: 1.0.0", "    schema: .agentproto/s.json", "    roles: { a: { kind: tool } }"]
    const modYaml = ["requires: { apps: ['@acme/studio'] }", "exposes: { agents: [], workflows: [do-it] }", "moduleOf:", "  - app: '@acme/studio'", "    slot: video-type", "    descriptor: .agentproto/d.yaml", "    roles: { produce: do-it }"]

    it.each<[string, string[], RegExp]>([
      ["an unknown slot key", [...slotYaml, "    app: '@acme/x'"], /frontmatter 'moduleSlots\[0\]\.app' is not a supported slot field/],
      ["a duplicate slot id", [...slotYaml, ...slotYaml.slice(1)], /duplicate slot id 'video-type'/],
      ["an unknown binding key", [...modYaml, "    extra: 1"], /frontmatter 'moduleOf\[0\]\.extra' is not a supported binding field/],
      ["a duplicate (app, slot) pair", [...modYaml, ...modYaml.slice(3)], /duplicate binding for app '@acme\/studio' and slot 'video-type'/],
      ["a role that targets nothing", modYaml.map(l => l.replace("produce: do-it", "produce: ghost")), /roles\.produce' must be the id of one of this app's own exposes/],
    ])("%s", async (_n, lines, message) => {
      await withDir(async dir => {
        await write(dir, lines.join("\n"))
        await expect(loadAppHandle(dir)).rejects.toThrow(message)
        await expect(loadAppHandle(dir)).rejects.toMatchObject({ name: "AppLoadError" })
      })
    })
  })
})
