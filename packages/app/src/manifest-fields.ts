/**
 * Validation + defaulting for the APP.md placement/requires/exposes/accepts
 * keys. Shared by `defineApp` (throws `AppDefinitionError`) and
 * `loadAppHandle` (throws `AppLoadError`) through the `fail` factory, so a
 * hand-edited APP.md and a bad `defineApp({...})` call get the same diagnostic.
 */

import type {
  AppAccepts,
  AppRoutineDecl,
  AppApprovalCategory,
  AppApprovalsDecl,
  AppModuleBinding,
  AppModuleSlot,
  AppEventDecl,
  AppEventUrgency,
  AppExposes,
  AppPlacement,
  AppRequirement,
  AppRequirements,
  AppService,
  AppServiceActivation,
  AppServiceExpose,
  AppSetupCheck,
  AppSetupOption,
  AppSetupPersist,
  AppSetupSkipIf,
  AppSetupStep,
  AppSetupVendorStep,
  AppSetupWhen,
} from "./types.js"
import { APP_APPROVAL_CATEGORIES } from "./types.js"
import { isRelease, parseVersionRange } from "./version-range.js"
import { parseModuleOf, parseModuleSlots } from "./module-slots.js"
import { EXPOSED_TOOL_NAME_MAX, parseExposedTools } from "./exposed-tools.js"

export const APP_PLACEMENTS: readonly AppPlacement[] = ["local", "box", "any", "split"]

export interface ManifestFieldsInput {
  readonly placement?: unknown
  readonly requires?: unknown
  readonly exposes?: unknown
  readonly accepts?: unknown
  readonly services?: unknown
  readonly setup?: unknown
  readonly routines?: unknown
  readonly events?: unknown
  readonly approvals?: unknown
  readonly moduleSlots?: unknown
  readonly moduleOf?: unknown
}

export interface DeclaredIds {
  readonly agents: readonly string[]
  readonly workflows: readonly string[]
}

export interface NormalizedManifestFields {
  readonly placement: AppPlacement
  /** Flat app-id list; undefined when `requires` was absent (or an object with no `apps`). */
  readonly requires: readonly string[] | undefined
  readonly requirements: AppRequirements
  /** Every `requires.apps` entry in normalized object form (bare ids become
   *  `{ id }`); empty when no app dependency was declared. */
  readonly appRequirements: readonly AppRequirement[]
  readonly exposes: AppExposes
  readonly accepts: AppAccepts
  /** `services[]` — production hosting entries. undefined when absent. */
  readonly services: readonly AppService[] | undefined
  /** `setup[]` — AIP-53 post-install steps. undefined when absent. */
  readonly setup: readonly AppSetupStep[] | undefined
  /** `routines[]` - AIP-41 ROUTINE.md files the app brings. undefined when absent. */
  readonly routines: readonly AppRoutineDecl[] | undefined
  /** `events[]` — events the app's imported MCP server may emit. undefined when absent. */
  readonly events: readonly AppEventDecl[] | undefined
  /** `approvals` — categories and controls of the app's requests. undefined when absent. */
  readonly approvals: AppApprovalsDecl | undefined
  /** `moduleSlots` - places this app opens for modules. undefined when absent. */
  readonly moduleSlots: readonly AppModuleSlot[] | undefined
  /** `moduleOf` - slots of other apps this app fills. undefined when absent. */
  readonly moduleOf: readonly AppModuleBinding[] | undefined
}

type Fail = (message: string) => Error

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function stringList(v: unknown, key: string, fail: Fail): readonly string[] {
  if (v === undefined) return []
  if (!Array.isArray(v) || !v.every(e => typeof e === "string" && e.trim() !== "")) {
    throw fail(`'${key}' must be an array of non-empty strings.`)
  }
  return [...v] as string[]
}

function bool(v: unknown, key: string, fail: Fail): boolean {
  if (v === undefined) return false
  if (typeof v !== "boolean") throw fail(`'${key}' must be a boolean.`)
  return v
}

const REQUIREMENT_KEYS = new Set(["id", "version", "workflows", "tools", "optional"])
const REQUIRES_KEYS = new Set(["agentproto", "browser", "fs", "gpu", "secrets", "apps"])
// Verbatim `requires.apps[].tools` item pattern from AIP-53 APP.schema.json: `<prefix>_<n>`.
const REQUIRED_TOOL_NAME_RE = /^[a-z][a-z0-9]{1,15}_[a-zA-Z0-9-](?:[a-zA-Z0-9_-]*[a-zA-Z0-9-])?$/

/** Parse one `requires.apps` entry — a bare id or an
 *  `{ id, version?, workflows?, tools?, optional? }` object. Shared by the array element check
 *  and the object form's `apps` list so both accept exactly the same shape. */
