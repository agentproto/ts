/**
 * Voice and billing provider families on the daemon, riding on
 * `@agentproto/provider-kit`. The two registries are built by their own
 * packages (`makeVoiceRegistry`, `makeBillingRegistry`, both mounted with
 * `makeProviderFamily()`), so this module holds no provider and no catalog:
 * it only registers the tools their families produce.
 *
 *   - `list_voice_providers` / `setup_voice_provider` (diagnostic)
 *   - `voice_transcribe` (file STT, extract or tracked job) and `voice_speak`
 *     (file TTS, one playable audio file)
 *   - `list_billing_providers` / `setup_billing_provider`
 *
 * Voice credentials are read from the owner's local voice credential store
 * (`~/.agentproto/voice-creds/`) with `<SLUG>_API_KEY` host-environment
 * transition fallback. Billing credentials are read from the host environment
 * (`<RAIL>_SECRET_KEY`, `<RAIL>_WEBHOOK_SECRET`, ...) through the kit's
 * read-only environment store. No credential value is ever returned by list
 * tools, and no secret is accepted by MCP setup tools.
 */

import { createHash, randomUUID } from "node:crypto"
import { createReadStream, mkdirSync, promises as fs, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, extname, join } from "node:path"

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { makeBillingRegistry, type BillingRegistry } from "@agentproto/billing"
import { makeVoiceRegistry, type VoicePreferences, type VoiceRegistry } from "@agentproto/voice"
import { z } from "zod"

import { importProviderModule } from "./first-party-modules.js"
import { resolveAllowedLocalPath, type LocalFileFingerprint } from "./mcp/local-file-transfer.js"
import { refuseSecretRead } from "./access/protected-files.js"
import { registerVoiceSpeakTool } from "./voice/speak.js"
import { costFromResult, type VoiceCost } from "./voice/cost.js"


type TranscribeJobState = "queued" | "running" | "done" | "failed" | "cancelled"
/** States a repeated start for the same content key returns as-is (no second send). */
const REUSABLE_JOB_STATES: ReadonlySet<TranscribeJobState> = new Set(["queued", "running", "done"])
type CostStatus = VoiceCost["status"]
type TranscribeCost = VoiceCost

export interface TranscribeJob {
  id: string
  owner: string
  state: TranscribeJobState
  progress: { phase: "queued" | "reading" | "transcribing" | "done" | "failed" | "cancelled"; bytesRead: number; totalBytes: number }
  createdAt: string
  updatedAt: string
  provider?: string
  model?: string
  durationSeconds?: number
  cost?: TranscribeCost
  text?: string
  error?: string
  /** Internal: aborts the in-flight provider request on cancellation. */
  abort?: AbortController
}

export interface VoiceTranscribeJobStore {
  jobs: Map<string, TranscribeJob>
  byKey: Map<string, string>
}

export function createVoiceTranscribeJobStore(): VoiceTranscribeJobStore {
  return { jobs: new Map(), byKey: new Map() }
}

function persistStore(persistPath: string | undefined, store: VoiceTranscribeJobStore): void {
  if (!persistPath) return
  try {
    const jobs = [...store.jobs.values()].map(j => {
      const { abort: _abort, ...rest } = j
      return rest
    })
    const byKey = [...store.byKey.entries()]
    const tmp = persistPath + ".tmp"
    mkdirSync(dirname(persistPath), { recursive: true })
    writeFileSync(tmp, JSON.stringify({ version: 1, jobs, byKey }))
    renameSync(tmp, persistPath)
  } catch {
    // Best-effort persistence: in-memory state remains authoritative for this process.
  }
}

export function loadVoiceTranscribeJobStore(persistPath: string | undefined): VoiceTranscribeJobStore {
  const store = createVoiceTranscribeJobStore()
  if (!persistPath) return store
  try {
    const raw = JSON.parse(readFileSync(persistPath, "utf8")) as { jobs?: TranscribeJob[]; byKey?: [string, string][] }
    for (const job of raw.jobs ?? []) {
      // A daemon restart interrupts in-flight work; never auto-resend.
      if (job.state === "running" || job.state === "queued") {
        job.state = "failed"
        job.error = "transcription interrupted by daemon restart; state unknown (not resent)"
        job.updatedAt = new Date().toISOString()
        job.progress = { ...job.progress, phase: "failed" }
        job.cost = job.cost ?? { amount: null, currency: "USD", status: "unknown" }
      }
      store.jobs.set(job.id, job)
    }
    for (const [k, v] of raw.byKey ?? []) store.byKey.set(k, v)
  } catch {
    // No persisted state.
  }
  return store
}

