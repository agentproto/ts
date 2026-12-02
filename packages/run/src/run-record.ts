/**
 * AIP-58 §1 generic run resource, stored at `<runsRoot>/<runId>/run.json`.
 *
 * Unlike `WorkflowRun` (the workflow runner's own record), a `RunRecord` is
 * the spec's host-neutral shape: any host can record an app, routine, tool or
 * workflow run with it, and link a child run to its parent (§7 Nesting).
 *
 * - Writes are atomic (temp file, then rename).
 * - Reads validate the file against the AIP-58 run shape; a record read back
 *   is never trusted blindly.
 * - Status changes follow the §2 state machine; terminal runs are immutable.
 */

import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { readdir, readFile, realpath, stat } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

import { ensureRunWorkspace, runWorkspacePaths } from "./run-workspace.js"
import { writeFileAtomic } from "./workflow-run-store.js"

export type RunKind = "workflow" | "app" | "routine" | "tool"

export type RunStatus = "pending" | "running" | "succeeded" | "failed" | "suspended" | "cancelled"

export interface RunRef {
  id: string
  version?: string
  contentSha?: string
}

export interface RunError {
  code: string
  message: string
  stepId?: string
  cause?: unknown
}

export interface RunSpend {
  amount: number
  currency: string
  unit?: string
}

export interface RunArtifactEntry {
  key: string
  /** Relative to the run workspace root. */
  path: string
  sha256: string
  size: number
  contentType?: string
  stepId: string
}

export interface RunStepRecord {
  stepId: string
  status: RunStatus | "skipped"
  driver?: { kind: string; harness?: string; model?: string; sessionId?: string }
  startedAt?: string
  endedAt?: string
  output?: unknown
  suspend?: { reason: string; prompt?: string; schema?: Record<string, unknown> }
  error?: RunError
  hint?: string
  spend?: RunSpend
}

export interface RunRecord {
  runId: string
  kind: RunKind
  ref: RunRef
  input: unknown
  parentRunId?: string
  /** Equal to `runId` when this run has no parent. */
  rootRunId: string
  status: RunStatus
  steps: RunStepRecord[]
  createdAt: string
  startedAt?: string
  endedAt?: string
  runner: { hostId: string }
  spend?: RunSpend
  output?: unknown
  artifacts: RunArtifactEntry[]
  error?: RunError
}

export const RUN_KINDS: readonly RunKind[] = ["workflow", "app", "routine", "tool"]
export const RUN_STATUSES: readonly RunStatus[] = [
  "pending",
  "running",
  "succeeded",
  "failed",
  "suspended",
  "cancelled",
]

/** AIP-58 §2. `suspended` leaves only to `running` (resume); terminal states leave nowhere. */
export const RUN_STATUS_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  pending: ["running", "failed", "cancelled"],
  running: ["succeeded", "failed", "suspended", "cancelled"],
  suspended: ["running", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled"
}

export function canTransitionRunStatus(from: RunStatus, to: RunStatus): boolean {
  return RUN_STATUS_TRANSITIONS[from].includes(to)
}

export type RunRecordErrorCode =
  | "invalid-run-id"
  | "invalid-record"
  | "already-exists"
  | "not-found"
  | "illegal-transition"
  | "terminal-immutable"
  | "parent-not-found"
  | "invalid-artifact"

export class RunRecordError extends Error {
  readonly code: RunRecordErrorCode
  constructor(code: RunRecordErrorCode, message: string) {
    super(message)
    this.name = "RunRecordError"
    this.code = code
  }
}

const SAFE_RUN_ID = /^[A-Za-z0-9_-]{1,128}$/
const SHA256_RE = /^[a-f0-9]{64}$/

export function runRecordPath(runsRoot: string, runId: string): string {
  assertSafeRunId(runId)
  return join(runWorkspacePaths(runsRoot, runId).root, "run.json")
}