function appRequirementEntry(entry: unknown, key: string, fail: Fail): AppRequirement {
  if (typeof entry === "string") {
    if (entry.trim() === "") throw fail(`'${key}' entries must be non-empty strings or objects.`)
    return { id: entry }
  }
  if (!isRecord(entry)) {
    throw fail(`'${key}' entries must be non-empty strings or objects, got ${JSON.stringify(entry)}.`)
  }
  const id = entry.id
  if (typeof id !== "string" || id.trim() === "") {
    throw fail(`'${key}.id' must be a non-empty string.`)
  }
  const version = entry.version
  if (version !== undefined) {
    if (typeof version !== "string" || version.trim() === "") {
      throw fail(`'${key}.version' must be a non-empty string.`)
    }
    try {
      parseVersionRange(version)
    } catch (err) {
      throw fail(`'${key}.version' ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const workflows = entry.workflows
  if (workflows !== undefined) {
    if (!Array.isArray(workflows) || !workflows.every(w => typeof w === "string" && w.trim() !== "")) {
      throw fail(`'${key}.workflows' must be an array of non-empty strings.`)
    }
  }
  const tools = entry.tools
  if (tools !== undefined) {
    if (!Array.isArray(tools)) {
      throw fail(`'${key}.tools' must be an array of the provider's tool MCP names (e.g. bureau_navigate).`)
    }
    tools.forEach((t, j) => {
      if (typeof t !== "string" || t.length > EXPOSED_TOOL_NAME_MAX || !REQUIRED_TOOL_NAME_RE.test(t)) {
        throw fail(
          `'${key}.tools[${j}]' must be an MCP name '<prefix>_<name>' of at most ${EXPOSED_TOOL_NAME_MAX} characters, ` +
            `got ${JSON.stringify(t)}; name the provider tool's MCP name, not its exposes.tools id.`,
        )
      }
      if (tools.indexOf(t) !== j) throw fail(`'${key}.tools[${j}]': duplicate tool name '${t}'.`)
    })
  }
  const optional = entry.optional
  if (optional !== undefined && typeof optional !== "boolean") {
    throw fail(`'${key}.optional' must be a boolean.`)
  }
  const extra = Object.keys(entry).filter(k => !REQUIREMENT_KEYS.has(k))
  if (extra.length > 0) {
    throw fail(`'${key}.${extra[0]}' is not a supported requires.apps entry field (expected ${[...REQUIREMENT_KEYS].join(", ")}).`)
  }
  return {
    id,
    ...(version !== undefined ? { version } : {}),
    ...(workflows !== undefined ? { workflows: [...workflows] as string[] } : {}),
    ...(tools !== undefined ? { tools: [...tools] as string[] } : {}),
    ...(optional === true ? { optional: true } : {}),
  }
}

function appRequirementList(v: unknown, key: string, fail: Fail): readonly AppRequirement[] {
  if (v === undefined) return []
  if (!Array.isArray(v)) {
    throw fail(`'${key}' must be an array of non-empty strings or { id, version?, workflows?, tools?, optional? } objects.`)
  }
  const entries = v.map((e, i) => appRequirementEntry(e, `${key}[${i}]`, fail))
  entries.forEach((e, i) => {
    if (entries.findIndex(o => o.id === e.id) !== i) throw fail(`'${key}[${i}]': duplicate app id '${e.id}'.`)
  })
  return entries
}

const REQUIRES_SHAPE = "'requires' must be an array of strings or an object { agentproto, browser, fs, gpu, secrets, apps }."

/** The app requirements of a `requires` value, by the rules the loader applies: absent is none, a direct list holds
 *  strings only, an object gives its `apps`, anything else is refused. The one place that reads these shapes. */
function requiredApps(requires: unknown, fail: Fail): readonly AppRequirement[] {
  if (requires === undefined) return []
  if (Array.isArray(requires)) {
    if (!requires.every(e => typeof e === "string")) throw fail(REQUIRES_SHAPE)
    return appRequirementList(requires, "requires", fail)
  }
  if (isRecord(requires)) return appRequirementList(requires.apps, "requires.apps", fail)
  throw fail(REQUIRES_SHAPE)
}

/** The `requires.apps` entries of an APP.md `requires` value, checked by the same
 *  rules as the manifest loader. Throws an `Error` naming the offending entry.
 *
 *  Only the app requirements are read. In the object form every other field of
 *  `requires` (`agentproto`, `browser`, `fs`, `gpu`, `secrets`) is neither read
 *  nor checked here, whatever it holds: the manifest loader still validates them
 *  when the app is loaded. The list form is all app ids, so it holds strings only. */
export function parseRequiredApps(requires: unknown): readonly AppRequirement[] {
  return requiredApps(requires, message => new Error(message))
}

const SERVICE_NAME_RE = /^[a-z][a-z0-9-]*$/
// Verbatim `services[].cwd` pattern from AIP-53 APP.schema.json: relative, no `..` segment.
const SERVICE_CWD_RE = /^(?!\/)(?!(?:.*\/)?\.\.(?:\/|$)).*\S/
// Verbatim `services[].expose.hostname` pattern from AIP-53 APP.schema.json:
// a lowercase DNS label or FQDN.
const SERVICE_HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/

/** Validate one `services[i].expose` object (AIP-53 Exposure). Closed
 *  object: only `auth` (`guard` | `service`) and `hostname`. */
function serviceExpose(v: unknown, path: string): AppServiceExpose {
  if (!isRecord(v)) {
    throw new Error(`'${path}' must be an object { auth?, hostname? }.`)
  }
  const extra = Object.keys(v).filter(k => k !== "auth" && k !== "hostname")
  if (extra.length > 0) {
    throw new Error(`'${path}.${extra[0]}' is not a supported expose field (expected auth, hostname).`)
  }
  const auth = v.auth
  if (auth !== undefined && auth !== "guard" && auth !== "service") {
    throw new Error(`'${path}.auth' must be 'guard' or 'service', got ${JSON.stringify(auth)}.`)
  }
  const hostname = v.hostname
  if (hostname !== undefined && (typeof hostname !== "string" || !SERVICE_HOSTNAME_RE.test(hostname))) {
    throw new Error(
      `'${path}.hostname' must be a lowercase DNS label or full hostname, got ${JSON.stringify(hostname)}.`,
    )
  }
  return {
    ...(auth !== undefined ? { auth } : {}),
    ...(hostname !== undefined ? { hostname: hostname as string } : {}),
  }
}

/** AIP-53 `services[].activation` defaults and bounds (`idleStopMs` is
 *  capped at 24h: a timer past 2^31-1 ms fires immediately). */
export const DEFAULT_SERVICE_IDLE_STOP_MS = 300_000
export const DEFAULT_SERVICE_START_TIMEOUT_MS = 30_000
const SERVICE_IDLE_STOP_MS_RANGE = [1_000, 86_400_000] as const
const SERVICE_START_TIMEOUT_MS_RANGE = [1_000, 300_000] as const

function boundedInt(v: unknown, path: string, [min, max]: readonly [number, number]): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`'${path}' must be an integer between ${min} and ${max}.`)
  }
  return v
}

/** Validate one `services[i].activation` object (AIP-53 Activation). Closed
 *  object: `mode` (`always` | `on-demand`, required), plus `idleStopMs` and
 *  `startTimeoutMs`, which only make sense for `on-demand`. */