export interface RegisterVoiceBillingToolsOptions {
  /** Override the voice registry (tests, a host that bundles providers). */
  voiceRegistry?: VoiceRegistry
  /** Override the billing registry (tests, a host that bundles providers). */
  billingRegistry?: BillingRegistry
  /** The calling session id (undefined for a direct human/root call). */
  callerSessionId?: string
  /** Allowed local roots for file-path transcription. Empty/undefined disables file mode. */
  getAllowedRoots?: () => readonly string[]
  /** Shared tracked-job store (file mode). Defaults to a fresh store. */
  transcribeJobs?: VoiceTranscribeJobStore
  /** Max local file size in bytes (owner setting). */
  maxFileBytes?: number
  /** Persist job state for restart safety. */
  persistPath?: string
  /** Workspace root used for default job-store persistence. */
  workspace?: string
  /** Voice preferences resolved by the host (tests). Default: the daemon home's. */
  voicePreferences?: VoicePreferences
  /** Home holding `voice-preferences.json` (tests). Default: the daemon home. */
  voiceHome?: string
}

const voiceTranscribeStores = new Map<string, VoiceTranscribeJobStore>()

export async function registerVoiceBillingTools(
  server: McpServer,
  opts: RegisterVoiceBillingToolsOptions = {},
): Promise<void> {
  // Registered first-party providers load through their static loader, so
  // they still resolve once bundled into the CLI (first-party-modules.ts).
  const voice = opts.voiceRegistry ?? makeVoiceRegistry({ importPackage: importProviderModule })
  await voice.family.registerTools(server, {
    list: {
      name: "list_voice_providers",
      description:
        "List known voice providers with their status (supported/available/" +
        "ready), version, the stages each implements (stt, tts, realtime) and " +
        "the API key variable it reads. Credentials are never returned. Use " +
        "`setup_voice_provider` for configuration guidance.",
    },
  })

  // Owner-only diagnostic: secrets are never accepted or written through MCP.
  server.tool(
    "setup_voice_provider",
    "Diagnose voice provider configuration. Returns the owner-side command to " +
      "configure the provider and its current status. Does not accept or store " +
      "secrets (credential entry is owner-only: `agentproto voice setup <slug>`).",
    { slug: z.string().describe("Voice provider slug to diagnose") },
    async args => {
      const slug = args.slug
      const entries = await voice.family.list()
      const entry = entries.find(e => e.slug === slug)
      if (!entry) {
        return {
          isError: true,
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              ok: false,
              slug,
              error: `unknown voice provider "${slug}"`,
              validSlugs: entries.map(e => e.slug),
            }),
          }],
        }
      }
      const info = entry.info as { apiKeyVariable?: string; stages?: string[] } | undefined
      const keyVar = info?.apiKeyVariable ?? `${slug.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`
      if (slug === "local") {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              ok: true,
              slug,
              status: entry.status,
              stages: info?.stages ?? [],
              configuredBy: "none",
              note: "Local voice runs on-device and needs no API key or setup command.",
            }, null, 2),
          }],
        }
      }
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            ok: true,
            slug,
            status: entry.status,
            stages: info?.stages ?? [],
            configuredBy: "owner",
            command: `agentproto voice setup ${slug}`,
            envFallback: keyVar,
            note:
              "Credential writes are owner-only. Run the command above on the host, " +
              "or set the environment variable as a transition fallback. Secrets are never accepted here.",
          }, null, 2),
        }],
      }
    },
  )

  const persistPath = opts.persistPath ?? (opts.workspace ? join(opts.workspace, ".agentproto", "voice-transcribe-jobs.json") : undefined)
  const transcribeJobs = opts.transcribeJobs ?? (persistPath ? (voiceTranscribeStores.get(persistPath) ?? (() => { const s = loadVoiceTranscribeJobStore(persistPath); voiceTranscribeStores.set(persistPath, s); return s })()) : undefined)
  registerVoiceTranscribeTool(server, voice, {
    ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
    ...(opts.getAllowedRoots ? { getAllowedRoots: opts.getAllowedRoots } : {}),
    ...(transcribeJobs ? { store: transcribeJobs } : {}),
    ...(typeof opts.maxFileBytes === "number" ? { maxFileBytes: opts.maxFileBytes } : {}),
    ...(persistPath ? { persistPath } : {}),
  })

  // Speech synthesis writes one playable file inside the caller's own roots:
  // the same registry, the same credentials, no provider named here.
  registerVoiceSpeakTool(server, voice, {
    ...(opts.getAllowedRoots ? { getAllowedRoots: opts.getAllowedRoots } : {}),
    ...(opts.workspace ? { defaultOutputDir: join(opts.workspace, ".agentproto", "voice") } : {}),
    ...(opts.voicePreferences ? { voicePreferences: opts.voicePreferences } : {}),
    ...(opts.voiceHome ? { home: opts.voiceHome } : {}),
  })

  const billing =
    opts.billingRegistry ?? makeBillingRegistry({ importPackage: importProviderModule })
  await billing.family.registerTools(server, {
    list: {
      name: "list_billing_providers",
      description:
        "List known billing (settlement) providers with their status " +
        "(supported/available/ready), version, the secret/webhook/mode " +
        "variables each reads, and whether it can refund or sync a catalog. " +
        "Credentials are never returned. Use `setup_billing_provider` for how " +
        "a provider is configured.",
    },
    setup: {
      name: "setup_billing_provider",
      description:
        "Configure a billing provider. Credentials are read from the host " +
        "environment (`<RAIL>_SECRET_KEY`, `<RAIL>_WEBHOOK_SECRET`); when the " +
        "family's store is read-only this answers ok:false and names what to " +
        "set on the host. Field values are never echoed back.",
    },
  })
}


