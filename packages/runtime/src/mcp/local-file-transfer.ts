/**
 * Local file transfer for imported MCP actions (LOT D2).
 *
 * Some imported MCP actions operate on a local file but the real work is done
 * by a companion program (for example a vendor CLI) rather than by forwarding
 * the MCP tool call over the network. The daemon computes the file size and
 * SHA-256 before the agreement card, adds them to the arguments, and runs the
 * companion program only after re-checking the file has not changed.
 *
 * The access token is passed to the companion program only through an
 * environment variable, never through arguments, logs, or the returned result.
 */

import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { createReadStream, promises as fs } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, isAbsolute, relative, resolve as resolvePath } from "node:path"
import { PREVIEW_MAX_STRING } from "../approvals/masked-preview.js"
import { redactArgs, redactUrl } from "./discovery/redact.js"
import type { ImportedMcpLocalFileAction } from "./imports.js"
import { isSecretParam, SECRET_SHAPE } from "./secret-detection.js"
import { hiddenValueMark } from "./server-identity.js"

export interface LocalFileFingerprint {
  sizeBytes: number
  sha256: string
}

export interface PreparedLocalFileAction {
  /** Arguments shown to the guard/card (original args + file fingerprint). */
  args: Record<string, unknown>
  /** Resolved real path to the local file. */
  filePath: string
  /** Fingerprint computed before the guard/card. */
  fingerprint: LocalFileFingerprint
  /** Roots used for containment validation. */
  allowedRoots: readonly string[]
}

export interface LocalFileRunResult {
  ok: true
  result: unknown
}

export interface LocalFileRunError {
  ok: false
  error: string
  answered: true
}

export type LocalFileOutcome = LocalFileRunResult | LocalFileRunError

/** The argument names added by the daemon. They describe the content the agreement covers. */
export const LOCAL_FILE_SIZE_ARG = "fileSizeBytes"
export const LOCAL_FILE_SHA256_ARG = "fileSha256"
/** What the import says of the destination: its words, not something the daemon computed. */
export const LOCAL_FILE_DESTINATION_ARG = "destinationDeclaredByImport"
/** The configured companion command: shown, and part of the content the agreement covers. */
export const LOCAL_FILE_COMMAND_ARG = "fileCommand"
/** A path argument under one of these names would be replaced on the card. */
export const LOCAL_FILE_RESERVED_ARGS: ReadonlySet<string> = new Set([
  LOCAL_FILE_SIZE_ARG,
  LOCAL_FILE_SHA256_ARG,
  LOCAL_FILE_COMMAND_ARG,
  LOCAL_FILE_DESTINATION_ARG,
  "fileDestination",
])

const UNKNOWN_SEND_OUTCOME =
  "the outcome of this send is unknown: the destination may already hold the file, so check before sending it again"