function serviceActivation(v: unknown, path: string, hasPort: boolean): AppServiceActivation {
  if (!isRecord(v)) {
    throw new Error(`'${path}' must be an object { mode, idleStopMs?, startTimeoutMs? }.`)
  }
  const extra = Object.keys(v).filter(k => k !== "mode" && k !== "idleStopMs" && k !== "startTimeoutMs")
  if (extra.length > 0) {
    throw new Error(
      `'${path}.${extra[0]}' is not a supported activation field (expected mode, idleStopMs, startTimeoutMs).`,
    )
  }
  const mode = v.mode
  if (mode !== "always" && mode !== "on-demand") {
    throw new Error(`'${path}.mode' must be 'always' or 'on-demand', got ${JSON.stringify(mode)}.`)
  }
  if (mode === "always") {
    for (const k of ["idleStopMs", "startTimeoutMs"] as const) {
      if (v[k] !== undefined) throw new Error(`'${path}.${k}' is only valid with mode 'on-demand'.`)
    }
    return { mode }
  }
  if (!hasPort) {
    throw new Error(`${path}.mode 'on-demand' requires a port`)
  }
  const idleStopMs =
    v.idleStopMs === undefined ? undefined : boundedInt(v.idleStopMs, `${path}.idleStopMs`, SERVICE_IDLE_STOP_MS_RANGE)
  const startTimeoutMs =
    v.startTimeoutMs === undefined
      ? undefined
      : boundedInt(v.startTimeoutMs, `${path}.startTimeoutMs`, SERVICE_START_TIMEOUT_MS_RANGE)
  return {
    mode,
    ...(idleStopMs !== undefined ? { idleStopMs } : {}),
    ...(startTimeoutMs !== undefined ? { startTimeoutMs } : {}),
  }
}

/**
 * Parse + validate the AIP-53 `services` array (production hosting surface).
 * One entry = one supervised service process: `name` is a unique kebab-case
 * slug, `entry` a non-empty command line, `port` an optional 1..65535 integer
 * (omitted = a service that does not listen). app NEVER executes `entry`
 * — that is the later install-time service-owner's job (see define-app.ts's
 * NOT-A-LAUNCHER note); this only carries the field through validate/freeze.
 *
 * Throws a PLAIN `Error` (no `fail`): the caller wraps it once with the
 * shared "invalid services declaration" phrase, so the message is composed
 * exactly once by the caller's `fail` factory.
 */
function serviceList(v: unknown, key: string): readonly AppService[] | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v)) {
    throw new Error(`'${key}' must be an array of { name, entry, port? } objects.`)
  }
  if (v.length < 1) {
    throw new Error(`'${key}' must declare at least one service.`)
  }
  const seen = new Set<string>()
  return v.map((entry, i) => {
    const path = `${key}[${i}]`
    if (!isRecord(entry)) {
      throw new Error(`'${path}' must be an object { name, entry, port? }.`)
    }
    const extra = Object.keys(entry).filter(
      k =>
        k !== "name" &&
        k !== "entry" &&
        k !== "command" &&
        k !== "args" &&
        k !== "cwd" &&
        k !== "port" &&
        k !== "expose" &&
        k !== "activation",
    )
    if (extra.length > 0) {
      throw new Error(
        `'${path}.${extra[0]}' is not a supported service field (expected name, entry, command, args, cwd, port, expose, activation).`,
      )
    }
    const name = entry.name
    if (typeof name !== "string" || !SERVICE_NAME_RE.test(name)) {
      throw new Error(
        `'${path}.name' must be a kebab-case slug matching /^[a-z][a-z0-9-]*$/, got ${JSON.stringify(name)}.`,
      )
    }
    if (seen.has(name)) {
      throw new Error(`two services named '${name}' — service names must be unique.`)
    }
    seen.add(name)
    const hasEntry = entry.entry !== undefined
    const hasCommand = entry.command !== undefined
    if (hasEntry && hasCommand) {
      throw new Error(`'${path}' must declare exactly one of 'entry' (legacy shell string) / 'command' (structured argv).`)
    }
    if (!hasEntry && !hasCommand) {
      throw new Error(`'${path}' must declare exactly one of 'entry' (legacy shell string) / 'command' (structured argv).`)
    }
    const command = entry.entry
    if (hasEntry && (typeof command !== "string" || command.trim() === "")) {
      throw new Error(`'${path}.entry' must be a non-empty shell command string.`)
    }
    const structuredCommand = entry.command
    if (hasCommand && (typeof structuredCommand !== "string" || structuredCommand.trim() === "")) {
      throw new Error(`'${path}.command' must be a non-empty command string.`)
    }
    const args = entry.args
    if (args !== undefined) {
      if (
        !Array.isArray(args) ||
        args.length === 0 ||
        !args.every((a): a is string => typeof a === "string")
      ) {
        throw new Error(`'${path}.args' must be a non-empty array of strings.`)
      }
      if (hasEntry) {
        throw new Error(`'${path}.args' requires a structured 'command' — not valid alongside legacy 'entry'.`)
      }
    }
    const cwd = entry.cwd
    if (cwd !== undefined && (typeof cwd !== "string" || cwd.trim() === "")) {
      throw new Error(`'${path}.cwd' must be a non-empty directory path string.`)
    }
    if (typeof cwd === "string" && !SERVICE_CWD_RE.test(cwd)) {
      throw new Error(
        cwd.startsWith("/")
          ? `'${path}.cwd' (service '${name}') must be relative to the app directory, got the absolute path ${JSON.stringify(cwd)}.`
          : `'${path}.cwd' (service '${name}') must not contain a '..' segment, got ${JSON.stringify(cwd)}.`,
      )
    }
    const port = entry.port
    if (port !== undefined) {
      if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`'${path}.port' must be an integer between 1 and 65535.`)
      }
    }
    let expose: AppServiceExpose | undefined
    if (entry.expose !== undefined) {
      if (port === undefined) {
        throw new Error(`${path}.expose requires a port`)
      }
      expose = serviceExpose(entry.expose, `${path}.expose`)
    }
    const activation =
      entry.activation !== undefined
        ? serviceActivation(entry.activation, `${path}.activation`, port !== undefined)
        : undefined
    return hasCommand
      ? {
          name,
          command: structuredCommand as string,
          ...(args !== undefined ? { args } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(port !== undefined ? { port } : {}),
          ...(expose !== undefined ? { expose } : {}),
          ...(activation !== undefined ? { activation } : {}),
        }
      : {
          name,
          entry: command as string,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(port !== undefined ? { port } : {}),
          ...(expose !== undefined ? { expose } : {}),
          ...(activation !== undefined ? { activation } : {}),
        }
  })
}

/** `parseServiceList`'s return shape — accumulated services + a fail-fast
 *  (single-element) error list, mirroring the runtime install-time caller's
 *  expected `{ services, errors }` shape. */
export interface ServiceListResult {
  readonly services: readonly AppService[]
  readonly errors: readonly string[]
}