/** Providers tried, in order, when the caller names none: file STT only. */
export const TRANSCRIBE_PROVIDER_ORDER = ["groq", "openai", "elevenlabs", "assemblyai", "mistral"] as const
/** Ceiling on one vendor transcription request. */
export const TRANSCRIBE_TIMEOUT_MS = 120_000
/** Maximum base64-encoded audio accepted in extract mode (~25 MB decoded). */
const MAX_AUDIO_BASE64_CHARS = 34_000_000
/** Default maximum audio file size accepted in file mode (500 MB). */
export const DEFAULT_MAX_TRANSCRIBE_FILE_BYTES = 500 * 1024 * 1024
/** Backward-compatible export name. */
export const MAX_TRANSCRIBE_FILE_BYTES = DEFAULT_MAX_TRANSCRIBE_FILE_BYTES

function jobView(job: TranscribeJob) {
  return {
    jobId: job.id,
    state: job.state,
    progress: job.progress,
    provider: job.provider ?? null,
    model: job.model ?? null,
    durationSeconds: job.durationSeconds ?? null,
    cost: job.cost ?? { amount: null, currency: "USD", status: "unknown" as const },
    ...(job.text !== undefined ? { text: job.text } : {}),
    ...(job.error ? { error: job.error } : {}),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  }
}

function mimeFromPath(filePath: string): string | undefined {
  const ext = extname(filePath).toLowerCase()
  switch (ext) {
    case ".wav": return "audio/wav"
    case ".mp3": return "audio/mpeg"
    case ".m4a": return "audio/mp4"
    case ".mp4": return "audio/mp4"
    case ".webm": return "audio/webm"
    case ".ogg": return "audio/ogg"
    case ".oga": return "audio/ogg"
    case ".flac": return "audio/flac"
    case ".aac": return "audio/aac"
    case ".opus": return "audio/ogg"
    default: return undefined
  }
}

