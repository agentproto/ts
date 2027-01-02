/**
 * Drive upload companion for imported MCP local-file actions.
 *
 * Run by the daemon as `node <this file> <flags> --sourcePath <path>`. Creates
 * one new Drive file through a resumable upload and prints one JSON object on
 * stdout. The access token is read from the environment variable named by
 * `--tokenEnv` and is never written to any output.
 *
 * Only Node built-ins are imported, so the file also runs directly from source.
 */

import { createHash } from "node:crypto"
import { constants, realpathSync } from "node:fs"
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises"
import { request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http"
import { request as httpsRequest } from "node:https"
import { tmpdir } from "node:os"
import { basename, extname, join } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"

const DEFAULT_BASE_URL = "https://www.googleapis.com"
const CHUNK_UNIT = 256 * 1024
const DEFAULT_CHUNK_BYTES = 16 * 1024 * 1024
const READ_BYTES = 64 * 1024
const MAX_FILE_BYTES = 256 * 1024 * 1024
const MAX_RESPONSE_BYTES = 64 * 1024
const MAX_SHORT_ACKS = 3
const MAX_DEADLINE_MS = 2_147_483_647

const FLAGS = [
  "sourcePath",
  "parentId",
  "name",
  "tokenEnv",
  "expectSize",
  "expectSha256",
  "deadlineMs",
  "chunkBytes",
  "baseUrl",
] as const

type Flag = (typeof FLAGS)[number]

const MIME_TYPES: Record<string, string> = {
  ".csv": "text/csv",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".md": "text/markdown",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain",
  ".wav": "audio/wav",
  ".webp": "image/webp",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".zip": "application/zip",
}

export interface DriveUploadDeps {
  env: Record<string, string | undefined>
  stdout: (text: string) => void
  stderr: (text: string) => void
  /** Observes the size of each buffer read from disk for the request body. */
  onBodyBuffer?: (byteLength: number) => void
}

/** A failure whose message is safe to print. */
class UploadError extends Error {}

interface Settings {
  sourcePath: string
  parentId: string
  name: string
  token: string
  expectSize: number | undefined
  expectSha256: string | undefined
  deadlineMs: number | undefined
  chunkBytes: number
  baseUrl: URL
}

interface Fingerprint {
  size: number
  sha256: string
}

interface Reply {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

function integerFlag(value: string | undefined, flag: Flag, min: number): number | undefined {
  if (value === undefined) return undefined
  const n = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min) {
    throw new UploadError(`--${flag} must be an integer of at least ${min}.`)
  }
  return n
}

function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost"
}

function parseBaseUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new UploadError("--baseUrl is not a valid URL.")
  }
  const secure = url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname))
  if (!secure || url.username || url.password) {
    throw new UploadError("--baseUrl must be an https URL (http is accepted for loopback only).")
  }
  return url
}

function parseSettings(argv: readonly string[], env: DriveUploadDeps["env"]): Settings {
  const values: Partial<Record<Flag, string>> = {}
  for (let i = 0; i < argv.length; i += 2) {
    const flag = FLAGS.find((f) => `--${f}` === argv[i])
    if (!flag) throw new UploadError("Unknown argument; each setting is a --flag followed by its value.")
    if (values[flag] !== undefined) throw new UploadError(`--${flag} was given more than once.`)
    const value = argv[i + 1]
    if (value === undefined || value === "") throw new UploadError(`--${flag} needs a value.`)
    values[flag] = value
  }
  for (const required of ["sourcePath", "parentId", "tokenEnv"] as const) {
    if (values[required] === undefined) throw new UploadError(`--${required} is required.`)
  }
  const token = env[values.tokenEnv!]
  if (!token) throw new UploadError("The variable named by --tokenEnv holds no access token.")
  if (!/^[\x21-\x7e]+$/.test(token)) throw new UploadError("The access token is not a valid header value.")

  const chunkBytes = integerFlag(values.chunkBytes, "chunkBytes", CHUNK_UNIT) ?? DEFAULT_CHUNK_BYTES
  if (chunkBytes % CHUNK_UNIT !== 0) throw new UploadError("--chunkBytes must be a multiple of 262144.")
  const deadlineMs = integerFlag(values.deadlineMs, "deadlineMs", 1)
  if (deadlineMs !== undefined && deadlineMs > MAX_DEADLINE_MS) throw new UploadError("--deadlineMs is too large.")

  return {
    sourcePath: values.sourcePath!,
    parentId: values.parentId!,
    name: values.name ?? basename(values.sourcePath!),
    token,
    expectSize: integerFlag(values.expectSize, "expectSize", 0),
    expectSha256: values.expectSha256?.toLowerCase(),
    deadlineMs,
    chunkBytes,
    baseUrl: parseBaseUrl(values.baseUrl ?? DEFAULT_BASE_URL),
  }
}