function assertSafeRunId(runId: string): void {
  if (typeof runId !== "string" || !SAFE_RUN_ID.test(runId)) {
    throw new RunRecordError("invalid-run-id", `invalid runId ${JSON.stringify(runId)}: expected 1-128 chars of [A-Za-z0-9_-]`)
  }
}

// ── Validation ───────────────────────────────────────────────────────

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

const RFC3339_RE = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/

/** Strict RFC 3339 date-time (the schema's `format: date-time`). */
function isIsoDate(v: unknown): v is string {
  if (typeof v !== "string" || !RFC3339_RE.test(v) || Number.isNaN(Date.parse(v))) return false
  // Reject calendar dates that Date.parse rolls over (e.g. February 30).
  const [y, m, d] = v.slice(0, 10).split("-").map(Number) as [number, number, number]
  const probe = new Date(Date.UTC(y, m - 1, d))
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d
}

function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.length > 0
}

function checkKeys(where: string, o: Record<string, unknown>, allowed: readonly string[], errs: string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) errs.push(`${where}: unknown field "${k}"`)
}

function checkError(where: string, v: unknown, errs: string[]): void {
  if (!isObject(v)) return void errs.push(`${where}: expected an object`)
  checkKeys(where, v, ["code", "message", "stepId", "cause"], errs)
  if (!nonEmpty(v.code)) errs.push(`${where}.code: expected a non-empty string`)
  if (typeof v.message !== "string") errs.push(`${where}.message: expected a string`)
  if (v.stepId !== undefined && typeof v.stepId !== "string") errs.push(`${where}.stepId: expected a string`)
}

function checkSpend(where: string, v: unknown, errs: string[]): void {
  if (!isObject(v)) return void errs.push(`${where}: expected an object`)
  checkKeys(where, v, ["amount", "currency", "unit"], errs)
  if (typeof v.amount !== "number" || !Number.isFinite(v.amount)) errs.push(`${where}.amount: expected a number`)
  if (!nonEmpty(v.currency)) errs.push(`${where}.currency: expected a non-empty string`)
  if (v.unit !== undefined && typeof v.unit !== "string") errs.push(`${where}.unit: expected a string`)
}

function checkArtifact(where: string, v: unknown, errs: string[]): void {
  if (!isObject(v)) return void errs.push(`${where}: expected an object`)
  checkKeys(where, v, ["key", "path", "sha256", "size", "contentType", "stepId"], errs)
  if (!nonEmpty(v.key)) errs.push(`${where}.key: expected a non-empty string`)
  if (!nonEmpty(v.path)) errs.push(`${where}.path: expected a non-empty string`)
  if (typeof v.sha256 !== "string" || !SHA256_RE.test(v.sha256)) errs.push(`${where}.sha256: expected 64 lowercase hex chars`)
  if (!Number.isInteger(v.size) || (v.size as number) < 0) errs.push(`${where}.size: expected a non-negative integer`)
  if (v.contentType !== undefined && typeof v.contentType !== "string") errs.push(`${where}.contentType: expected a string`)
  if (!nonEmpty(v.stepId)) errs.push(`${where}.stepId: expected a non-empty string`)
}

function checkStep(where: string, v: unknown, errs: string[]): void {
  if (!isObject(v)) return void errs.push(`${where}: expected an object`)
  checkKeys(where, v, ["stepId", "status", "driver", "startedAt", "endedAt", "output", "suspend", "error", "hint", "spend"], errs)
  if (!nonEmpty(v.stepId)) errs.push(`${where}.stepId: expected a non-empty string`)
  if (v.status !== "skipped" && !RUN_STATUSES.includes(v.status as RunStatus)) errs.push(`${where}.status: unknown status`)
  if (v.driver !== undefined) {
    if (!isObject(v.driver) || !nonEmpty(v.driver.kind)) errs.push(`${where}.driver: expected an object with a kind`)
    else checkKeys(`${where}.driver`, v.driver, ["kind", "harness", "model", "sessionId"], errs)
  }
  if (v.startedAt !== undefined && !isIsoDate(v.startedAt)) errs.push(`${where}.startedAt: expected a date-time`)
  if (v.endedAt !== undefined && !isIsoDate(v.endedAt)) errs.push(`${where}.endedAt: expected a date-time`)
  if (v.suspend !== undefined) {
    if (!isObject(v.suspend) || !nonEmpty(v.suspend.reason)) errs.push(`${where}.suspend: expected an object with a reason`)
    else checkKeys(`${where}.suspend`, v.suspend, ["reason", "prompt", "schema"], errs)
  }
  if (v.error !== undefined) checkError(`${where}.error`, v.error, errs)
  if (v.hint !== undefined && typeof v.hint !== "string") errs.push(`${where}.hint: expected a string`)
  if (v.spend !== undefined) checkSpend(`${where}.spend`, v.spend, errs)
}

