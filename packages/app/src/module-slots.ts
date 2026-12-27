/**
 * Shape validation for the AIP-53 module declarations: `moduleSlots` on a host
 * and `moduleOf` on a module (conformance rules 19 and 20). Pure and I/O-free:
 * the existence of the `schema` and `descriptor` files is the loader's check
 * (`bundledModulePaths` lists what it must look for), and everything that
 * needs the installed other side belongs to the host.
 */
import type { AppModuleBinding, AppModuleSlot, AppModuleSlotRole } from "./types.js"
import { parseVersionRange } from "./version-range.js"

type Fail = (message: string) => Error

export const MODULE_SLOT_ID_RE = /^[a-z][a-z0-9-]{1,31}$/
/** Plain segments (letters, digits, `.`, `_`, `~`, `-`), no empty, `.` or `..` segment. */
export const MODULE_BUNDLE_PATH_RE = /^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/
const SLOT_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const ROLE_NAME_MAX = 64
const SLOT_KEYS = new Set(["id", "version", "schema", "roles"])
const ROLE_KEYS = new Set(["kind", "access", "required"])
const BINDING_KEYS = new Set(["app", "slot", "version", "descriptor", "roles"])

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function relativePath(v: unknown): boolean {
  return (
    typeof v === "string" &&
    MODULE_BUNDLE_PATH_RE.test(v) &&
    !v.split("/").some(seg => seg === "." || seg === "..")
  )
}

function roleName(name: string): boolean {
  return name.trim() !== "" && name === name.trim() && name.length <= ROLE_NAME_MAX
}

function slotRole(raw: unknown, path: string, fail: Fail): AppModuleSlotRole {
  if (!isRecord(raw)) throw fail(`'${path}' must be an object { kind, access?, required? }.`)
  const extra = Object.keys(raw).find(k => !ROLE_KEYS.has(k))
  if (extra !== undefined) {
    throw fail(`'${path}.${extra}' is not a supported role field (expected ${[...ROLE_KEYS].join(", ")}).`)
  }
  const kind = raw.kind
  if (kind !== "tool" && kind !== "workflow") throw fail(`'${path}.kind' must be "tool" or "workflow".`)
  const access = raw.access
  if (access !== undefined) {
    if (kind === "workflow") throw fail(`'${path}.access' must not be set on a workflow role.`)
    if (access === "approve") {
      throw fail(`'${path}.access' must not be "approve": an approval is never delegated to a slot.`)
    }
    if (access !== "read" && access !== "write") throw fail(`'${path}.access' must be "read" or "write".`)
  }
  if (raw.required !== undefined && typeof raw.required !== "boolean") throw fail(`'${path}.required' must be a boolean.`)
  return { kind, ...(access !== undefined ? { access } : {}), ...(raw.required !== undefined ? { required: raw.required } : {}) }
}

function rolesObject(raw: unknown, path: string, fail: Fail): Record<string, unknown> {
  if (!isRecord(raw) || Object.keys(raw).length === 0) {
    throw fail(`'${path}' must be an object of one or more roles.`)
  }
  for (const name of Object.keys(raw)) {
    if (!roleName(name)) {
      throw fail(`'${path}' role name ${JSON.stringify(name)} must be non-blank, at most ${ROLE_NAME_MAX} characters, with no surrounding whitespace.`)
    }
  }
  return raw
}

/** Parse `moduleSlots` (rule 19). Absent is `undefined`; present and empty is refused. */
export function parseModuleSlots(raw: unknown, fail: Fail): readonly AppModuleSlot[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length === 0) throw fail("'moduleSlots' must be an array of one or more slots.")
  const slots = raw.map((entry, i): AppModuleSlot => {
    const path = `moduleSlots[${i}]`
    if (!isRecord(entry)) throw fail(`'${path}' must be an object { id, version, schema, roles }.`)
    const extra = Object.keys(entry).find(k => !SLOT_KEYS.has(k))
    if (extra !== undefined) {
      throw fail(`'${path}.${extra}' is not a supported slot field (expected ${[...SLOT_KEYS].join(", ")}).`)
    }
    const { id, version, schema } = entry
    if (typeof id !== "string" || !MODULE_SLOT_ID_RE.test(id)) {
      throw fail(`'${path}.id' must match ${MODULE_SLOT_ID_RE.source}, got ${JSON.stringify(id)}.`)
    }
    if (typeof version !== "string" || !SLOT_VERSION_RE.test(version)) {
      throw fail(`'${path}.version' must be a full major.minor.patch release with no suffix and no leading zero, got ${JSON.stringify(version)}.`)
    }
    if (!relativePath(schema) || !(schema as string).endsWith(".json")) {
      throw fail(`'${path}.schema' must be a relative path of plain segments ending in .json, got ${JSON.stringify(schema)}.`)
    }
    const rawRoles = rolesObject(entry.roles, `${path}.roles`, fail)
    // fromEntries defines own properties: a role named `__proto__` is kept like any other.
    const roles: Record<string, AppModuleSlotRole> = Object.fromEntries(
      Object.entries(rawRoles).map(([name, role]) => [name, slotRole(role, `${path}.roles.${name}`, fail)]),
    )
    return { id, version, schema: schema as string, roles }
  })
  slots.forEach((s, i) => {
    if (slots.findIndex(o => o.id === s.id) !== i) throw fail(`'moduleSlots[${i}]': duplicate slot id '${s.id}'.`)
  })
  return slots
}