/**
 * Public, non-throwing wrapper around `serviceList` for callers outside the
 * `normalizeManifestFields` throw-based flow (e.g. the runtime's install-time
 * `services:` validation). `undefined` AND `null` are both the no-op case
 * (`serviceList` itself only treats `undefined` as absent); any validation
 * problem is caught and surfaced as the sole entry of `errors`, matching
 * `serviceList`'s fail-fast-on-first-bad-entry behavior.
 */
export function parseServiceList(raw: unknown, key = "services"): ServiceListResult {
  if (raw === undefined || raw === null) return { services: [], errors: [] }
  try {
    return { services: serviceList(raw, key) ?? [], errors: [] }
  } catch (err) {
    return { services: [], errors: [err instanceof Error ? err.message : String(err)] }
  }
}

const STEP_ID_RE = /^[a-z][a-z0-9-]*$/
const VENDOR_STEP_KIND_RE = /^x-[a-z0-9-]+$/
const SETUP_ENV_RE = /^[A-Z_][A-Z0-9_]*$/
const SETUP_PROMPT_TYPES = ["text", "select", "boolean", "secret"] as const
const SETUP_PAIRING_DISPLAYS = ["qr", "link", "code"] as const
const SETUP_CHECK_SEVERITIES = ["required", "warn"] as const
const SETUP_STEP_KINDS = new Set([
  "cmd",
  "prompt",
  "oauth",
  "external",
  "choice",
  "auth-profile",
  "pairing",
  "check",
])
const SETUP_COMMON_STEP_KEYS = new Set(["id", "kind", "title", "description", "optional", "when"])
/** Kind-specific keys, on top of {@link SETUP_COMMON_STEP_KEYS}
 *  (`additionalProperties: false` per kind in `$defs.setupStep`). */
const SETUP_KIND_KEYS: Readonly<Record<string, readonly string[]>> = {
  cmd: ["cmd", "skip_if", "persist"],
  prompt: ["type", "prompt", "default", "guide", "options", "skip_if", "persist"],
  choice: ["prompt", "options", "default", "persist"],
  "auth-profile": ["min", "harnesses"],
  pairing: ["channel", "display", "timeout_sec", "persist"],
  oauth: ["secret_slug"],
  external: ["url", "persist"],
  check: ["check", "severity"],
}

function setupWhen(raw: unknown, path: string, fail: Fail): AppSetupWhen {
  if (!isRecord(raw)) throw fail(`'${path}' must be an object { step, equals } or { step, done }.`)
  const extra = Object.keys(raw).filter(k => k !== "step" && k !== "equals" && k !== "done")
  if (extra.length > 0) {
    throw fail(`'${path}.${extra[0]}' is not a supported when field (expected step, equals, done).`)
  }
  const step = raw.step
  if (typeof step !== "string" || step.trim() === "") {
    throw fail(`'${path}.step' must be a non-empty step id.`)
  }
  const hasEquals = raw.equals !== undefined
  const hasDone = raw.done !== undefined
  if (hasEquals === hasDone) {
    throw fail(`'${path}' must declare exactly one of 'equals' / 'done'.`)
  }
  if (hasDone && typeof raw.done !== "boolean") {
    throw fail(`'${path}.done' must be a boolean.`)
  }
  return {
    step,
    ...(hasEquals ? { equals: raw.equals } : {}),
    ...(hasDone ? { done: raw.done as boolean } : {}),
  }
}

function setupSkipIf(raw: unknown, path: string, fail: Fail): AppSetupSkipIf {
  if (!isRecord(raw)) throw fail(`'${path}' must be an object { cmd, exit_code? }.`)
  const extra = Object.keys(raw).filter(k => k !== "cmd" && k !== "exit_code")
  if (extra.length > 0) {
    throw fail(`'${path}.${extra[0]}' is not a supported skip_if field (expected cmd, exit_code).`)
  }
  const cmd = raw.cmd
  if (typeof cmd !== "string" || cmd.trim() === "") {
    throw fail(`'${path}.cmd' must be a non-empty string.`)
  }
  const exitCode = raw.exit_code
  if (exitCode !== undefined && (typeof exitCode !== "number" || !Number.isInteger(exitCode))) {
    throw fail(`'${path}.exit_code' must be an integer.`)
  }
  return { cmd, ...(exitCode !== undefined ? { exit_code: exitCode } : {}) }
}

const SETUP_GUIDE_MAX_ITEMS = 12
const SETUP_GUIDE_MAX_CHARS = 280
/** An HTML tag or a markdown link: a guide is plain text, a host never renders either. */
const SETUP_GUIDE_MARKUP_RE = /<\/?[A-Za-z!][^>]*>|\]\(/

/** `prompt.guide`: 1..12 non-empty plain-text strings of at most 280 characters. */
function setupGuide(raw: unknown, path: string, fail: Fail): string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > SETUP_GUIDE_MAX_ITEMS) {
    throw fail(`'${path}' must be an array of 1 to ${SETUP_GUIDE_MAX_ITEMS} strings.`)
  }
  raw.forEach((item, i) => {
    if (typeof item !== "string" || item.trim() === "" || item.length > SETUP_GUIDE_MAX_CHARS) {
      throw fail(`'${path}[${i}]' must be a non-empty string of at most ${SETUP_GUIDE_MAX_CHARS} characters.`)
    }
    if (SETUP_GUIDE_MARKUP_RE.test(item)) {
      throw fail(`'${path}[${i}]' must be plain text: no HTML tag and no markdown link.`)
    }
  })
  return [...(raw as string[])]
}

function setupPersist(raw: unknown, path: string, fail: Fail): AppSetupPersist {
  if (!isRecord(raw)) {
    throw fail(`'${path}' must be an object with exactly one of env, secret_slug, cmd, answer.`)
  }
  const extra = Object.keys(raw).filter(k => k !== "env" && k !== "secret_slug" && k !== "cmd" && k !== "answer")
  if (extra.length > 0) {
    throw fail(`'${path}.${extra[0]}' is not a supported persist slot (expected env, secret_slug, cmd, answer).`)
  }
  const env = raw.env
  if (env !== undefined && (typeof env !== "string" || !SETUP_ENV_RE.test(env))) {
    throw fail(`'${path}.env' must be a string matching /^[A-Z_][A-Z0-9_]*$/ (e.g. "MY_TOKEN").`)
  }
  const out: Record<string, string> = {}
  if (env !== undefined) out.env = env
  for (const slot of ["secret_slug", "cmd", "answer"] as const) {
    const v = raw[slot]
    if (v !== undefined) {
      if (typeof v !== "string" || v.trim() === "") {
        throw fail(`'${path}.${slot}' must be a non-empty string.`)
      }
      out[slot] = v
    }
  }
  return out as AppSetupPersist
}