/** Validate `value` against the AIP-58 run resource. Throws `RunRecordError("invalid-record")`. */
export function validateRunRecord(value: unknown): RunRecord {
  const errs: string[] = []
  if (!isObject(value)) throw new RunRecordError("invalid-record", "run record: expected an object")
  const v = value
  checkKeys("run", v, [
    "runId", "kind", "ref", "input", "parentRunId", "rootRunId", "status", "steps",
    "createdAt", "startedAt", "endedAt", "runner", "spend", "output", "artifacts", "error",
  ], errs)
  if (!nonEmpty(v.runId) || !SAFE_RUN_ID.test(v.runId)) errs.push("runId: expected 1-128 chars of [A-Za-z0-9_-]")
  if (!RUN_KINDS.includes(v.kind as RunKind)) errs.push("kind: expected workflow | app | routine | tool")
  if (!isObject(v.ref) || !nonEmpty(v.ref.id)) errs.push("ref: expected an object with a non-empty id")
  else {
    checkKeys("ref", v.ref, ["id", "version", "contentSha"], errs)
    if (v.ref.version !== undefined && typeof v.ref.version !== "string") errs.push("ref.version: expected a string")
    if (v.ref.contentSha !== undefined && (typeof v.ref.contentSha !== "string" || !SHA256_RE.test(v.ref.contentSha)))
      errs.push("ref.contentSha: expected 64 lowercase hex chars")
  }
  if (!("input" in v)) errs.push("input: required")
  if (v.parentRunId !== undefined && typeof v.parentRunId !== "string") errs.push("parentRunId: expected a string")
  if (!nonEmpty(v.rootRunId)) errs.push("rootRunId: expected a non-empty string")
  else if (v.parentRunId === undefined && v.rootRunId !== v.runId) errs.push("rootRunId: must equal runId when there is no parentRunId")
  if (!RUN_STATUSES.includes(v.status as RunStatus)) errs.push("status: unknown status")
  if (!Array.isArray(v.steps)) errs.push("steps: expected an array")
  else v.steps.forEach((s, i) => checkStep(`steps[${i}]`, s, errs))
  if (!isIsoDate(v.createdAt)) errs.push("createdAt: expected a date-time")
  if (v.startedAt !== undefined && !isIsoDate(v.startedAt)) errs.push("startedAt: expected a date-time")
  if (v.endedAt !== undefined && !isIsoDate(v.endedAt)) errs.push("endedAt: expected a date-time")
  if (!isObject(v.runner) || !nonEmpty(v.runner.hostId)) errs.push("runner: expected an object with a non-empty hostId")
  else checkKeys("runner", v.runner, ["hostId"], errs)
  if (v.spend !== undefined) checkSpend("spend", v.spend, errs)
  if (!Array.isArray(v.artifacts)) errs.push("artifacts: expected an array")
  else v.artifacts.forEach((a, i) => checkArtifact(`artifacts[${i}]`, a, errs))
  if (v.error !== undefined) checkError("error", v.error, errs)
  if (errs.length > 0) throw new RunRecordError("invalid-record", `invalid run record: ${errs.join("; ")}`)
  return v as unknown as RunRecord
}

// ── Store ────────────────────────────────────────────────────────────