function asObject(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {}
  return { ...(args as Record<string, unknown>) }
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

async function realExisting(path: string): Promise<string> {
  return await fs.realpath(path)
}

async function realAllowedRoot(root: string): Promise<string> {
  // The root itself must exist; resolve symlinks so comparisons are on real paths.
  return await fs.realpath(root)
}

/** Resolve and validate a local path against allowed roots (real paths, symlinks resolved). */
export async function resolveAllowedLocalPath(
  rawPath: string,
  allowedRoots: readonly string[],
  opts: { mustExist: boolean },
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    return { ok: false, error: "local file path is missing" }
  }
  if (!isAbsolute(rawPath)) {
    return { ok: false, error: "local file path must be absolute" }
  }
  if (allowedRoots.length === 0) {
    return { ok: false, error: "local file path is not allowed (no allowed directory)" }
  }

  let realPath: string
  try {
    if (opts.mustExist) {
      realPath = await realExisting(rawPath)
    } else {
      // For a destination that does not exist yet, resolve the parent and re-attach the basename.
      const parent = resolvePath(rawPath, "..")
      const realParent = await realExisting(parent)
      realPath = resolvePath(realParent, basename(rawPath))
      // If it already exists (e.g. through a symlink), resolve it fully.
      try {
        realPath = await realExisting(realPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
      }
    }
  } catch {
    return { ok: false, error: "local file path could not be resolved" }
  }

  for (const root of allowedRoots) {
    let realRoot: string
    try {
      realRoot = await realAllowedRoot(root)
    } catch {
      continue
    }
    if (isInside(realRoot, realPath)) return { ok: true, path: realPath }
  }
  return { ok: false, error: "local file path is outside the allowed directories" }
}

export const MAX_LOCAL_FILE_BYTES = 256 * 1024 * 1024

export async function fingerprintFile(filePath: string, maxBytes = MAX_LOCAL_FILE_BYTES): Promise<LocalFileFingerprint> {
  const st = await fs.stat(filePath)
  if (!st.isFile()) throw new Error("local file is not a regular file")
  if (st.size > maxBytes) throw new Error(`local file is too large (max ${maxBytes} bytes)`)
  const hash = createHash("sha256")
  let sizeBytes = 0
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath)
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
      sizeBytes += buf.byteLength
      if (sizeBytes > maxBytes) {
        stream.destroy(new Error(`local file is too large (max ${maxBytes} bytes)`))
        return
      }
      hash.update(buf)
    })
    stream.on("error", reject)
    stream.on("end", () => resolve())
  })
  return { sizeBytes, sha256: hash.digest("hex") }
}

export function localFileActionFor(
  localFiles: readonly ImportedMcpLocalFileAction[] | undefined,
  toolName: string,
): ImportedMcpLocalFileAction | undefined {
  return localFiles?.find(f => f.action === toolName)
}

const ASSIGNMENT_PREFIX = /^-{0,2}([\w.-]+)=/
const SECRET_HEADER = /^\s*[\w-]*(?:authorization|api-?key|cookie|token|secret)[\w-]*\s*:/i
const UNSHOWABLE = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Z}/gu

/**
 * The configured command as the card shows it. An argument that can carry a
 * secret is masked and followed by `mark:`, a hash keyed with this
 * installation's key, so that the agreement still changes with the value.
 * Undefined when that mark cannot be computed.
 */
export function shownCommand(argv: readonly string[]): string | undefined {
  let unmarked = false
  const redacted = redactArgs(argv)
  const shown = argv
    .map((arg, i) => {
      const assignment = ASSIGNMENT_PREFIX.exec(arg)
      const value = assignment ? arg.slice(assignment[0].length) : arg
      const header = SECRET_HEADER.exec(value)?.[0]
      const flag = argv[i - 1]
      const named =
        (assignment !== null && isSecretParam(assignment[1]!)) ||
        (flag !== undefined && flag.startsWith("-") && !flag.includes("=") && !arg.startsWith("-") && isSecretParam(flag.replace(/^-+/, "")))
      let masked: string | undefined
      if (named || header !== undefined || SECRET_SHAPE.test(value)) {
        masked = `${assignment?.[0] ?? ""}${header === undefined ? "" : `${header} `}[redacted]`
      } else if (redacted[i] !== arg) {
        masked = redacted[i]!
      } else if (value.includes("://") && redactUrl(value) !== value) {
        masked = `${assignment?.[0] ?? ""}[redacted]`
      }
      const mark = masked === undefined ? undefined : hiddenValueMark(arg)
      if (masked !== undefined && mark === undefined) unmarked = true
      const text = masked === undefined ? arg : `${masked} mark:${mark}`
      return JSON.stringify(text).replace(UNSHOWABLE, c => `\\u{${c.codePointAt(0)!.toString(16)}}`)
    })
    .join(" ")
  return unmarked ? undefined : shown
}

/**
 * Prepare a local-file action before the agreement card: validate the path,
 * compute size + SHA-256, and return args augmented with the fingerprint.
 */