function setupOption(raw: unknown, path: string, fail: Fail): AppSetupOption {
  if (!isRecord(raw)) throw fail(`'${path}' must be an object { value, label, description? }.`)
  const extra = Object.keys(raw).filter(k => k !== "value" && k !== "label" && k !== "description")
  if (extra.length > 0) {
    throw fail(`'${path}.${extra[0]}' is not a supported option field (expected value, label, description).`)
  }
  const value = raw.value
  if (typeof value !== "string" || value.trim() === "") {
    throw fail(`'${path}.value' must be a non-empty string.`)
  }
  const label = raw.label
  if (typeof label !== "string" || label.trim() === "") {
    throw fail(`'${path}.label' must be a non-empty string.`)
  }
  const description = raw.description
  if (description !== undefined && typeof description !== "string") {
    throw fail(`'${path}.description' must be a string.`)
  }
  return { value, label, ...(description !== undefined ? { description } : {}) }
}

function setupOptionList(
  raw: unknown,
  path: string,
  fail: Fail,
  minItems: number,
): readonly AppSetupOption[] {
  if (!Array.isArray(raw)) throw fail(`'${path}' must be an array of { value, label } objects.`)
  if (raw.length < minItems) {
    throw fail(`'${path}' must contain at least ${minItems} option${minItems === 1 ? "" : "s"}.`)
  }
  return raw.map((o, i) => setupOption(o, `${path}[${i}]`, fail))
}

function setupCheck(raw: unknown, path: string, fail: Fail): AppSetupCheck {
  if (!isRecord(raw)) throw fail(`'${path}' must be an object with exactly one of cmd / tool.`)
  const extra = Object.keys(raw).filter(k => k !== "cmd" && k !== "tool")
  if (extra.length > 0) {
    throw fail(`'${path}.${extra[0]}' is not a supported check field (expected cmd, tool).`)
  }
  const hasCmd = raw.cmd !== undefined
  const hasTool = raw.tool !== undefined
  if (hasCmd === hasTool) {
    throw fail(`'${path}' must declare exactly one of 'cmd' / 'tool'.`)
  }
  if (hasCmd) {
    const c = raw.cmd
    if (!isRecord(c)) throw fail(`'${path}.cmd' must be an object { run, exit_code? }.`)
    const cmdExtra = Object.keys(c).filter(k => k !== "run" && k !== "exit_code")
    if (cmdExtra.length > 0) {
      throw fail(`'${path}.cmd.${cmdExtra[0]}' is not a supported check.cmd field (expected run, exit_code).`)
    }
    const run = c.run
    if (typeof run !== "string" || run.trim() === "") {
      throw fail(`'${path}.cmd.run' must be a non-empty string.`)
    }
    const exitCode = c.exit_code
    if (exitCode !== undefined && (typeof exitCode !== "number" || !Number.isInteger(exitCode))) {
      throw fail(`'${path}.cmd.exit_code' must be an integer.`)
    }
    return { cmd: { run, ...(exitCode !== undefined ? { exit_code: exitCode } : {}) } }
  }
  const t = raw.tool
  if (!isRecord(t)) throw fail(`'${path}.tool' must be an object { id, args?, expect? }.`)
  const toolExtra = Object.keys(t).filter(k => k !== "id" && k !== "args" && k !== "expect")
  if (toolExtra.length > 0) {
    throw fail(`'${path}.tool.${toolExtra[0]}' is not a supported check.tool field (expected id, args, expect).`)
  }
  const id = t.id
  if (typeof id !== "string" || id.trim() === "") {
    throw fail(`'${path}.tool.id' must be a non-empty string.`)
  }
  for (const key of ["args", "expect"] as const) {
    const v = t[key]
    if (v !== undefined && !isRecord(v)) {
      throw fail(`'${path}.tool.${key}' must be an object.`)
    }
  }
  return {
    tool: {
      id,
      ...(isRecord(t.args) ? { args: t.args } : {}),
      ...(isRecord(t.expect) ? { expect: t.expect } : {}),
    },
  }
}

/** How urgently a declared event reaches a subscriber (AIP-53 `events[].urgency`). Default `next-turn`. */
export const APP_EVENT_URGENCIES: readonly AppEventUrgency[] = ["fyi", "next-turn", "steer", "interrupt"]

/** Event names an app may declare: lowercase, no `/` (the bus type is `app:<appId>/<name>`). */
export const APP_EVENT_NAME_RE = /^[a-z][a-z0-9._-]{0,63}$/

/** Validate the AIP-53 `events[]` array: `{ name, description, payloadSchema? }`,
 *  unique names, closed key set. Absent or null = no events. */
function eventList(v: unknown, key: string, fail: Fail): readonly AppEventDecl[] | undefined {
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v)) throw fail(`'${key}' must be an array of event declarations.`)
  const seen = new Set<string>()
  return v.map((e, i) => {
    const path = `${key}[${i}]`
    if (!isRecord(e)) throw fail(`'${path}' must be an object { name, description, payloadSchema?, urgency? }.`)
    const extra = Object.keys(e).find(k => k !== "name" && k !== "description" && k !== "payloadSchema" && k !== "urgency")
    if (extra !== undefined) throw fail(`'${path}.${extra}' is not a supported event field.`)
    if (typeof e.name !== "string" || !APP_EVENT_NAME_RE.test(e.name)) {
      throw fail(`'${path}.name' must match ${APP_EVENT_NAME_RE.source} (lowercase, no '/').`)
    }
    if (seen.has(e.name)) throw fail(`two events named '${e.name}' - event names must be unique.`)
    seen.add(e.name)
    if (typeof e.description !== "string" || e.description.trim() === "") {
      throw fail(`'${path}.description' must be a non-empty string.`)
    }
    if (e.payloadSchema !== undefined && !isRecord(e.payloadSchema)) {
      throw fail(`'${path}.payloadSchema' must be a JSON Schema object.`)
    }
    if (e.urgency !== undefined && !APP_EVENT_URGENCIES.includes(e.urgency as AppEventUrgency)) {
      throw fail(`'${path}.urgency' must be one of ${APP_EVENT_URGENCIES.join(", ")}.`)
    }
    return {
      name: e.name,
      description: e.description,
      ...(e.urgency !== undefined ? { urgency: e.urgency as AppEventUrgency } : {}),
      ...(e.payloadSchema !== undefined ? { payloadSchema: e.payloadSchema } : {}),
    } as AppEventDecl
  })
}

