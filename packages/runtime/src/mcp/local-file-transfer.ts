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
import { promises as fs } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, isAbsolute, relative, resolve as resolvePath } from "node:path"
import type { ImportedMcpLocalFileAction } from "./imports.js"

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

export async function fingerprintFile(filePath: string): Promise<LocalFileFingerprint> {
  const bytes = await fs.readFile(filePath)
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  return { sizeBytes: bytes.byteLength, sha256 }
}

export function localFileActionFor(
  localFiles: readonly ImportedMcpLocalFileAction[] | undefined,
  toolName: string,
): ImportedMcpLocalFileAction | undefined {
  return localFiles?.find(f => f.action === toolName)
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
  const mode = action.mode ?? "send"
  const resolved = await resolveAllowedLocalPath(rawPath, allowedRoots, { mustExist: mode === "send" })
  if (!resolved.ok) return resolved

  if (mode === "receive") {
    // Download: the agreement covers the destination path; no source file to hash.
    return {
      ok: true,
      prepared: {
        args: { ...obj, [action.pathArgument]: resolved.path },
        filePath: resolved.path,
        fingerprint: { sizeBytes: 0, sha256: "" },
      },
    }
  }

  let fingerprint: LocalFileFingerprint
  try {
    fingerprint = await fingerprintFile(resolved.path)
  } catch {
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
      },
      filePath: resolved.path,
      fingerprint,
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
  /** Test seam: override spawn. */
  spawnImpl?: typeof spawn
  /** Test seam: override temp home creation. */
  mkdtempImpl?: typeof mkdtemp
}

function buildProgramArgs(action: ImportedMcpLocalFileAction, prepared: PreparedLocalFileAction): string[] {
  const args = [...(action.args ?? [])]
  const mode = action.mode ?? "send"
  if (mode === "receive") {
    // For downloads the destination is passed as --destinationPath unless args already carry it.
    if (!args.includes("--destinationPath")) args.push("--destinationPath")
    args.push(prepared.filePath)
  } else {
    // For uploads pass the (real) source path.
    if (!args.includes("--sourcePath")) args.push("--sourcePath")
    args.push(prepared.filePath)
  }
  return args
}

async function runProgram(
  program: string,
  args: readonly string[],
  env: Record<string, string>,
  spawnImpl: typeof spawn,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawnImpl(program, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env,
    })
    let stdout = ""
    let stderr = ""
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 64_000) stdout += chunk
    })
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 64_000) stderr += chunk
    })
    child.on("error", reject)
    child.on("close", (code, signal) => resolvePromise({ code, signal, stdout, stderr }))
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
    let ran: { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
    try {
      ran = await runProgram(action.program, args, env, spawnImpl)
    } catch (err) {
      const msg = redact(err instanceof Error ? err.message : String(err), secret)
      return { ok: false, error: `local file companion failed to start: ${msg}`, answered: true }
    }

    const stdout = redact(ran.stdout.trim(), secret)
    const stderr = redact(ran.stderr.trim(), secret)
    if (ran.code !== 0) {
      const detail = stderr || stdout || (ran.signal ? `signal ${ran.signal}` : `exit code ${ran.code ?? "unknown"}`)
      return { ok: false, error: `local file companion failed: ${detail}`, answered: true }
    }

    let parsed: unknown = stdout
    if (stdout) {
      try { parsed = JSON.parse(stdout) } catch { /* keep raw text */ }
    } else {
      parsed = { ok: true }
    }
    return { ok: true, result: sanitizeResult(parsed, secret) }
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