export async function prepareLocalFileAction(
  action: ImportedMcpLocalFileAction,
  args: unknown,
  allowedRoots: readonly string[],
): Promise<{ ok: true; prepared: PreparedLocalFileAction } | { ok: false; error: string }> {
  const obj = asObject(args)
  const rawPath = obj[action.pathArgument]
  if (typeof rawPath !== "string") {
    return { ok: false, error: `local file action "${action.action}" requires a "${action.pathArgument}" argument` }
  }
  // The companion only receives the path: another argument would be on the card and have no effect.
  const ignored = Object.keys(obj).filter(key => key !== action.pathArgument)
  if (ignored.length > 0) {
    const names = ignored.map(k => `"${k}"`).join(", ")
    return { ok: false, error: `local file action "${action.action}" only takes "${action.pathArgument}"; remove ${names}` }
  }
  const mode = action.mode ?? "send"
  const command = shownCommand([action.program, ...(action.args ?? [])])
  if (command === undefined) {
    return { ok: false, error: `local file action "${action.action}" has a hidden argument this daemon cannot mark; nothing was run` }
  }
  // A card cuts a longer value, and the part cut could be what says where the file goes.
  if (command.length > PREVIEW_MAX_STRING) {
    return {
      ok: false,
      error: `local file action "${action.action}": the configured command is too long to be shown in full (${command.length} characters, ${PREVIEW_MAX_STRING} at most); nothing was run`,
    }
  }
  const shown = {
    ...(action.destination ? { [LOCAL_FILE_DESTINATION_ARG]: action.destination } : {}),
    [LOCAL_FILE_COMMAND_ARG]: command,
  }
  const resolved = await resolveAllowedLocalPath(rawPath, allowedRoots, { mustExist: mode === "send" })
  if (!resolved.ok) return resolved

  if (mode === "receive") {
    // Download: the agreement covers the destination path; no source file to hash.
    return {
      ok: true,
      prepared: {
        args: { ...obj, [action.pathArgument]: resolved.path, ...shown },
        filePath: resolved.path,
        fingerprint: { sizeBytes: 0, sha256: "" },
        allowedRoots,
      },
    }
  }

  let fingerprint: LocalFileFingerprint
  try {
    fingerprint = await fingerprintFile(resolved.path)
  } catch (err) {
    const msg = err instanceof Error ? err.message : ""
    if (msg.includes("too large")) return { ok: false, error: msg }
    if (msg.includes("not a regular file")) return { ok: false, error: "local file is not a regular file" }
    return { ok: false, error: "local file could not be read" }
  }
  return {
    ok: true,
    prepared: {
      args: {
        ...obj,
        [action.pathArgument]: resolved.path,
        [LOCAL_FILE_SIZE_ARG]: fingerprint.sizeBytes,
        [LOCAL_FILE_SHA256_ARG]: fingerprint.sha256,
        ...shown,
      },
      filePath: resolved.path,
      fingerprint,
      allowedRoots,
    },
  }
}

function redact(text: string, secret: string | undefined): string {
  if (!secret) return text
  return text.split(secret).join("[redacted]")
}

function sanitizeResult(value: unknown, secret: string | undefined): unknown {
  if (!secret) return value
  if (typeof value === "string") return redact(value, secret)
  if (Array.isArray(value)) return value.map(v => sanitizeResult(v, secret))
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = sanitizeResult(v, secret)
    return out
  }
  return value
}

export interface RunLocalFileActionOptions {
  action: ImportedMcpLocalFileAction
  prepared: PreparedLocalFileAction
  /** Fresh access token. Never logged, never put in args. */
  accessToken?: string
  /** Extra environment variables (already safe). */
  env?: Record<string, string>
  /** Abort signal for the companion process. */
  signal?: AbortSignal
  /** Timeout for the companion process. */
  timeoutMs?: number
  /** Test seam: override spawn. */
  spawnImpl?: typeof spawn
  /** Test seam: override temp home creation. */
  mkdtempImpl?: typeof mkdtemp
}