/**
 * Parse + validate the AIP-53 `setup[]` array's SHAPE: array-ness, one
 * record per step, the per-kind required/optional keys of
 * `$defs.setupStep` (`additionalProperties: false` everywhere but vendor
 * `x-*` steps), and the `when` / `skip_if` / `persist` / `options` /
 * `check` sub-shapes. The pipeline-wide RULE 10 checks — non-empty,
 * unique step ids, `when.step` naming an EARLIER step, exactly one
 * `persist` slot, `choice.default` among its options, no
 * `persist.answer` on `type: secret` — live in `defineApp`
 * (define-app.ts), which every authoring AND loading path re-runs.
 * Nothing here is ever executed: `cmd`/`check.cmd` are carried as plain
 * strings.
 */
export const APP_ROUTINE_ID_RE = /^[a-z][a-z0-9-]*$/

/** Validate the `routines[]` field (AIP-41 routines, declared per AIP-53): non-empty, strict `{ id, path }`, unique ids, a
 *  relative `path` with no `..` segment that ends in `ROUTINE.md`. No I/O. */
function routineList(v: unknown, key: string, fail: Fail): readonly AppRoutineDecl[] | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.length === 0) throw fail(`'${key}' must be a non-empty array of { id, path }.`)
  const seen = new Set<string>()
  return v.map((e, i) => {
    const path = `${key}[${i}]`
    if (!isRecord(e)) throw fail(`'${path}' must be an object { id, path }.`)
    const extra = Object.keys(e).find(k => k !== "id" && k !== "path")
    if (extra !== undefined) throw fail(`'${path}.${extra}' is not a supported routine field.`)
    if (typeof e.id !== "string" || !APP_ROUTINE_ID_RE.test(e.id)) {
      throw fail(`'${path}.id' must match ${APP_ROUTINE_ID_RE.source}.`)
    }
    if (seen.has(e.id)) throw fail(`two routines with id '${e.id}' - routine ids must be unique.`)
    seen.add(e.id)
    if (
      typeof e.path !== "string" ||
      e.path.startsWith("/") ||
      e.path.split("/").includes("..") ||
      !e.path.endsWith("ROUTINE.md")
    ) {
      throw fail(`'${path}.path' must be relative, have no '..' segment and end in ROUTINE.md.`)
    }
    return { id: e.id, path: e.path }
  })
}

/** Validate the `approvals` field: `{ categories?: { <kind or target>: <category> }, controls?: [<kind or target>] }`, closed key set,
 *  known categories, no whitespace in a key. No I/O: the host checks the targets at install. */
function approvalsDecl(v: unknown, key: string, fail: Fail): AppApprovalsDecl | undefined {
  if (v === undefined || v === null) return undefined
  if (!isRecord(v)) throw fail(`'${key}' must be an object { categories?, controls? }.`)
  const extra = Object.keys(v).find(k => k !== "categories" && k !== "controls")
  if (extra !== undefined) throw fail(`'${key}.${extra}' is not a supported approvals field.`)
  const name = (s: unknown, path: string): string => {
    if (typeof s !== "string" || s === "" || /\s/.test(s)) throw fail(`'${path}' must be a non-empty kind or target id with no whitespace.`)
    return s
  }
  let categories: Record<string, AppApprovalCategory> | undefined
  if (v.categories !== undefined) {
    if (!isRecord(v.categories)) throw fail(`'${key}.categories' must be an object of <kind or target>: <category>.`)
    categories = {}
    for (const [k, c] of Object.entries(v.categories)) {
      name(k, `${key}.categories key`)
      if (typeof c !== "string" || !(APP_APPROVAL_CATEGORIES as readonly string[]).includes(c)) {
        throw fail(`'${key}.categories.${k}' must be one of ${APP_APPROVAL_CATEGORIES.join(", ")}.`)
      }
      categories[k] = c as AppApprovalCategory
    }
  }
  let controls: string[] | undefined
  if (v.controls !== undefined) {
    if (!Array.isArray(v.controls)) throw fail(`'${key}.controls' must be an array of kinds or targets.`)
    controls = [...new Set(v.controls.map((c, i) => name(c, `${key}.controls[${i}]`)))]
  }
  return { ...(categories ? { categories } : {}), ...(controls ? { controls } : {}) }
}

function setupList(v: unknown, key: string, fail: Fail): readonly AppSetupStep[] | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v)) {
    throw fail(`'${key}' must be an array of setup step objects.`)
  }
  if (v.length < 1) {
    throw fail(`'${key}' must declare at least one step when present.`)
  }
  return v.map((entry, i) => setupStep(entry, `${key}[${i}]`, fail))
}