export interface ModuleOfContext {
  /** Ids of the `requires.apps` entries. */
  readonly requiredApps: readonly string[]
  /** Ids of the app's own `exposes.tools` entries. */
  readonly toolIds: readonly string[]
  /** Ids of the app's own `exposes.workflows` entries. */
  readonly workflowIds: readonly string[]
}

/** Parse `moduleOf` (rule 20). Absent is `undefined`; present and empty is refused. */
export function parseModuleOf(raw: unknown, ctx: ModuleOfContext, fail: Fail): readonly AppModuleBinding[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length === 0) throw fail("'moduleOf' must be an array of one or more bindings.")
  const entryIds = new Set([...ctx.toolIds, ...ctx.workflowIds])
  const bindings = raw.map((entry, i): AppModuleBinding => {
    const path = `moduleOf[${i}]`
    if (!isRecord(entry)) throw fail(`'${path}' must be an object { app, slot, version?, descriptor, roles }.`)
    const extra = Object.keys(entry).find(k => !BINDING_KEYS.has(k))
    if (extra !== undefined) {
      throw fail(`'${path}.${extra}' is not a supported binding field (expected ${[...BINDING_KEYS].join(", ")}).`)
    }
    const { app, slot, version, descriptor } = entry
    if (typeof app !== "string" || app.trim() === "") throw fail(`'${path}.app' must be a non-empty string.`)
    if (!ctx.requiredApps.includes(app)) {
      throw fail(`'${path}.app' names '${app}', which is not one of this app's requires.apps entries.`)
    }
    if (typeof slot !== "string" || !MODULE_SLOT_ID_RE.test(slot)) {
      throw fail(`'${path}.slot' must match ${MODULE_SLOT_ID_RE.source}, got ${JSON.stringify(slot)}.`)
    }
    if (version !== undefined) {
      if (typeof version !== "string") throw fail(`'${path}.version' must be a string.`)
      try {
        parseVersionRange(version)
      } catch (err) {
        throw fail(`'${path}.version' ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (!relativePath(descriptor)) {
      throw fail(`'${path}.descriptor' must be a relative path of plain segments, got ${JSON.stringify(descriptor)}.`)
    }
    const rawRoles = rolesObject(entry.roles, `${path}.roles`, fail)
    const roles: Record<string, string> = Object.fromEntries(
      Object.entries(rawRoles).map(([name, target]) => {
        if (typeof target !== "string" || !entryIds.has(target)) {
          throw fail(
            `'${path}.roles.${name}' must be the id of one of this app's own exposes.tools or exposes.workflows entries, got ${JSON.stringify(target)}.`,
          )
        }
        return [name, target]
      }),
    )
    return {
      app,
      slot,
      ...(version !== undefined ? { version } : {}),
      descriptor: descriptor as string,
      roles,
    }
  })
  bindings.forEach((b, i) => {
    if (bindings.findIndex(o => o.app === b.app && o.slot === b.slot) !== i) {
      throw fail(`'moduleOf[${i}]': duplicate binding for app '${b.app}' and slot '${b.slot}'.`)
    }
  })
  // One entry must not fill two slots.
  const seen = new Map<string, number>()
  bindings.forEach((b, i) => {
    for (const target of new Set(Object.values(b.roles))) {
      const first = seen.get(target)
      if (first !== undefined && first !== i) {
        throw fail(`'moduleOf[${i}]': entry '${target}' already fills a role of moduleOf[${first}].`)
      }
      seen.set(target, i)
    }
  })
  return bindings
}

/**
 * The bundle-relative files the loader must find: every slot `schema` and every binding `descriptor`. Tolerant of an
 * unvalidated manifest (pack reads the raw frontmatter): what is not shaped like a declaration is skipped, and the
 * shape checks refuse it elsewhere.
 */
export function bundledModulePaths(decl: {
  readonly moduleSlots?: unknown
  readonly moduleOf?: unknown
}): readonly { readonly field: string; readonly path: string }[] {
  const pick = (list: unknown, key: "schema" | "descriptor", field: string) =>
    (Array.isArray(list) ? list : []).flatMap((e: unknown, i: number) => {
      const path = typeof e === "object" && e !== null ? (e as Record<string, unknown>)[key] : undefined
      return typeof path === "string" ? [{ field: `${field}[${i}].${key}`, path }] : []
    })
  return [...pick(decl.moduleSlots, "schema", "moduleSlots"), ...pick(decl.moduleOf, "descriptor", "moduleOf")]
}