async function openRegularFile(path: string): Promise<FileHandle> {
  // O_NONBLOCK keeps the open of a pipe from blocking; the type is checked next.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  const stat = await handle.stat()
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
    await handle.close()
    throw new UploadError(
      stat.isFile() ? `The file is larger than ${MAX_FILE_BYTES} bytes.` : "The source is not a regular file.",
    )
  }
  return handle
}

/** Yields the bytes of `[start, end)` in small buffers; stops early if the file is shorter. */
async function* readRange(handle: FileHandle, start: number, end: number, signal: AbortSignal | undefined) {
  let position = start
  while (position < end) {
    signal?.throwIfAborted()
    const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, end - position))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
    if (bytesRead === 0) return
    position += bytesRead
    yield buffer.subarray(0, bytesRead)
  }
}

function stagingFailed(): never {
  throw new UploadError("The temporary copy of the file could not be written; nothing was sent.")
}

/** Size and SHA-256 of the file at `path`; each buffer read is also appended to `copy`. */
async function fingerprint(path: string, signal: AbortSignal | undefined, copy?: FileHandle): Promise<Fingerprint> {
  const handle = await openRegularFile(path)
  try {
    const hash = createHash("sha256")
    let size = 0
    for await (const buffer of readRange(handle, 0, MAX_FILE_BYTES + 1, signal)) {
      size += buffer.length
      hash.update(buffer)
      await copy?.writeFile(buffer).catch(stagingFailed)
    }
    return { size, sha256: hash.digest("hex") }
  } finally {
    await handle.close()
  }
}

/** One HTTP request. Redirects are never followed: a 3xx comes back as its status. */
async function send(
  url: URL,
  method: "POST" | "PUT",
  headers: OutgoingHttpHeaders,
  body: AsyncIterable<Buffer> | string,
  signal: AbortSignal | undefined,
): Promise<Reply> {
  const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest
  return await new Promise<Reply>((resolve, reject) => {
    const req = requestFn(url, { method, headers, signal, agent: false })
    let answered = false
    req.on("error", (err) => {
      if (!answered) reject(err)
    })
    req.on("response", (res) => {
      answered = true
      const parts: Buffer[] = []
      let received = 0
      res.on("data", (part: Buffer) => {
        received += part.length
        if (received > MAX_RESPONSE_BYTES) {
          reject(new UploadError("Drive sent an unexpectedly large response."))
          req.destroy()
          return
        }
        parts.push(part)
      })
      res.on("error", reject)
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts).toString("utf8") })
        req.destroy()
      })
    })
    if (typeof body === "string") {
      req.end(body)
      return
    }
    pipeline(Readable.from(body, { objectMode: false }), req).catch((err: unknown) => {
      // A response that arrives before the body is fully written wins.
      if (!answered) reject(err)
    })
  })
}

function statusError(status: number): UploadError {
  if (status === 401) {
    return new UploadError("The access token has expired or was revoked; reconnect the account.")
  }
  if (status >= 300 && status < 400) {
    return new UploadError(`Drive answered with a redirect (HTTP ${status}); it was not followed.`)
  }
  return new UploadError(`Drive refused the upload (HTTP ${status}).`)
}

async function startSession(settings: Settings, size: number, mimeType: string, signal?: AbortSignal): Promise<URL> {
  const url = new URL("/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true", settings.baseUrl)
  const body = JSON.stringify({ name: settings.name, parents: [settings.parentId] })
  const reply = await send(
    url,
    "POST",
    {
      Authorization: `Bearer ${settings.token}`,
      "Content-Type": "application/json; charset=UTF-8",
      "Content-Length": Buffer.byteLength(body),
      "X-Upload-Content-Length": size,
      "X-Upload-Content-Type": mimeType,
    },
    body,
    signal,
  )
  if (reply.status !== 200) throw statusError(reply.status)

  let session: URL
  try {
    session = new URL(reply.headers.location ?? "")
  } catch {
    throw new UploadError("Drive did not return an upload session address.")
  }
  const base = settings.baseUrl
  if (session.protocol !== base.protocol || session.host !== base.host || session.username || session.password) {
    throw new UploadError("The upload session address is on another host; the upload was refused.")
  }
  return session
}

/** Offset of the first byte Drive still needs, from the `Range` header of a 308. */
function nextOffset(range: string | undefined): number {
  if (range === undefined) return 0
  const match = /^bytes=0-(\d+)$/.exec(range)
  if (!match) throw new UploadError("Drive returned an unreadable Range header.")
  return Number(match[1]) + 1
}

