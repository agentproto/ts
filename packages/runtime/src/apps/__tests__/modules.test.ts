/**
 * AIP-53 module slots: the host's checks (`evaluateBinding`), `app_modules` (`readAppModules`) and the role call
 * (`resolveModuleRole`, `performModuleRoleCall`). Made-up apps; the slot schema and the descriptor are real files.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AppExposedTool, AppModuleBinding, AppModuleSlot } from "@agentproto/app"
import { createAppRegistry, type AppRegistry, type InstalledApp } from "../registry.js"
import { evaluateBinding } from "../modules/binding.js"
import { readAppModules } from "../modules/read.js"
import { performModuleRoleCall, resolveModuleRole, type ModuleCallPorts } from "../modules/call.js"
import type { WorkflowRunner } from "../../orchestration/workflow-runner.js"

const HOST = "@acme/studio"
const MODULE = "@acme/promo-videos"
const OTHER_HOST = "@acme/reader"

const tool = (id: string, access: AppExposedTool["access"]): AppExposedTool => ({ id, access, description: `Tool ${id}.` })

const SLOT: AppModuleSlot = {
  id: "video-type",
  version: "1.2.0",
  schema: ".agentproto/slots/video-type.schema.json",
  roles: {
    projects: { kind: "tool", access: "read", required: true },
    project: { kind: "tool" },
    revise: { kind: "tool", access: "write" },
    produce: { kind: "workflow" },
  },
}
const BINDING: AppModuleBinding = {
  app: HOST,
  slot: "video-type",
  version: "^1",
  descriptor: ".agentproto/video-type.yaml",
  roles: { projects: "promo.projects", produce: "make-video" },
}

describe("module slots on the host side", () => {
  let hostDir: string
  let moduleDir: string
  let registry: AppRegistry

  const writeFiles = async () => {
    await mkdir(join(hostDir, ".agentproto", "slots"), { recursive: true })
    await writeFile(
      join(hostDir, SLOT.schema),
      JSON.stringify({ type: "object", required: ["label"], properties: { label: { type: "string", minLength: 1 } } }),
    )
    await mkdir(join(moduleDir, ".agentproto"), { recursive: true })
    await writeFile(join(moduleDir, BINDING.descriptor), "label: Promo\n")
  }

  const install = (over: { slot?: Partial<AppModuleSlot>; binding?: Partial<AppModuleBinding>; module?: Partial<InstalledApp>; host?: Partial<InstalledApp> } = {}) => {
    registry.upsertApp({
      appId: HOST, dir: hostDir, agents: [], workflows: [], unvalidatedAgentTools: [],
      moduleSlots: [{ ...SLOT, ...over.slot }],
      ...over.host,
    })
    registry.upsertApp({
      appId: MODULE, dir: moduleDir, agents: [], workflows: [{ id: "make-video", path: join(moduleDir, "make.md") }], unvalidatedAgentTools: [],
      requires: [HOST],
      exposes: {
        prefix: "promo",
        agents: [],
        workflows: ["make-video"],
        tools: [tool("promo.projects", "read"), tool("promo.project", "read"), tool("promo.revise", "write"), tool("promo.sign", "approve")],
      },
      moduleOf: [{ ...BINDING, ...over.binding }],
      ...over.module,
    })
  }

  const state = () => evaluateBinding(registry, registry.getApp(MODULE)!, registry.getApp(MODULE)!.moduleOf![0]!)

  beforeEach(async () => {
    hostDir = await mkdtemp(join(tmpdir(), "mod-host-"))
    moduleDir = await mkdtemp(join(tmpdir(), "mod-module-"))
    registry = createAppRegistry({ persist: false })
    await writeFiles()
  })
  afterEach(async () => {
    await rm(hostDir, { recursive: true, force: true })
    await rm(moduleDir, { recursive: true, force: true })
  })

  describe("the checks (rules 1 to 6)", () => {
    it("binds a module that holds every check, and resolves each role to its entry", async () => {
      install()
      const s = await state()
      expect(s.bound).toBe(true)
      if (!s.bound) return
      expect([...s.roles.keys()]).toEqual(["projects", "produce"])
      expect(s.roles.get("produce")).toEqual({ kind: "workflow", id: "make-video" })
    })

    it.each<[string, () => void, string, RegExp]>([
      ["the host is not installed", () => { registry.removeApp(HOST) }, "not-installed", /host app "@acme\/studio" is not installed/],
    ])("%s", async (_n, mutate, reason, detail) => {
      install()
      mutate()
      const s = await state()
      expect(s).toMatchObject({ bound: false, reason })
      expect((s as { detail: string }).detail).toMatch(detail)
    })

    it("slot-unknown when the host declares no such slot", async () => {
      install({ binding: { slot: "audio-type" } })
      expect(await state()).toMatchObject({ bound: false, reason: "slot-unknown", detail: expect.stringContaining('"audio-type"') })
    })

    it("version-mismatch when the slot's version is outside the range, and reports the slot version it saw", async () => {
      install({ binding: { version: "^2" } })
      expect(await state()).toMatchObject({ bound: false, reason: "version-mismatch", slotVersion: "1.2.0", detail: expect.stringContaining("^2") })
    })

    it("compares the range with the slot's version, never with the host app's", async () => {
      install({ binding: { version: "^1.2" }, host: { version: "9.0.0" } })
      expect((await state()).bound).toBe(true)
    })

    it("accepts a module that gives no version range", async () => {
      install({ binding: { version: undefined } })
      expect((await state()).bound).toBe(true)
    })

    it("descriptor-missing when the module's bundle has no descriptor", async () => {
      install({ binding: { descriptor: ".agentproto/gone.yaml" } })
      expect(await state()).toMatchObject({ bound: false, reason: "descriptor-missing", detail: expect.stringContaining(".agentproto/gone.yaml") })
    })

    it("validates twice in a row against a schema with a top-level $id, and still refuses a bad descriptor the second time", async () => {
      await writeFile(
        join(hostDir, SLOT.schema),
        JSON.stringify({ $id: "https://example.test/slots/video-type.json", type: "object", required: ["label"], properties: { label: { type: "string", minLength: 1 } } }),
      )
      install()
      expect(await state()).toMatchObject({ bound: true, descriptor: { label: "Promo" } })
      expect(await state()).toMatchObject({ bound: true, descriptor: { label: "Promo" } })
      await writeFile(join(moduleDir, BINDING.descriptor), "label: 3\n")
      expect(await state()).toMatchObject({ bound: false, reason: "descriptor-invalid", detail: expect.stringContaining("does not satisfy") })
      expect(await state()).toMatchObject({ bound: false, reason: "descriptor-invalid", detail: expect.stringContaining("does not satisfy") })
    })

    it("resolves the host through a renamed app's old id", async () => {
      const OLD = "@agentik/session-chat"
      registry.upsertApp({ appId: "@agentproto/session-chat", dir: hostDir, agents: [], workflows: [], unvalidatedAgentTools: [], moduleSlots: [SLOT] })
      registry.upsertApp({
        appId: MODULE, dir: moduleDir, agents: [], workflows: [], unvalidatedAgentTools: [], requires: [OLD],
        exposes: { prefix: "promo", agents: [], workflows: [], tools: [tool("promo.projects", "read")] },
        moduleOf: [{ ...BINDING, app: OLD, roles: { projects: "promo.projects" } }],
      })
      expect(await state()).toMatchObject({ bound: true })
    })

    it("descriptor-invalid when the descriptor does not satisfy the slot's schema", async () => {
      await writeFile(join(moduleDir, BINDING.descriptor), "label: 3\n")
      install()
      expect(await state()).toMatchObject({ bound: false, reason: "descriptor-invalid", detail: expect.stringContaining("label") })
    })

    it("descriptor-invalid when the host's schema is not in its bundle: a descriptor it cannot validate is never bound", async () => {
      await rm(join(hostDir, SLOT.schema))
      install()
      expect(await state()).toMatchObject({ bound: false, reason: "descriptor-invalid", detail: expect.stringContaining("cannot be validated") })
    })

    it("reads a JSON descriptor too", async () => {
      await writeFile(join(moduleDir, ".agentproto", "video-type.json"), JSON.stringify({ label: "Promo" }))
      install({ binding: { descriptor: ".agentproto/video-type.json" } })
      expect((await state()).bound).toBe(true)
    })

    it("role-missing when a required role is not filled", async () => {
      install({ binding: { roles: { produce: "make-video" } } })
      expect(await state()).toMatchObject({ bound: false, reason: "role-missing", detail: expect.stringContaining('"projects"') })
    })

    it("treats a role with no `required` as optional", async () => {
      install({ slot: { roles: { projects: { kind: "tool" }, produce: { kind: "workflow" } } }, binding: { roles: { produce: "make-video" } } })
      expect((await state()).bound).toBe(true)
    })

    it("role-undeclared when the module fills a role the slot does not declare", async () => {
      install({ binding: { roles: { ...BINDING.roles, extra: "promo.project" } } })
      expect(await state()).toMatchObject({ bound: false, reason: "role-undeclared", detail: expect.stringContaining('"extra"') })
    })

    it("role-not-offered when the named entry is no longer one the module exposes", async () => {
      install({ binding: { roles: { ...BINDING.roles, projects: "promo.vanished" } } })
      expect(await state()).toMatchObject({ bound: false, reason: "role-not-offered", detail: expect.stringContaining("promo.vanished") })
    })

    it("role-kind-mismatch when a tool role is filled by a workflow, and the other way round", async () => {
      install({ binding: { roles: { projects: "make-video" } } })
      expect(await state()).toMatchObject({ bound: false, reason: "role-kind-mismatch" })
      install({ binding: { roles: { projects: "promo.projects", produce: "promo.projects" } } })
      expect(await state()).toMatchObject({ bound: false, reason: "role-kind-mismatch" })
    })

    it("role-access-wider when a read role is filled by a write tool", async () => {
      install({ binding: { roles: { projects: "promo.revise" } } })
      expect(await state()).toMatchObject({ bound: false, reason: "role-access-wider", detail: expect.stringContaining("promo.revise") })
    })

    it("a write role takes a read or a write tool, and a role with no access takes a read tool only", async () => {
      install({ binding: { roles: { ...BINDING.roles, revise: "promo.revise", project: "promo.project" } } })
      expect((await state()).bound).toBe(true)
      install({ binding: { roles: { ...BINDING.roles, revise: "promo.project" } } })
      expect((await state()).bound).toBe(true)
      install({ binding: { roles: { ...BINDING.roles, project: "promo.revise" } } })
      expect(await state()).toMatchObject({ bound: false, reason: "role-access-wider" })
    })

    it("an approve tool never fills a role, whatever the slot allows", async () => {
      install({ slot: { roles: { ...SLOT.roles, sign: { kind: "tool", access: "write" } } }, binding: { roles: { ...BINDING.roles, sign: "promo.sign" } } })
      expect(await state()).toMatchObject({ bound: false, reason: "role-access-wider", detail: expect.stringContaining("promo.sign") })
    })
  })

  describe("app_modules", () => {
    it("on a host: the slots it declares, each with the modules that fill it and the reason one does not", async () => {
      install()
      registry.upsertApp({
        appId: "@acme/broken-videos", dir: moduleDir, agents: [], workflows: [], unvalidatedAgentTools: [], exposes: { agents: [], workflows: [] },
        moduleOf: [{ ...BINDING, roles: { projects: "nothing" } }],
      })
      const out = await readAppModules(registry, HOST)
      expect(out).toEqual({
        appId: HOST,
        slots: [{
          id: "video-type",
          version: "1.2.0",
          modules: [
            { appId: MODULE, bound: true, descriptor: { label: "Promo" } },
            { appId: "@acme/broken-videos", bound: false, reason: "role-not-offered", detail: expect.stringContaining("nothing") },
          ],
        }],
      })
    })

    it("an empty slot reads as empty, not broken: a module that is not installed is not listed", async () => {
      registry.upsertApp({ appId: HOST, dir: hostDir, agents: [], workflows: [], unvalidatedAgentTools: [], moduleSlots: [SLOT] })
      expect(await readAppModules(registry, HOST)).toEqual({ appId: HOST, slots: [{ id: "video-type", version: "1.2.0", modules: [] }] })
    })

    it("on a module: one entry per binding, holding the module itself, with the slot version the host knows", async () => {
      install()
      expect(await readAppModules(registry, MODULE)).toEqual({ appId: MODULE, slots: [{ id: "video-type", version: "1.2.0", modules: [{ appId: MODULE, bound: true, descriptor: { label: "Promo" } }] }] })
    })

    it("a refused binding carries no descriptor, and a module whose host is absent has none to show", async () => {
      install({ binding: { roles: { projects: "nothing" } } })
      const refused = (await readAppModules(registry, HOST))!.slots[0]!.modules[0]!
      expect(refused).toMatchObject({ bound: false, reason: "role-not-offered" })
      expect(refused).not.toHaveProperty("descriptor")
      install()
      registry.removeApp(HOST)
      expect((await readAppModules(registry, MODULE))!.slots[0]!.modules[0]).not.toHaveProperty("descriptor")
    })

    it("on a module whose host is absent: not-installed, and no version it has never seen", async () => {
      install()
      registry.removeApp(HOST)
      const out = await readAppModules(registry, MODULE)
      expect(out!.slots[0]).toEqual({ id: "video-type", modules: [{ appId: MODULE, bound: false, reason: "not-installed", detail: expect.any(String) }] })
      expect(out!.slots[0]).not.toHaveProperty("version")
    })

    it("on a module whose binding names a slot the host does not declare: slot-unknown, still no version", async () => {
      install({ binding: { slot: "audio-type" } })
      const out = await readAppModules(registry, MODULE)
      expect(out!.slots[0]).not.toHaveProperty("version")
      expect(out!.slots[0]!.modules[0]).toMatchObject({ bound: false, reason: "slot-unknown" })
    })

    it("a reason that needs the slot reports its version", async () => {
      install({ binding: { version: "^2" } })
      expect((await readAppModules(registry, MODULE))!.slots[0]).toMatchObject({ version: "1.2.0", modules: [{ reason: "version-mismatch" }] })
    })

    it("answers undefined for an app that is not installed, and writes nothing", async () => {
      expect(await readAppModules(registry, "@acme/nowhere")).toBeUndefined()
    })
  })

  describe("calling a role", () => {
    const resolve = (over: Partial<Parameters<typeof resolveModuleRole>[1]> = {}) =>
      resolveModuleRole(registry, { hostId: HOST, moduleId: MODULE, slot: "video-type", role: "projects", ...over }, "app_module_call")

    it("resolves a role to the one entry the module named", async () => {
      install()
      const r = await resolve({ role: "produce" })
      expect(r).toMatchObject({ ok: true, fill: { kind: "workflow", id: "make-video" } })
      expect(await resolve()).toMatchObject({ ok: true, fill: { kind: "tool", id: "promo.projects" } })
    })

    it("evaluates a binding once per call when the module is not named, as it does when it is", async () => {
      install()
      const spy = vi.spyOn(registry, "getApp")
      const hostReads = async (over: Parameters<typeof resolve>[0]) => {
        const before = spy.mock.calls.length
        expect(await resolve(over)).toMatchObject({ ok: true, module: { appId: MODULE } })
        return spy.mock.calls.slice(before).filter(c => c[0] === HOST).length
      }
      const named = await hostReads({})
      expect(await hostReads({ moduleId: undefined })).toBe(named)
    })

    it.each<[string, () => Promise<unknown>, string]>([
      ["a role the slot does not declare", () => resolve({ role: "nope" }), "role-undeclared"],
      ["a declared role the module does not fill", () => resolve({ role: "revise" }), "role-not-filled"],
      ["a tool id given as a role", () => resolve({ role: "promo.projects" }), "role-undeclared"],
      ["a module that is not installed", () => resolve({ moduleId: "@acme/ghost" }), "module-not-installed"],
      ["a caller that is not installed", () => resolve({ hostId: "@acme/ghost" }), "caller-not-installed"],
    ])("refuses %s", async (_n, run, code) => {
      install()
      expect(await run()).toMatchObject({ ok: false, code })
    })

    it("refuses a module bound to another app than the caller's own", async () => {
      install()
      registry.upsertApp({ appId: OTHER_HOST, dir: hostDir, agents: [], workflows: [], unvalidatedAgentTools: [], moduleSlots: [SLOT] })
      expect(await resolve({ hostId: OTHER_HOST })).toMatchObject({ ok: false, code: "not-bound" })
    })

    it("a caller that only claims to be a host reaches nothing", async () => {
      install()
      registry.upsertApp({ appId: "@acme/impostor", dir: hostDir, agents: [], workflows: [], unvalidatedAgentTools: [], moduleSlots: [SLOT] })
      expect(await resolve({ hostId: "@acme/impostor" })).toMatchObject({ ok: false, code: "not-bound" })
    })

    it("re-checks the binding on the call: a binding that held at install and no longer does refuses with its reason", async () => {
      install()
      expect((await resolve()).ok).toBe(true)
      await writeFile(join(moduleDir, BINDING.descriptor), "label: 7\n")
      const after = await resolve()
      expect(after).toMatchObject({ ok: false, code: "binding-refused" })
      expect((after as { error: string }).error).toContain("descriptor-invalid")
      await writeFile(join(moduleDir, BINDING.descriptor), "label: Promo\n")
      await rm(join(hostDir, SLOT.schema))
      expect(await resolve()).toMatchObject({ ok: false, code: "binding-refused" })
    })

    it("without a module named, picks the one bound module, refuses none and refuses several", async () => {
      install()
      expect(await resolve({ moduleId: undefined })).toMatchObject({ ok: true, module: { appId: MODULE } })
      registry.removeApp(MODULE)
      expect(await resolve({ moduleId: undefined })).toMatchObject({ ok: false, code: "no-module" })
      install()
      registry.upsertApp({
        appId: "@acme/second-videos", dir: moduleDir, agents: [], workflows: [], unvalidatedAgentTools: [],
        exposes: { prefix: "second", agents: [], workflows: [], tools: [tool("second.projects", "read")] },
        moduleOf: [{ ...BINDING, roles: { projects: "second.projects" } }],
      })
      expect(await resolve({ moduleId: undefined })).toMatchObject({ ok: false, code: "ambiguous-module" })
      expect(await resolve({ moduleId: "@acme/second-videos" })).toMatchObject({ ok: true, fill: { id: "second.projects" } })
    })

    describe("then it is a normal call", () => {
      const ports = (over: Partial<ModuleCallPorts> = {}): ModuleCallPorts & { callTool: ReturnType<typeof vi.fn> } => ({
        guard: async () => undefined,
        callTool: vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] })),
        log: () => {},
        ...over,
      }) as never

      it("a tool role runs the entry through the surface's own port, with the arguments given", async () => {
        install()
        const p = ports()
        const r = await resolve()
        if (!r.ok) throw new Error("unresolved")
        const out = await performModuleRoleCall(r, { input: { limit: 3 } }, p, "app_module_call")
        expect(out).toMatchObject({ ok: true, kind: "tool" })
        expect(p.callTool).toHaveBeenCalledWith(expect.objectContaining({ appId: MODULE }), expect.objectContaining({ id: "promo.projects" }), { limit: 3 })
      })

      it("a workflow role starts the module's workflow: wait false gives the run reference at once", async () => {
        install()
        const runner = { startFromFile: vi.fn(async () => ({ runId: "run_9" })), status: vi.fn() } as unknown as WorkflowRunner
        const r = await resolve({ role: "produce" })
        if (!r.ok) throw new Error("unresolved")
        const out = await performModuleRoleCall(r, { input: { brief: "x" }, wait: false }, ports({ runner, callerApp: { appId: HOST, proved: true } }), "app_module_call")
        expect(out).toMatchObject({ ok: true, kind: "workflow", run: { runId: "run_9", status: "running" } })
        expect(runner.startFromFile).toHaveBeenCalledWith({ path: join(moduleDir, "make.md"), input: { brief: "x" }, appId: MODULE, callerApp: { appId: HOST, proved: true } })
      })

      it("a workflow role is not enabled without a runner, and a module that cannot run here is refused before any run", async () => {
        install()
        const r = await resolve({ role: "produce" })
        if (!r.ok) throw new Error("unresolved")
        expect(await performModuleRoleCall(r, {}, ports(), "app_module_call")).toMatchObject({ ok: false, code: "not-enabled" })
        const refused = await performModuleRoleCall(r, {}, ports({ guard: async () => ({ code: "host-too-old", message: "needs a newer agentproto" }) }), "app_module_call")
        expect(refused).toMatchObject({ ok: false, code: "host-too-old" })
      })
    })
  })
})
