/**
 * Whether one module binding holds (AIP-53, "What the host checks", rules 1 to 6).
 *
 * Pure of side effects: it reads the registry and two files (the slot's `schema` from the host's bundle, the
 * module's `descriptor` from its own) and answers. It binds nothing and repairs nothing. `app_modules` reports
 * the answer and every role call re-runs it, so a binding that held at install and no longer does refuses the call.
 */

import { readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import Ajv2020 from "ajv/dist/2020.js"
import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { isSameApp, resolveInstalledAppId } from "@agentproto/apps"
import { moduleRoleAccess, moduleRoleRequired, versionSatisfies, type AppExposedTool, type AppModuleBinding, type AppModuleSlot, type AppModuleSlotRole } from "@agentproto/app"
import type { AppRegistry, InstalledApp } from "../registry.js"
import { isInside } from "../path-helpers.js"

export type ModuleReason =
  | "not-installed"
  | "version-mismatch"
  | "slot-unknown"
  | "descriptor-missing"
  | "descriptor-invalid"
  | "role-missing"
  | "role-undeclared"
  | "role-kind-mismatch"
  | "role-access-wider"
  | "role-not-offered"

export type ModuleBindingState =
  | { readonly bound: true; readonly host: InstalledApp; readonly slot: AppModuleSlot; readonly roles: ReadonlyMap<string, FilledRole>; /** The descriptor as validated against the slot's schema (not read a second time). */ readonly descriptor: unknown }
  | { readonly bound: false; readonly reason: ModuleReason; readonly detail: string; readonly slotVersion?: string }

/** The entry of the module that answers one role, as the installed module offers it now. */
export type FilledRole =
  | { readonly kind: "tool"; readonly id: string; readonly entry: AppExposedTool }
  | { readonly kind: "workflow"; readonly id: string }

const ACCESS_RANK = { read: 0, write: 1, approve: 2 } as const


async function readInside(root: string, relative: string): Promise<string | undefined> {
  try {
    const real = await realpath(join(root, relative))
    if (!isInside(real, await realpath(root))) return undefined
    return await readFile(real, "utf8")
  } catch {
    return undefined
  }
}

function parseDocument(path: string, text: string): unknown {
  return path.endsWith(".json") ? JSON.parse(text) : readFrontMatter(`---\n${text}\n---\n`).data
}

/** The role's entry in the module's installed `exposes`, by the kind the slot role asks for first. */
function fillWith(module: InstalledApp, id: string, wanted: AppModuleSlotRole["kind"]): FilledRole | "kind-mismatch" | undefined {
  const tool = module.exposes?.tools?.find(t => t.id === id)
  const workflow = module.exposes?.workflows.includes(id) === true
  if (wanted === "tool") return tool !== undefined ? { kind: "tool", id, entry: tool } : workflow ? "kind-mismatch" : undefined
  return workflow ? { kind: "workflow", id } : tool !== undefined ? "kind-mismatch" : undefined
}

export async function evaluateBinding(registry: AppRegistry, module: InstalledApp, binding: AppModuleBinding): Promise<ModuleBindingState> {
  const refuse = (reason: ModuleReason, detail: string, slotVersion?: string): ModuleBindingState => ({
    bound: false,
    reason,
    detail,
    ...(slotVersion !== undefined ? { slotVersion } : {}),
  })
  // 1. The pair is real.
  // The host may be installed under an old id of a renamed app, as `modulesBoundTo` already allows.
  const host = registry.getApp(resolveInstalledAppId(registry, binding.app) ?? binding.app)
  if (!host) return refuse("not-installed", `host app "${binding.app}" is not installed.`)
  const slot = host.moduleSlots?.find(s => s.id === binding.slot)
  if (!slot) return refuse("slot-unknown", `app "${binding.app}" declares no slot "${binding.slot}".`)
  if (binding.version !== undefined && !versionSatisfies(slot.version, binding.version)) {
    return refuse("version-mismatch", `slot "${slot.id}" of "${binding.app}" is at version ${slot.version}, which does not satisfy the range "${binding.version}".`, slot.version)
  }
  // 2. The descriptor validates.
  const descriptorText = await readInside(module.dir, binding.descriptor)
  if (descriptorText === undefined) return refuse("descriptor-missing", `the bundle of "${module.appId}" carries no file at "${binding.descriptor}".`, slot.version)
  const schemaText = await readInside(host.dir, slot.schema)
  let descriptor: unknown
  try {
    descriptor = parseDocument(binding.descriptor, descriptorText)
  } catch (err) {
    return refuse("descriptor-invalid", `descriptor "${binding.descriptor}" cannot be read: ${err instanceof Error ? err.message : String(err)}`, slot.version)
  }
  if (schemaText === undefined) {
    return refuse("descriptor-invalid", `the schema "${slot.schema}" of slot "${slot.id}" is not in the bundle of "${host.appId}", so the descriptor cannot be validated.`, slot.version)
  }
  try {
    // A fresh instance per validation: Ajv keeps every compiled schema and registers a top-level `$id`, so a shared one would
    // refuse the same schema on the second call and grow for the life of the daemon.
    const validate = new Ajv2020({ strict: false, allErrors: false }).compile(JSON.parse(schemaText) as object)
    if (!validate(descriptor)) {
      const first = validate.errors?.[0]
      return refuse("descriptor-invalid", `descriptor "${binding.descriptor}" does not satisfy schema "${slot.schema}": ${first ? `${first.instancePath || "/"} ${first.message ?? "is invalid"}` : "invalid"}.`, slot.version)
    }
  } catch (err) {
    return refuse("descriptor-invalid", `the schema "${slot.schema}" of slot "${slot.id}" cannot be applied: ${err instanceof Error ? err.message : String(err)}`, slot.version)
  }
  // 3. Required roles are filled.
  for (const [name, role] of Object.entries(slot.roles)) {
    if (moduleRoleRequired(role) && binding.roles[name] === undefined) {
      return refuse("role-missing", `slot "${slot.id}" requires role "${name}", which "${module.appId}" does not fill.`, slot.version)
    }
  }
  // 4 to 6, role by role: declared, kind and still offered, access no wider.
  const filled = new Map<string, FilledRole>()
  for (const [name, id] of Object.entries(binding.roles)) {
    const role = slot.roles[name]
    if (role === undefined) return refuse("role-undeclared", `"${module.appId}" fills role "${name}", which slot "${slot.id}" does not declare.`, slot.version)
    const fill = fillWith(module, id, role.kind)
    if (fill === undefined) return refuse("role-not-offered", `role "${name}" names "${id}", which is not (or no longer) one of the exposes entries of "${module.appId}".`, slot.version)
    if (fill === "kind-mismatch") return refuse("role-kind-mismatch", `role "${name}" is a ${role.kind} role and "${id}" is not a ${role.kind} entry of "${module.appId}".`, slot.version)
    if (fill.kind === "tool") {
      const ceiling = moduleRoleAccess(role)
      if (fill.entry.access === "approve" || ACCESS_RANK[fill.entry.access] > ACCESS_RANK[ceiling]) {
        return refuse("role-access-wider", `role "${name}" allows access ${ceiling} and tool "${id}" of "${module.appId}" is access ${fill.entry.access}.`, slot.version)
      }
    }
    filled.set(name, fill)
  }
  return { bound: true, host, slot, roles: filled, descriptor }
}

/** The installed apps whose `moduleOf` names `hostId`'s slot `slotId`, each with its binding. */
export function modulesBoundTo(registry: AppRegistry, hostId: string, slotId: string): { module: InstalledApp; binding: AppModuleBinding }[] {
  const out: { module: InstalledApp; binding: AppModuleBinding }[] = []
  for (const module of registry.listApps()) {
    const binding = module.moduleOf?.find(b => b.slot === slotId && isSameApp(b.app, hostId))
    if (binding !== undefined) out.push({ module, binding })
  }
  return out
}