async function fingerprintBoundedAudioFile(
  filePath: string,
  maxBytes: number,
): Promise<LocalFileFingerprint> {
  const st = await fs.stat(filePath)
  if (!st.isFile()) throw new Error("local file is not a regular file")
  if (st.size > maxBytes) throw new Error(`local file is too large (max ${maxBytes} bytes)`)
  // Check read permission before reading content.
  await fs.access(filePath, fs.constants.R_OK)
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

function normalizeLanguage(language: string | undefined): string | undefined {
  return language?.split("-")[0]?.toLowerCase() || undefined
}

async function pickReadyFileStt(
  voice: VoiceRegistry,
  provider: string | undefined,
): Promise<{ slug: string; stt: NonNullable<Awaited<ReturnType<VoiceRegistry["stt"]>>> } | { error: string }> {
  const slugs = provider ? [provider] : [...TRANSCRIBE_PROVIDER_ORDER]
  const listed = await voice.family.list()
  const ready = new Set(listed.filter(e => e.status === "ready").map(e => e.slug))
  for (const slug of slugs) {
    const p = await voice.provider(slug)
    if (!p?.stt || !p.stt.capabilities.file || !ready.has(p.slug)) continue
    return { slug: p.slug, stt: p.stt }
  }
  if (provider) {
    const p = await voice.provider(provider).catch(() => undefined)
    if (!p) return { error: `voice provider "${provider}" is not available` }
    if (!p.stt || !p.stt.capabilities.file) return { error: `voice provider "${provider}" does not support file transcription` }
    if (!ready.has(p.slug)) {
      return { error: `voice provider "${provider}" is not ready for file transcription (configure it with \`agentproto voice setup ${provider}\` or set its API key on the host)` }
    }
    return { error: `voice provider "${provider}" is not ready for file transcription` }
  }
  return {
    error: "no voice provider with file STT is ready; run `agentproto voice setup <provider>` or set GROQ_API_KEY (or OPENAI_API_KEY, MISTRAL_API_KEY) on the daemon host",
  }
}

/**
 * `voice_transcribe`: audio in, text out, through the host's own STT provider
 * (the same registry as `list_voice_providers`, same host-side credentials).
 * Lets a UI dictate without the browser's Web Speech API, which needs the
 * vendor's cloud and fails with a "network" error in Electron or any browser
 * build without that service.
 *
 * Supports two modes:
 * - extract mode (existing): pass `audioBase64` + `mimeType` for a synchronous transcription
 * - file mode: pass `filePath` (authorized local path) to create a tracked job
 *   (status/progress/result/cancel/resume by `jobId`)
 */
export function registerVoiceTranscribeTool(
  server: McpServer,
  voice: VoiceRegistry,
  opts: { callerSessionId?: string; getAllowedRoots?: () => readonly string[]; store?: VoiceTranscribeJobStore; maxFileBytes?: number; persistPath?: string } = {},
): void {
  const owner = opts.callerSessionId ?? "root"
  const store: VoiceTranscribeJobStore = opts.store ?? createVoiceTranscribeJobStore()
  const maxFileBytes = (() => {
    if (typeof opts.maxFileBytes === "number" && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0) return opts.maxFileBytes
    const env = process.env.AGENTPROTO_VOICE_TRANSCRIBE_MAX_FILE_BYTES
    if (env) {
      const n = Number(env)
      if (Number.isFinite(n) && n > 0) return Math.floor(n)
    }
    return DEFAULT_MAX_TRANSCRIBE_FILE_BYTES
  })()

  server.tool(
    "voice_transcribe",
    "Transcribe audio to text with a configured voice provider (file STT). " +
      "Extract mode (synchronous): pass `audioBase64` and `mimeType`. " +
      "File mode (tracked job): pass `filePath` to transcribe an authorized local file; returns a job with `jobId` (resume/status). " +
      "Pass `jobId` to read job status/result, or `jobId` + `action: \"cancel\"` to cancel. " +
      "Starting the same file again reuses a queued, running or done job and retries a failed or cancelled one. " +
      "Without `provider`, the first ready one of groq, openai, elevenlabs, assemblyai, mistral is used. " +
      "Credentials come from the configured voice profile or the host environment (transition fallback).",
    {
      audioBase64: z.string().min(1).optional().describe("Extract mode: the audio clip, base64-encoded (no data: prefix)."),
      mimeType: z.string().min(1).optional().describe("Container type, e.g. audio/webm, audio/mp4, audio/wav. Required for extract mode; inferred from file extension in file mode when possible."),
      language: z.string().optional().describe("BCP-47 or ISO-639 hint, e.g. fr or fr-FR."),
      provider: z.string().optional().describe("Voice provider slug; default: first ready file-STT provider."),
      filePath: z.string().min(1).optional().describe("File mode: absolute path to an authorized local audio file. Creates a tracked transcription job."),
      jobId: z.string().min(1).optional().describe("Tracked job id returned by file mode. Use to read status/result or to cancel."),
      action: z.enum(["start", "status", "cancel"]).optional().describe("Job action. Default: start when filePath is given, status when jobId is given."),
    },
    async args => {
      const fail = (message: string, extra?: Record<string, unknown>) => ({
        isError: true as const,
        content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: message, ...(extra ?? {}) }) }],
      })
      const ok = (body: Record<string, unknown>) => ({
        content: [{ type: "text" as const, text: JSON.stringify({ ok: true, ...body }) }],
      })

      const hasAudio = typeof args.audioBase64 === "string"
      const hasFile = typeof args.filePath === "string"
      const hasJob = typeof args.jobId === "string"
      const action = args.action ?? (hasFile ? "start" : hasJob ? "status" : "start")

      // Job status/cancel.
      if (hasJob && (action === "status" || action === "cancel" || (!hasAudio && !hasFile))) {
        const job = store.jobs.get(args.jobId!)
        if (!job || job.owner !== owner) return fail("transcription job not found", { jobId: args.jobId })
        if (action === "cancel") {
          if (job.state === "running" || job.state === "queued") {
            job.state = "cancelled"
            job.updatedAt = new Date().toISOString()
            job.progress = { ...job.progress, phase: "cancelled" }
            job.error = "cancelled"
            job.abort?.abort()
            persistStore(opts.persistPath, store)
          }
          return ok(jobView(job))
        }
        return ok(jobView(job))
      }

      // File mode start.
      if (hasFile && action === "start") {
        const allowedRoots = opts.getAllowedRoots?.() ?? []
        const resolved = await resolveAllowedLocalPath(args.filePath!, allowedRoots, { mustExist: true })
        if (!resolved.ok) return fail(resolved.error)
        const filePath = resolved.path
        try {
          refuseSecretRead(filePath)
        } catch (err) {
          return fail(err instanceof Error ? err.message : "path is not readable")
        }

        let st: Awaited<ReturnType<typeof fs.stat>>
        try {
          st = await fs.stat(filePath)
        } catch {
          return fail("local file could not be read")
        }
        if (!st.isFile()) return fail("local file is not a regular file")
        if (st.size > maxFileBytes) return fail(`local file is too large (max ${maxFileBytes} bytes)`)
        try {
          await fs.access(filePath, fs.constants.R_OK)
        } catch {
          return fail("local file is not readable")
        }

        const mimeType = args.mimeType ?? mimeFromPath(filePath)
        if (!mimeType) return fail("mimeType is required for this file type")
        if (/^audio\/(x-)?pcm/i.test(mimeType)) {
          return fail("raw audio/pcm is not supported; send a container such as audio/webm or audio/wav")
        }

        // Provider selection happens before reading content so a missing capability
        // is reported explicitly and no file bytes are sent anywhere.
        const chosen = await pickReadyFileStt(voice, args.provider)
        if ("error" in chosen) return fail(chosen.error)

        const providerLimit = (chosen.stt.capabilities as { maxFileBytes?: number }).maxFileBytes
        if (typeof providerLimit === "number" && st.size > providerLimit) {
          const listed = await voice.family.list()
          const ready = new Set(listed.filter(e => e.status === "ready").map(e => e.slug))
          const can: string[] = []
          for (const slug of [...TRANSCRIBE_PROVIDER_ORDER]) {
            const p = await voice.provider(slug)
            if (!p?.stt || !p.stt.capabilities.file || !ready.has(p.slug)) continue
            const lim = (p.stt.capabilities as { maxFileBytes?: number }).maxFileBytes
            if (typeof lim !== "number" || st.size <= lim) can.push(p.slug)
          }
          const hint = can.length > 0 ? ` Configured providers that can accept this file: ${can.join(", ")}.` : " No configured provider declares a limit large enough for this file."
          return fail(`local file is too large for provider "${chosen.slug}" (provider limit ${providerLimit} bytes).${hint}`)
        }

        const language = normalizeLanguage(args.language)

        // Stream once to fingerprint (no in-memory buffering). The provider reads the file by path.
        let fingerprint: LocalFileFingerprint
        try {
          fingerprint = await fingerprintBoundedAudioFile(filePath, maxFileBytes)
        } catch (err) {
          const msg = err instanceof Error ? err.message : "local file could not be read"
          if (msg.includes("too large") || msg.includes("not a regular file")) return fail(msg)
          return fail("local file could not be read")
        }

        const idKey = createHash("sha256").update(JSON.stringify({
          owner,
          path: filePath,
          sha256: fingerprint.sha256,
          size: fingerprint.sizeBytes,
          provider: chosen.slug,
          language: language ?? null,
          mimeType,
        })).digest("hex")

        const existingId = store.byKey.get(idKey)
        if (existingId) {
          const existing = store.jobs.get(existingId)
          // A failed or cancelled job is history, not a result: starting the same
          // file again retries it instead of returning the dead job forever.
          if (existing && existing.owner === owner && REUSABLE_JOB_STATES.has(existing.state)) {
            return ok(jobView(existing))
          }
        }

        const now = new Date().toISOString()
        const job: TranscribeJob = {
          id: randomUUID(),
          owner,
          state: "queued",
          progress: { phase: "queued", bytesRead: fingerprint.sizeBytes, totalBytes: fingerprint.sizeBytes },
          createdAt: now,
          updatedAt: now,
          provider: chosen.slug,
        }
        store.jobs.set(job.id, job)
        store.byKey.set(idKey, job.id)
        persistStore(opts.persistPath, store)

        // Run asynchronously; the caller polls by jobId. No paid retry on relaunch.
        void (async () => {
          if ((job.state as TranscribeJobState) === "cancelled") return
          job.state = "running"
          job.updatedAt = new Date().toISOString()
          job.progress = { phase: "transcribing", bytesRead: fingerprint.sizeBytes, totalBytes: fingerprint.sizeBytes }
          persistStore(opts.persistPath, store)
          const abort = new AbortController()
          job.abort = abort
          const timeout = setTimeout(() => abort.abort(new Error("transcription timed out")), TRANSCRIBE_TIMEOUT_MS)
          try {
            const res = await chosen.stt.transcribe(
              { filePath, mimeType },
              { signal: abort.signal, ...(language ? { language } : {}) },
            )
            if ((job.state as TranscribeJobState) === "cancelled") return
            job.state = "done"
            job.updatedAt = new Date().toISOString()
            job.progress = { phase: "done", bytesRead: fingerprint.sizeBytes, totalBytes: fingerprint.sizeBytes }
            job.provider = chosen.slug
            job.model = res.model
            job.durationSeconds = res.durationSeconds
            job.cost = costFromResult(res.costUsd)
            job.text = res.text.trim()
            persistStore(opts.persistPath, store)
          } catch (err) {
            if ((job.state as TranscribeJobState) === "cancelled") return
            job.state = "failed"
            job.updatedAt = new Date().toISOString()
            job.progress = { phase: "failed", bytesRead: fingerprint.sizeBytes, totalBytes: fingerprint.sizeBytes }
            job.provider = chosen.slug
            job.cost = { amount: null, currency: "USD", status: "unknown" }
            job.error = err instanceof Error ? err.message : "transcription failed"
            persistStore(opts.persistPath, store)
          } finally {
            clearTimeout(timeout)
            job.abort = undefined
          }
        })()

        return ok(jobView(job))
      }

      // Extract mode (existing, unchanged behavior).
      if (!hasAudio) {
        if (hasJob) return fail("transcription job not found", { jobId: args.jobId })
        return fail("audioBase64 is required for extract mode, or pass filePath for file mode")
      }
      const mimeType = args.mimeType
      if (!mimeType) return fail("mimeType is required")
      if (args.audioBase64!.length > MAX_AUDIO_BASE64_CHARS) return fail("audio clip is too large")
      // Raw PCM needs a sample rate this tool does not take: send a container.
      if (/^audio\/(x-)?pcm/i.test(mimeType)) {
        return fail("raw audio/pcm is not supported; send a container such as audio/webm or audio/wav")
      }
      try {
        const chosen = await pickReadyFileStt(voice, args.provider)
        if ("error" in chosen) return fail(chosen.error)
        const bytes = Buffer.from(args.audioBase64!, "base64")
        const language = normalizeLanguage(args.language)
        // Bound a hung vendor request instead of holding the tool open.
        const res = await chosen.stt.transcribe(
          { bytes, mimeType },
          { signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS), ...(language ? { language } : {}) },
        )
        return {
          content: [
            { type: "text" as const, text: JSON.stringify({ ok: true, provider: chosen.slug, text: res.text.trim() }) },
          ],
        }
      } catch (err) {
        return fail(err instanceof Error ? err.message : "transcription failed")
      }
    },
  )
}