async function writeRecord(runsRoot: string, record: RunRecord): Promise<void> {
  const path = runRecordPath(runsRoot, record.runId)
  await writeFileAtomic(path, runWorkspacePaths(runsRoot, record.runId).root, `${JSON.stringify(record, null, 2)}\n`)
}

/**
 * Read `<runsRoot>/<runId>/run.json`. Returns `undefined` when there is no
 * such run; throws `RunRecordError("invalid-record")` when the file exists
 * but is not valid JSON, fails validation, or belongs to another runId.
 */
export async function readRunRecord(runsRoot: string, runId: string): Promise<RunRecord | undefined> {
  const path = runRecordPath(runsRoot, runId)
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new RunRecordError("invalid-record", `run record ${path} is not valid JSON`)
  }
  const record = validateRunRecord(parsed)
  if (record.runId !== runId) {
    throw new RunRecordError("invalid-record", `run record ${path} declares runId ${record.runId}, expected ${runId}`)
  }
  return record
}

export interface CreateRunRecordInput {
  /** Omit to generate one. */
  runId?: string
  kind: RunKind
  ref: RunRef
  /** The validated input snapshot. */
  input: unknown
  /** Makes this a child run; its `rootRunId` is inherited from the parent. */
  parentRunId?: string
  /** The host process/instance that owns this run. */
  hostId: string
  /** Clock override, for tests. */
  now?: () => Date
}

/**
 * Create a `pending` run: allocates its workspace and writes `run.json`.
 * A child (`parentRunId` set) must name an existing parent and inherits its
 * `rootRunId`; a root run's `rootRunId` is its own `runId`.
 */
export async function createRunRecord(runsRoot: string, input: CreateRunRecordInput): Promise<RunRecord> {
  const runId = input.runId ?? randomUUID()
  assertSafeRunId(runId)
  if (await readRunRecord(runsRoot, runId)) {
    throw new RunRecordError("already-exists", `run ${runId} already exists`)
  }
  let rootRunId = runId
  if (input.parentRunId !== undefined) {
    const parent = await readRunRecord(runsRoot, input.parentRunId)
    if (parent === undefined) throw new RunRecordError("parent-not-found", `parent run ${input.parentRunId} does not exist`)
    rootRunId = parent.rootRunId
  }
  const record: RunRecord = {
    runId,
    kind: input.kind,
    ref: input.ref,
    // JSON drops `undefined`; store `null` so the record stays valid on read.
    input: input.input === undefined ? null : input.input,
    ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
    rootRunId,
    status: "pending",
    steps: [],
    createdAt: (input.now?.() ?? new Date()).toISOString(),
    runner: { hostId: input.hostId },
    artifacts: [],
  }
  validateRunRecord(record)
  ensureRunWorkspace(runsRoot, runId)
  await writeRecord(runsRoot, record)
  return record
}

export interface RunRecordPatch {
  status?: RunStatus
  steps?: RunStepRecord[]
  output?: unknown
  error?: RunError
  spend?: RunSpend
  /** Clock override, for tests. */
  now?: () => Date
}

/**
 * Apply a patch to a run. A status change must be a legal §2 transition
 * (`RunRecordError("illegal-transition")` otherwise); a terminal run accepts
 * no change at all (`"terminal-immutable"`). `startedAt` is stamped on the
 * first move to `running`, `endedAt` on a move to a terminal state.
 *
 * Note for hosts: AIP-58 section 9 makes `run.cancel` on an already-terminal
 * run a successful no-op, but this primitive throws `terminal-immutable` for
 * it. A host implementing `run.cancel` must read the record first and return
 * it unchanged when it is already terminal.
 */