async function uploadChunks(
  settings: Settings,
  session: URL,
  handle: FileHandle,
  size: number,
  signal: AbortSignal | undefined,
  onBodyBuffer: DriveUploadDeps["onBodyBuffer"],
): Promise<Reply> {
  let offset = 0
  let shortAcks = 0
  for (;;) {
    const end = Math.min(offset + settings.chunkBytes, size)
    const length = end - offset
    async function* body() {
      let sent = 0
      for await (const buffer of readRange(handle, offset, end, signal)) {
        sent += buffer.length
        onBodyBuffer?.(buffer.length)
        yield buffer
      }
      if (sent !== length) throw new UploadError("The temporary copy could not be read in full; the upload was stopped.")
    }
    const reply = await send(
      session,
      "PUT",
      {
        Authorization: `Bearer ${settings.token}`,
        "Content-Length": length,
        "Content-Range": size === 0 ? "bytes */0" : `bytes ${offset}-${end - 1}/${size}`,
      },
      body(),
      signal,
    )
    if (reply.status === 200 || reply.status === 201) {
      if (end !== size) throw new UploadError("Drive reported completion before the whole file was sent.")
      return reply
    }
    if (reply.status !== 308) throw statusError(reply.status)

    const next = nextOffset(reply.headers.range)
    if (next < offset || next > end || next >= size) {
      throw new UploadError("Drive did not confirm the upload at a usable offset.")
    }
    shortAcks = next === end ? 0 : shortAcks + 1
    if (shortAcks > MAX_SHORT_ACKS) {
      throw new UploadError(`The upload was still incomplete after ${MAX_SHORT_ACKS} retries.`)
    }
    offset = next
  }
}

function createdFile(reply: Reply, settings: Settings, size: number, mimeType: string) {
  let file: Record<string, unknown>
  try {
    file = JSON.parse(reply.body) as Record<string, unknown>
  } catch {
    throw new UploadError("Drive returned an unreadable result.")
  }
  if (typeof file?.id !== "string" || file.id === "") throw new UploadError("Drive returned no file id.")
  if (file.size !== undefined && Number(file.size) !== size) {
    throw new UploadError("Drive reports a size that differs from the file sent.")
  }
  const clean = (value: string): string => value.split(settings.token).join("[redacted]")
  return {
    id: clean(file.id),
    name: clean(typeof file.name === "string" ? file.name : settings.name),
    size,
    mimeType: clean(typeof file.mimeType === "string" ? file.mimeType : mimeType),
  }
}

/**
 * Copies the file into a private one that is unlinked at once, so the bytes sent
 * are the bytes fingerprinted here, whatever later happens to the source path.
 */
async function stage(path: string, signal: AbortSignal | undefined) {
  const dir = await mkdtemp(join(tmpdir(), "drive-upload-")).catch(stagingFailed)
  let handle: FileHandle | undefined
  try {
    handle = await open(join(dir, "staged"), "wx+", 0o600).catch(stagingFailed)
    await rm(dir, { recursive: true, force: true })
    return { handle, ...(await fingerprint(path, signal, handle)) }
  } catch (err) {
    await handle?.close()
    await rm(dir, { recursive: true, force: true })
    throw err
  }
}

async function upload(settings: Settings, signal: AbortSignal | undefined, deps: DriveUploadDeps) {
  const before = await stage(settings.sourcePath, signal)
  let reply: Reply
  let mimeType: string
  try {
    if (
      (settings.expectSize !== undefined && settings.expectSize !== before.size) ||
      (settings.expectSha256 !== undefined && settings.expectSha256 !== before.sha256)
    ) {
      throw new UploadError("The file does not match the expected size and SHA-256; nothing was sent.")
    }
    mimeType = MIME_TYPES[extname(settings.name).toLowerCase()] ?? "application/octet-stream"
    const session = await startSession(settings, before.size, mimeType, signal)
    reply = await uploadChunks(settings, session, before.handle, before.size, signal, deps.onBodyBuffer)
  } finally {
    await before.handle.close()
  }
  const file = createdFile(reply, settings, before.size, mimeType)

  // By now the file exists in Drive with the approved bytes. This program never
  // deletes, so a failure here reports that the source moved and undoes nothing.
  const after = await fingerprint(settings.sourcePath, signal).catch(() => undefined)
  if (!after || after.size !== before.size || after.sha256 !== before.sha256) {
    throw new UploadError(
      `The approved version was uploaded (id ${file.id}), but the source file no longer matches what was approved.`,
    )
  }
  return file
}

/** Runs one upload and returns the process exit code. */
export async function runDriveUpload(argv: readonly string[], deps: DriveUploadDeps): Promise<number> {
  let signal: AbortSignal | undefined
  try {
    const settings = parseSettings(argv, deps.env)
    if (settings.deadlineMs !== undefined) signal = AbortSignal.timeout(settings.deadlineMs)
    deps.stdout(JSON.stringify(await upload(settings, signal, deps)))
    return 0
  } catch (err) {
    // Only this file's own sentences are printed: other errors can carry request details.
    let message: string
    if (signal?.aborted) message = "The upload did not finish before the deadline."
    else if (err instanceof UploadError) message = err.message
    else {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      message = `The upload failed (${typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "unexpected error"}).`
    }
    deps.stderr(`${message}\n`)
    return 1
  }
}

function isEntryPoint(): boolean {
  const script = process.argv[1]
  if (!script) return false
  try {
    return realpathSync(script) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  void runDriveUpload(process.argv.slice(2), {
    env: process.env,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  }).then((code) => {
    process.exitCode = code
  })
}