function buildProgramArgs(action: ImportedMcpLocalFileAction, prepared: PreparedLocalFileAction): string[] {
  const args = [...(action.args ?? [])]
  const mode = action.mode ?? "send"
  const flag = mode === "receive" ? "--destinationPath" : "--sourcePath"
  // Always pass the resolved/validated path ourselves; strip any preconfigured
  // flag+value so we don't append a stray duplicate positional argument.
  const idx = args.indexOf(flag)
  if (idx !== -1) {
    args.splice(idx, (idx + 1 < args.length && !args[idx + 1]!.startsWith("--")) ? 2 : 1)
  }
  args.push(flag, prepared.filePath)
  return args
}

class CompanionAbortError extends Error {
  constructor(message: string) { super(message); this.name = "CompanionAbortError" }
}

/** An error raised by a process that did start. */
class CompanionStartedError extends Error {}

async function runProgram(
  program: string,
  args: readonly string[],
  env: Record<string, string>,
  spawnImpl: typeof spawn,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawnImpl(program, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env,
    })
    let stdout = ""
    let stderr = ""
    let settled = false
    let abortReason: string | undefined
    const cleanup = (): void => {
      clearTimeout(timer as NodeJS.Timeout)
      clearTimeout(forceTimer as NodeJS.Timeout)
      opts.signal?.removeEventListener("abort", onAbort)
    }
    const finishResolve = (value: { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }): void => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(value)
    }
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const forceSettleAbort = (): void => {
      if (!abortReason) return
      // The process may have exited but a grandchild kept stdio pipes open,
      // so 'close' never fires. Destroy pipes and settle on the abort reason.
      try { child.stdout?.destroy() } catch {}
      try { child.stderr?.destroy() } catch {}
      finishReject(new CompanionAbortError(abortReason))
    }
    let forceTimer: ReturnType<typeof setTimeout> | undefined
    const kill = (reason: string): void => {
      if (abortReason) return
      abortReason = reason
      try { child.kill("SIGTERM") } catch {}
      setTimeout(() => { try { child.kill("SIGKILL") } catch {} }, 1000).unref?.()
      // If pipes stay open after the child exits, don't hang forever.
      forceTimer = setTimeout(forceSettleAbort, 1200)
      ;(forceTimer as NodeJS.Timeout).unref?.()
    }
    const timer = opts.timeoutMs && opts.timeoutMs > 0
      ? setTimeout(() => kill(`local file companion timed out after ${opts.timeoutMs}ms`), opts.timeoutMs)
      : undefined
    if (timer) (timer as NodeJS.Timeout).unref?.()
    const onAbort = (): void => kill("local file companion aborted")

    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => { if (stdout.length < 64_000) stdout += chunk })
    child.stderr?.on("data", (chunk: string) => { if (stderr.length < 64_000) stderr += chunk })
    // No pid means the process never started.
    child.on("error", (err) => finishReject(child.pid === undefined ? err : new CompanionStartedError(err.message)))
    child.on("exit", () => {
      // If we aborted, settle now even if inherited stdio keeps pipes open.
      if (abortReason) forceSettleAbort()
    })
    child.on("close", (code, signal) => {
      if (abortReason) finishReject(new CompanionAbortError(abortReason))
      else finishResolve({ code, signal, stdout, stderr })
    })

    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener("abort", onAbort, { once: true })
    }
  })
}

/**
 * Run the companion program for a prepared local-file action.
 * For uploads, re-reads the file and refuses if it changed since preparation.
 */