export async function updateRunRecord(runsRoot: string, runId: string, patch: RunRecordPatch): Promise<RunRecord> {
  const current = await readRunRecord(runsRoot, runId)
  if (current === undefined) throw new RunRecordError("not-found", `run ${runId} does not exist`)
  if (isTerminalRunStatus(current.status)) {
    throw new RunRecordError("terminal-immutable", `run ${runId} is ${current.status} and can no longer change`)
  }
  const at = (patch.now?.() ?? new Date()).toISOString()
  const next: RunRecord = { ...current }
  if (patch.status !== undefined && patch.status !== current.status) {
    if (!canTransitionRunStatus(current.status, patch.status)) {
      throw new RunRecordError("illegal-transition", `run ${runId}: illegal status transition ${current.status} -> ${patch.status}`)
    }
    next.status = patch.status
    if (patch.status === "running" && next.startedAt === undefined) next.startedAt = at
    if (isTerminalRunStatus(patch.status)) next.endedAt = at
  }
  if (patch.steps !== undefined) next.steps = patch.steps
  if ("output" in patch) next.output = patch.output
  if (patch.error !== undefined) next.error = patch.error
  if (patch.spend !== undefined) next.spend = patch.spend
  validateRunRecord(next)
  await writeRecord(runsRoot, next)
  return next
}

/** Direct children of `runId` (records whose `parentRunId` is it), oldest first. Unreadable records are skipped. */
export async function listChildRunRecords(runsRoot: string, runId: string): Promise<RunRecord[]> {
  assertSafeRunId(runId)
  let names: string[]
  try {
    names = await readdir(runsRoot)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
    throw err
  }
  const children: RunRecord[] = []
  for (const name of names) {
    if (!SAFE_RUN_ID.test(name) || name === runId) continue
    let rec: RunRecord | undefined
    try {
      rec = await readRunRecord(runsRoot, name)
    } catch {
      continue
    }
    if (rec?.parentRunId === runId) children.push(rec)
  }
  return children.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId))
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256")
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolveHash(hash.digest("hex")))
  })
}

export interface AddRunArtifactInput {
  key: string
  /** Path of the file, relative to the run workspace root (or absolute inside it). */
  path: string
  stepId: string
  contentType?: string
}

/**
 * Register a file already inside the run workspace as an artifact: its
 * sha256 and size are computed from the file itself. Re-adding a `key`
 * replaces that entry. Refused on a terminal run, on a path that escapes
 * the workspace, and on a missing file.
 */
export async function addRunArtifact(runsRoot: string, runId: string, input: AddRunArtifactInput): Promise<RunArtifactEntry> {
  const current = await readRunRecord(runsRoot, runId)
  if (current === undefined) throw new RunRecordError("not-found", `run ${runId} does not exist`)
  if (isTerminalRunStatus(current.status)) {
    throw new RunRecordError("terminal-immutable", `run ${runId} is ${current.status} and can no longer change`)
  }
  const root = resolve(runWorkspacePaths(runsRoot, runId).root)
  const abs = resolve(root, input.path)
  const rel = relative(root, abs)
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new RunRecordError("invalid-artifact", `artifact path ${JSON.stringify(input.path)} is outside the run workspace`)
  }
  let size: number
  try {
    // Re-check containment on real paths so a symlink cannot point outside.
    const realRel = relative(await realpath(root), await realpath(abs))
    if (realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
      throw new RunRecordError("invalid-artifact", `artifact path ${JSON.stringify(input.path)} resolves outside the run workspace`)
    }
    const st = await stat(abs)
    if (!st.isFile()) throw new Error("not a file")
    size = st.size
  } catch (err) {
    if (err instanceof RunRecordError) throw err
    throw new RunRecordError("invalid-artifact", `artifact file ${JSON.stringify(input.path)} does not exist in the run workspace`)
  }
  const entry: RunArtifactEntry = {
    key: input.key,
    path: rel.split(sep).join("/"),
    sha256: await sha256File(abs),
    size,
    ...(input.contentType !== undefined ? { contentType: input.contentType } : {}),
    stepId: input.stepId,
  }
  const next: RunRecord = { ...current, artifacts: [...current.artifacts.filter((a) => a.key !== entry.key), entry] }
  validateRunRecord(next)
  await writeRecord(runsRoot, next)
  return entry
}