function setupStep(entry: unknown, path: string, fail: Fail): AppSetupStep {
  if (!isRecord(entry)) {
    throw fail(`'${path}' must be a setup step object.`)
  }
  const id = entry.id
  if (typeof id !== "string" || !STEP_ID_RE.test(id)) {
    throw fail(
      `'${path}.id' must be a kebab-case slug matching /^[a-z][a-z0-9-]*$/, got ${JSON.stringify(id)}.`,
    )
  }
  const kind = entry.kind
  if (typeof kind !== "string" || (!SETUP_STEP_KINDS.has(kind) && !VENDOR_STEP_KIND_RE.test(kind))) {
    throw fail(
      `'${path}.kind' must be one of ${[...SETUP_STEP_KINDS].map(k => `"${k}"`).join(", ")} or a vendor "x-*" kind, got ${JSON.stringify(kind)}.`,
    )
  }

  const common: {
    id: string
    title?: string
    description?: string
    optional?: boolean
    when?: AppSetupWhen
  } = { id }
  const title = entry.title
  if (title !== undefined && (typeof title !== "string" || title.trim() === "")) {
    throw fail(`'${path}.title' must be a non-empty string.`)
  }
  if (title !== undefined) common.title = title
  const description = entry.description
  if (description !== undefined && typeof description !== "string") {
    throw fail(`'${path}.description' must be a string.`)
  }
  if (description !== undefined) common.description = description
  const optional = entry.optional
  if (optional !== undefined && typeof optional !== "boolean") {
    throw fail(`'${path}.optional' must be a boolean.`)
  }
  if (optional !== undefined) common.optional = optional
  if (entry.when !== undefined) common.when = setupWhen(entry.when, `${path}.when`, fail)

  // Vendor `x-*` steps are the ONE open shape in APP.md — carried
  // verbatim, only `id`/`kind` validated here. A host that does not
  // implement the kind fails closed with `setup_unsupported_step`; that
  // is the SETUP ENGINE's job, never app's (app never runs a
  // step).
  if (!SETUP_STEP_KINDS.has(kind)) {
    return { ...entry, ...common, kind } as AppSetupVendorStep
  }

  const allowed = new Set([...SETUP_COMMON_STEP_KEYS, ...(SETUP_KIND_KEYS[kind] ?? [])])
  const extra = Object.keys(entry).filter(k => !allowed.has(k))
  if (extra.length > 0) {
    throw fail(`'${path}.${extra[0]}' is not a supported '${kind}' setup step field.`)
  }

  switch (kind) {
    case "cmd": {
      const cmd = entry.cmd
      if (typeof cmd !== "string" || cmd.trim() === "") {
        throw fail(`'${path}.cmd' must be a non-empty string.`)
      }
      return {
        ...common,
        kind,
        cmd,
        ...(entry.skip_if !== undefined ? { skip_if: setupSkipIf(entry.skip_if, `${path}.skip_if`, fail) } : {}),
        ...(entry.persist !== undefined ? { persist: setupPersist(entry.persist, `${path}.persist`, fail) } : {}),
      }
    }
    case "prompt": {
      const prompt = entry.prompt
      if (typeof prompt !== "string" || prompt.trim() === "") {
        throw fail(`'${path}.prompt' must be a non-empty string.`)
      }
      const type = entry.type
      if (type !== undefined && !(SETUP_PROMPT_TYPES as readonly unknown[]).includes(type)) {
        throw fail(
          `'${path}.type' must be one of ${SETUP_PROMPT_TYPES.map(t => `"${t}"`).join(", ")}, got ${JSON.stringify(type)}.`,
        )
      }
      return {
        ...common,
        kind,
        prompt,
        ...(type !== undefined ? { type: type as "text" | "select" | "boolean" | "secret" } : {}),
        // `default` is ANY JSON value (schema: `"default": {}`) — carried verbatim.
        ...("default" in entry ? { default: entry.default } : {}),
        ...(entry.guide !== undefined ? { guide: setupGuide(entry.guide, `${path}.guide`, fail) } : {}),
        ...(entry.options !== undefined
          ? { options: setupOptionList(entry.options, `${path}.options`, fail, 1) }
          : {}),
        ...(entry.skip_if !== undefined ? { skip_if: setupSkipIf(entry.skip_if, `${path}.skip_if`, fail) } : {}),
        ...(entry.persist !== undefined ? { persist: setupPersist(entry.persist, `${path}.persist`, fail) } : {}),
      }
    }
    case "choice": {
      for (const req of ["prompt", "options", "default"] as const) {
        if (entry[req] === undefined) {
          throw fail(`'${path}.${req}' is required on a 'choice' step.`)
        }
      }
      const prompt = entry.prompt
      if (typeof prompt !== "string" || prompt.trim() === "") {
        throw fail(`'${path}.prompt' must be a non-empty string.`)
      }
      const options = setupOptionList(entry.options, `${path}.options`, fail, 2)
      const def = entry.default
      if (typeof def !== "string" || def.trim() === "") {
        throw fail(`'${path}.default' must be a non-empty string (the 'value' of one option).`)
      }
      return {
        ...common,
        kind,
        prompt,
        options,
        default: def,
        ...(entry.persist !== undefined ? { persist: setupPersist(entry.persist, `${path}.persist`, fail) } : {}),
      }
    }
    case "auth-profile": {
      const min = entry.min
      if (min !== undefined && (typeof min !== "number" || !Number.isInteger(min) || min < 1)) {
        throw fail(`'${path}.min' must be an integer of at least 1.`)
      }
      const harnesses = entry.harnesses
      if (
        harnesses !== undefined &&
        (!Array.isArray(harnesses) || !harnesses.every(h => typeof h === "string" && h.trim() !== ""))
      ) {
        throw fail(`'${path}.harnesses' must be an array of non-empty strings.`)
      }
      return {
        ...common,
        kind,
        ...(min !== undefined ? { min } : {}),
        ...(harnesses !== undefined ? { harnesses: [...harnesses] as string[] } : {}),
      }
    }
    case "pairing": {
      for (const req of ["channel"] as const) {
        if (entry[req] === undefined) {
          throw fail(`'${path}.${req}' is required on a 'pairing' step.`)
        }
      }
      const channel = entry.channel
      if (typeof channel !== "string" || channel.trim() === "") {
        throw fail(`'${path}.channel' must be a non-empty string.`)
      }
      const display = entry.display
      if (display !== undefined && !(SETUP_PAIRING_DISPLAYS as readonly unknown[]).includes(display)) {
        throw fail(
          `'${path}.display' must be one of ${SETUP_PAIRING_DISPLAYS.map(d => `"${d}"`).join(", ")}, got ${JSON.stringify(display)}.`,
        )
      }
      const timeout = entry.timeout_sec
      if (timeout !== undefined && (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1)) {
        throw fail(`'${path}.timeout_sec' must be an integer of at least 1.`)
      }
      return {
        ...common,
        kind,
        channel,
        ...(display !== undefined ? { display: display as "qr" | "link" | "code" } : {}),
        ...(timeout !== undefined ? { timeout_sec: timeout } : {}),
        ...(entry.persist !== undefined ? { persist: setupPersist(entry.persist, `${path}.persist`, fail) } : {}),
      }
    }
    case "oauth": {
      const secretSlug = entry.secret_slug
      if (typeof secretSlug !== "string" || secretSlug.trim() === "") {
        throw fail(`'${path}.secret_slug' must be a non-empty string.`)
      }
      return { ...common, kind, secret_slug: secretSlug }
    }
    case "external": {
      const url = entry.url
      if (typeof url !== "string" || !url.startsWith("https://") || url.trim() === "") {
        throw fail(`'${path}.url' must be a non-empty 'https://' URL, got ${JSON.stringify(url)}.`)
      }
      return {
        ...common,
        kind,
        url,
        ...(entry.persist !== undefined ? { persist: setupPersist(entry.persist, `${path}.persist`, fail) } : {}),
      }
    }
    case "check": {
      if (entry.check === undefined) {
        throw fail(`'${path}.check' is required on a 'check' step.`)
      }
      const severity = entry.severity
      if (severity !== undefined && !(SETUP_CHECK_SEVERITIES as readonly unknown[]).includes(severity)) {
        throw fail(
          `'${path}.severity' must be one of ${SETUP_CHECK_SEVERITIES.map(s => `"${s}"`).join(", ")}, got ${JSON.stringify(severity)}.`,
        )
      }
      return {
        ...common,
        kind,
        check: setupCheck(entry.check, `${path}.check`, fail),
        ...(severity !== undefined ? { severity: severity as "required" | "warn" } : {}),
      }
    }
    default:
      throw fail(`'${path}.kind' ${JSON.stringify(kind)} is not implemented.`)
  }
}