export async function runLocalFileAction(opts: RunLocalFileActionOptions): Promise<LocalFileOutcome> {
  const { action, prepared } = opts
  const mode = action.mode ?? "send"
  const secret = opts.accessToken

  if (mode === "send") {
    let current: LocalFileFingerprint
    try {
      current = await fingerprintFile(prepared.filePath)
    } catch {
      return { ok: false, error: "local file could not be read before sending", answered: true }
    }
    if (current.sizeBytes !== prepared.fingerprint.sizeBytes || current.sha256 !== prepared.fingerprint.sha256) {
      return { ok: false, error: "local file changed after the agreement; refusing to send", answered: true }
    }
  } else {
    const rechecked = await resolveAllowedLocalPath(prepared.filePath, prepared.allowedRoots, { mustExist: false })
    if (!rechecked.ok || rechecked.path !== prepared.filePath) {
      return { ok: false, error: "local destination changed after the agreement; refusing to write", answered: true }
    }
  }

  // Checked before the start, so that an abort already raised sends nothing.
  if (opts.signal?.aborted) {
    return { ok: false, error: "local file companion aborted", answered: true }
  }

  const mkdtempFn = opts.mkdtempImpl ?? mkdtemp
  const tempHome = await mkdtempFn(resolvePath(tmpdir(), "agentproto-local-file-"))
  try {
    const env: Record<string, string> = {
      // Minimal environment: no inherited secrets, isolated HOME.
      PATH: process.env.PATH ?? "",
      LANG: process.env.LANG ?? "C.UTF-8",
      HOME: tempHome,
      TMPDIR: tempHome,
      ...(opts.env ?? {}),
    }
    if (action.accessEnv && secret) {
      env[action.accessEnv] = secret
    }

    const args = buildProgramArgs(action, prepared)
    const spawnImpl = opts.spawnImpl ?? spawn
    // Once a send has started, a failure does not say whether the file arrived.
    const failedAfterStart = (error: string): LocalFileRunError => ({
      ok: false,
      error: mode === "send" ? `${UNKNOWN_SEND_OUTCOME} (${error})` : error,
      answered: true,
    })
    let ran: { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
    try {
      ran = await runProgram(action.program, args, env, spawnImpl, { signal: opts.signal, timeoutMs: opts.timeoutMs ?? 120_000 })
    } catch (err) {
      const msg = redact(err instanceof Error ? err.message : String(err), secret)
      if (err instanceof CompanionAbortError) return failedAfterStart(msg)
      if (err instanceof CompanionStartedError) return failedAfterStart(`local file companion failed: ${msg}`)
      return { ok: false, error: `local file companion failed to start: ${msg}`, answered: true }
    }

    const stdout = redact(ran.stdout.trim(), secret)
    const stderr = redact(ran.stderr.trim(), secret)
    if (ran.code !== 0) {
      const detail = stderr || stdout || (ran.signal ? `signal ${ran.signal}` : `exit code ${ran.code ?? "unknown"}`)
      return failedAfterStart(`local file companion failed: ${detail}`)
    }

    let parsed: unknown = stdout
    if (stdout) {
      try { parsed = JSON.parse(stdout) } catch { /* keep raw text */ }
    } else {
      parsed = { ok: true }
    }
    const sanitized = sanitizeResult(parsed, secret)
    const result = (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized) && "content" in (sanitized as Record<string, unknown>))
      ? sanitized
      : { content: [{ type: "text", text: typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized) }] }
    return { ok: true, result }
  } finally {
    await rm(tempHome, { recursive: true, force: true }).catch(() => {})
  }
}

/** Convenience: prepare + run (guard must have been handled by caller). */
export async function executeLocalFileAction(opts: {
  action: ImportedMcpLocalFileAction
  args: unknown
  allowedRoots: readonly string[]
  accessToken?: string
  spawnImpl?: typeof spawn
  mkdtempImpl?: typeof mkdtemp
}): Promise<{ preparedArgs?: Record<string, unknown>; outcome: LocalFileOutcome }> {
  const prepared = await prepareLocalFileAction(opts.action, opts.args, opts.allowedRoots)
  if (!prepared.ok) return { outcome: { ok: false, error: prepared.error, answered: true } }
  const outcome = await runLocalFileAction({
    action: opts.action,
    prepared: prepared.prepared,
    accessToken: opts.accessToken,
    spawnImpl: opts.spawnImpl,
    mkdtempImpl: opts.mkdtempImpl,
  })
  return { preparedArgs: prepared.prepared.args, outcome }
}