export function normalizeManifestFields(
  input: ManifestFieldsInput,
  declared: DeclaredIds,
  fail: Fail,
): NormalizedManifestFields {
  let placement: AppPlacement = "any"
  if (input.placement !== undefined) {
    if (typeof input.placement !== "string" || !APP_PLACEMENTS.includes(input.placement as AppPlacement)) {
      throw fail(
        `'placement' must be one of ${APP_PLACEMENTS.map(p => `"${p}"`).join(", ")}, got ${JSON.stringify(input.placement)}.`,
      )
    }
    placement = input.placement as AppPlacement
  }

  let requires: readonly string[] | undefined
  let requirements: AppRequirements = { browser: false, fs: false, gpu: false, secrets: [], apps: [] }
  let appRequirements: readonly AppRequirement[] = []
  const r = input.requires
  if (r !== undefined) {
    if (Array.isArray(r)) {
      appRequirements = requiredApps(r, fail)
      requires = [...r] as string[]
      requirements = { ...requirements, apps: requires }
    } else if (isRecord(r)) {
      const extra = Object.keys(r).find(k => !REQUIRES_KEYS.has(k))
      if (extra !== undefined) {
        throw fail(`'requires.${extra}' is not a supported requires field (expected ${[...REQUIRES_KEYS].join(", ")}).`)
      }
      const apps = requiredApps(r, fail)
      const agentproto = r.agentproto
      if (agentproto !== undefined && (typeof agentproto !== "string" || !isRelease(agentproto))) {
        throw fail(
          `'requires.agentproto' must be a quoted release such as "2.1.0" (the oldest one the app runs on, not a range), got ${JSON.stringify(agentproto)}.`,
        )
      }
      requirements = {
        ...(agentproto !== undefined ? { agentproto } : {}),
        browser: bool(r.browser, "requires.browser", fail),
        fs: bool(r.fs, "requires.fs", fail),
        gpu: bool(r.gpu, "requires.gpu", fail),
        secrets: stringList(r.secrets, "requires.secrets", fail),
        apps: apps.map(e => e.id),
      }
      appRequirements = apps
      // The flat list drives apply/unapply ordering: hard dependencies only.
      const hard = apps.filter(e => e.optional !== true).map(e => e.id)
      if (hard.length > 0) requires = hard
    } else {
      throw fail(REQUIRES_SHAPE)
    }
  }

  let exposes: AppExposes = { agents: [], workflows: [] }
  if (input.exposes !== undefined) {
    if (!isRecord(input.exposes)) throw fail("'exposes' must be an object { agents, workflows, prefix, tools, resources }.")
    const agents = stringList(input.exposes.agents, "exposes.agents", fail)
    const workflows = stringList(input.exposes.workflows, "exposes.workflows", fail)
    for (const id of agents) {
      if (!declared.agents.includes(id)) {
        throw fail(
          `'exposes.agents' names '${id}' but the app declares no such agent. Declared: [${declared.agents.join(", ") || "none"}].`,
        )
      }
    }
    for (const id of workflows) {
      if (!declared.workflows.includes(id)) {
        throw fail(
          `'exposes.workflows' names '${id}' but the app declares no such workflow. Declared: [${declared.workflows.join(", ") || "none"}].`,
        )
      }
    }
    const exposed = parseExposedTools(input.exposes.tools, input.exposes.prefix, fail, {}, input.exposes.resources)
    exposes = {
      agents,
      workflows,
      ...(exposed.prefix !== undefined ? { prefix: exposed.prefix } : {}),
      ...(exposed.tools.length > 0 ? { tools: exposed.tools } : {}),
      ...(exposed.resources !== undefined && exposed.resources.length > 0 ? { resources: exposed.resources } : {}),
    }
  }

  let accepts: AppAccepts = { tasks: false }
  if (input.accepts !== undefined) {
    if (!isRecord(input.accepts)) throw fail("'accepts' must be an object { tasks }.")
    accepts = { tasks: bool(input.accepts.tasks, "accepts.tasks", fail) }
  }

  // `services[]` validation is shared with the install-time launcher
  // (packages/runtime/src/apps/tools.ts's parseAppServices), which reports an
  // "invalid services declaration" error. The loader is the FIRST validator
  // on the app_install path, so it carries the same phrase — a malformed
  // block fails the install with ONE recognizable message whichever gate
  // sees it first.
  let services: readonly AppService[] | undefined
  try {
    services = serviceList(input.services, "services")
  } catch (err) {
    // serviceList throws a plain Error, so the phrase is composed exactly
    // ONCE here by the shared `fail` factory (no double prefix).
    throw fail(
      `invalid services declaration — ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  // `setup[]` shape validation (AIP-53): per-kind keys/types plus the
  // `when`/`skip_if`/`persist`/`options`/`check` sub-shapes. The
  // pipeline-wide rule-10 checks run in `defineApp` (define-app.ts),
  // which every authoring AND loading path re-runs.
  const setup = setupList(input.setup, "setup", fail)
  const routines = routineList(input.routines, "routines", fail)
  const events = eventList(input.events, "events", fail)
  const approvals = approvalsDecl(input.approvals, "approvals", fail)
  const moduleSlots = parseModuleSlots(input.moduleSlots, fail)
  const moduleOf = parseModuleOf(
    input.moduleOf,
    {
      requiredApps: appRequirements.map(e => e.id),
      toolIds: (exposes.tools ?? []).map(t => t.id),
      workflowIds: exposes.workflows,
    },
    fail,
  )

  return { placement, requires, requirements, appRequirements, exposes, accepts, services, setup, events, routines, approvals, moduleSlots, moduleOf }
}
