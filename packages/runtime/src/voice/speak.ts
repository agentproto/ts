/**
 * `voice_speak`: text in, a playable audio file out, through the host's own
 * speech synthesis provider — the same registry as `list_voice_providers`, the
 * same host-side credentials, no provider named here.
 *
 * The caller names a text, optionally a voice, a language and a provider. The
 * daemon resolves the defaults (the owner's `voice-preferences.json` first,
 * then a fixed provider order), synthesizes once, writes the audio inside the
 * caller's allowed roots and answers with the file, its duration and its cost.
 *
 * What is deliberately NOT here: no retry on failure (a second paid synthesis
 * is the caller's decision), no streaming session (the realtime engines own
 * that), no text splitting (the ceiling is explicit and the caller splits).
 */

import { createHash, randomUUID } from "node:crypto"
import { existsSync, promises as fs } from "node:fs"
import { dirname, join, relative } from "node:path"

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { readVoicePreferences, wavFromPcm16, type TtsProvider, type VoicePreferences, type VoiceRegistry } from "@agentproto/voice"
import { toSpokenText, type SpokenLocale } from "@agentproto/voice/text"
import { z } from "zod"

import { agentprotoHome } from "../agentproto-home.js"
import { refuseProtectedPath } from "../access/protected-files.js"
import { resolveAllowedLocalPath } from "../mcp/local-file-transfer.js"
import {
  durationSecondsForPcm16,
  extensionForAudioMime,
  isRawPcm,
} from "./audio-container.js"
import { costFromResult } from "./cost.js"

/**
 * Providers tried, in order, when neither the call nor the owner's preferences
 * name one: the cloud providers in the order file transcription already uses,
 * then the on-device voice — the no-key fallback, never the promoted choice.
 */
export const SPEAK_PROVIDER_ORDER = ["openai", "elevenlabs", "assemblyai", "mistral", "local"] as const

/** Ceiling on one synthesis request. A caller that needs more splits it. */
export const MAX_SPEAK_TEXT_CHARS = 4_000

/** Ceiling on one vendor synthesis request. */
export const SPEAK_TIMEOUT_MS = 120_000

export interface RegisterVoiceSpeakToolOptions {
  /** Directory a call without `outputPath` writes into. Must be under an allowed root. */
  defaultOutputDir?: string
  /** Allowed local roots for the output file. Empty/undefined disables the tool. */
  getAllowedRoots?: () => readonly string[]
  /** Voice preferences resolved elsewhere (tests, a host that owns them). */
  voicePreferences?: VoicePreferences
  /** Home holding `voice-preferences.json` (tests). Default: the daemon home. */
  home?: string
  /** Override the text ceiling (tests). */
  maxTextChars?: number
}

type PickResult = { slug: string; tts: TtsProvider } | { error: string }

async function pickReadyTts(
  voice: VoiceRegistry,
  requested: string | undefined,
  prefs: VoicePreferences,
): Promise<PickResult> {
  const listed = await voice.family.list()
  const ready = new Set(listed.filter(e => e.status === "ready").map(e => e.slug))
  const preferred =
    requested?.trim() || prefs.uses?.synthesis?.provider || prefs.defaults?.synthesis || undefined
  const slugs = preferred ? [preferred] : [...SPEAK_PROVIDER_ORDER]
  for (const slug of slugs) {
    const p = await voice.provider(slug).catch(() => null)
    if (!p?.tts?.capabilities.file) continue
    if (!ready.has(p.slug)) continue
    return { slug: p.slug, tts: p.tts }
  }
  if (preferred) {
    const p = await voice.provider(preferred).catch(() => null)
    if (!p) {
      return {
        error:
          `voice provider "${preferred}" is not available (known providers: ${listed.map(e => e.slug).join(", ")}). ` +
          "Configure one with `agentproto voice setup <provider>` on the daemon host.",
      }
    }
    if (!p.tts) return { error: `voice provider "${p.slug}" has no speech synthesis stage` }
    if (!p.tts.capabilities.file) {
      return { error: `voice provider "${p.slug}" does not support file speech synthesis` }
    }
    return {
      error:
        `voice provider "${p.slug}" is not ready for speech synthesis: configure it with ` +
        `\`agentproto voice setup ${p.slug}\` on the host, or set ${p.env.apiKey} as a transition fallback`,
    }
  }
  return {
    error:
      "no voice provider with speech synthesis is ready. Configure one with `agentproto voice setup <provider>` " +
      `on the daemon host (tried, in order: ${SPEAK_PROVIDER_ORDER.join(", ")}).`,
  }
}

function fileNameStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-")
}

export function registerVoiceSpeakTool(
  server: McpServer,
  voice: VoiceRegistry,
  opts: RegisterVoiceSpeakToolOptions = {},
): void {
  const maxTextChars = opts.maxTextChars ?? MAX_SPEAK_TEXT_CHARS

  server.tool(
    "voice_speak",
    "Synthesize speech from text with a configured voice provider (file TTS) and " +
      "write a playable audio file inside the caller's allowed directories. " +
      `The text is capped at ${MAX_SPEAK_TEXT_CHARS} characters per call. ` +
      "Pass `voice`, `language` and `provider` to override the machine's voice settings; " +
      "without `provider`, the owner's `synthesis` preference is used, else the first ready one of " +
      `${SPEAK_PROVIDER_ORDER.join(", ")}. Returns the file path, mime type, byte size, sha256, ` +
      "duration, characters sent and the cost with its status (`measured`, `estimated` or `unknown`). " +
      "Credentials come from the configured voice profile or the host environment; no key is ever returned.",
    {
      text: z.string().min(1).describe(`The text to speak (max ${MAX_SPEAK_TEXT_CHARS} characters).`),
      voice: z.string().min(1).optional().describe("Provider voice id or name; default: the machine's default voice, else the provider's own."),
      language: z.string().min(1).optional().describe("BCP-47 or ISO-639 hint, e.g. fr or fr-FR; default: the machine's preferred language."),
      provider: z.string().min(1).optional().describe("Voice provider slug; default: the machine's synthesis provider, else the first ready one."),
      outputPath: z.string().min(1).optional().describe("Absolute path for the audio file, inside the caller's allowed directories. Default: a generated name under the daemon's voice output directory."),
      spokenText: z.boolean().optional().describe("Strip markdown, links and emoji before synthesis, and rewrite written forms (numbers, dates, money) to spoken words. The rewriting follows the content language and only runs for a known one (fr, en); with no language or another one, digits are left as digits. Default: false, the text is spoken as given."),
    },
    async args => {
      const fail = (message: string, extra?: Record<string, unknown>) => ({
        isError: true as const,
        content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: message, ...(extra ?? {}) }) }],
      })
      const ok = (body: Record<string, unknown>) => ({
        content: [{ type: "text" as const, text: JSON.stringify({ ok: true, ...body }) }],
      })

      const raw = typeof args.text === "string" ? args.text : ""
      if (raw.trim() === "") return fail("text is required")
      // The ceiling is checked before any provider work, so an oversized
      // request never reaches a paid synthesis.
      if (raw.length > maxTextChars) {
        return fail(
          `text is too long (${raw.length} characters; the limit for one request is ${maxTextChars}). ` +
            "Split it into shorter requests.",
        )
      }

      // Destination first: a path outside the caller's scope, or one this host
      // keeps to itself, is refused before anything is synthesized, so a typo
      // never becomes a paid call.
      const allowedRoots = opts.getAllowedRoots?.() ?? []
      let explicitTarget: string | undefined
      let outputDir: string
      if (args.outputPath) {
        const resolved = await resolveAllowedLocalPath(args.outputPath, allowedRoots, { mustExist: false })
        if (!resolved.ok) return fail(resolved.error)
        explicitTarget = resolved.path
        try {
          refuseProtectedPath(explicitTarget)
        } catch (err) {
          return fail(err instanceof Error ? err.message : "that path is not writable")
        }
        outputDir = dirname(explicitTarget)
      } else {
        const dir = opts.defaultOutputDir
        if (!dir) {
          return fail(
            "no default voice output directory is set on this daemon; pass `outputPath` as an absolute " +
              "path inside the caller's directories",
          )
        }
        // The daemon's own directory, named by the host and not by the caller.
        // Judged against the caller's roots through its deepest existing
        // ancestor BEFORE anything is created, so a directory outside the
        // roots leaves no trace on disk.
        let ancestor = dir
        while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor)
        const probe = await resolveAllowedLocalPath(join(ancestor, "probe"), allowedRoots, { mustExist: false })
        if (!probe.ok) return fail(probe.error)
        // The ancestor's real path plus the part that does not exist yet: the
        // answer names the same file a player would open, symlinks resolved.
        outputDir = join(dirname(probe.path), relative(ancestor, dir))
        try {
          await fs.mkdir(outputDir, { recursive: true })
        } catch {
          return fail(`the voice output directory could not be created (${dir})`)
        }
      }

      const prefs: VoicePreferences =
        opts.voicePreferences ??
        (await readVoicePreferences(opts.home ?? agentprotoHome()).catch((): VoicePreferences => ({})))
      const chosen = await pickReadyTts(voice, args.provider, prefs)
      if ("error" in chosen) return fail(chosen.error)

      const language = args.language ?? prefs.uses?.synthesis?.language ?? prefs.language
      const voiceId = args.voice ?? prefs.uses?.synthesis?.voice ?? prefs.defaultVoice
      // Only a language this kit knows may drive number, date and money
      // rewriting. Anything else (no language, de, es, ...) keeps its digits:
      // stripping the tokens is enough, and reading "5" as "cinq" or "five"
      // would mangle the sentence in the language it was written in.
      const base = (language ?? "").toLowerCase().split("-")[0]
      const knownLocale = base === "fr" || base === "en"
      const locale: SpokenLocale = base === "fr" ? "fr" : "en"
      const text = args.spokenText
        ? toSpokenText(raw, locale, { writtenForms: knownLocale })
        : raw.trim()
      if (text.trim() === "") {
        return fail("text has nothing to speak once markdown, links and emoji are removed")
      }

      let bytes: Uint8Array
      let mimeType: string
      let durationSeconds: number | undefined
      let costUsd: number | undefined
      try {
        const res = await chosen.tts.synthesize({
          text,
          ...(voiceId ? { voiceId } : {}),
          ...(language ? { language } : {}),
          signal: AbortSignal.timeout(SPEAK_TIMEOUT_MS),
        })
        bytes = res.bytes
        mimeType = res.mimeType
        durationSeconds = res.durationSeconds
        costUsd = res.costUsd
      } catch (err) {
        const message = err instanceof Error ? err.message : "speech synthesis failed"
        // `AbortSignal.timeout` surfaces as TimeoutError; a provider may
        // also pass the abort through as AbortError.
        if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
          return fail(`speech synthesis timed out after ${SPEAK_TIMEOUT_MS / 1000}s`)
        }
        return fail(`speech synthesis failed: ${message}`)
      }

      if (bytes.byteLength === 0) {
        return fail(`voice provider "${chosen.slug}" returned no audio`)
      }
      // `audio/pcm` is bytes, not a file: wrap it so the caller gets something
      // a player opens. The rate is the provider's declared output rate.
      if (isRawPcm(mimeType)) {
        const rate = chosen.tts.capabilities.outputSampleRates[0]
        if (!rate) {
          return fail(
            `voice provider "${chosen.slug}" returned raw PCM without declaring an output sample rate; ` +
              "cannot build a playable file",
          )
        }
        durationSeconds = durationSeconds ?? durationSecondsForPcm16(bytes.byteLength, rate)
        bytes = wavFromPcm16(bytes, rate)
        mimeType = "audio/wav"
      }
      const extension = extensionForAudioMime(mimeType)
      if (!extension) {
        return fail(
          `voice provider "${chosen.slug}" returned an audio container this tool cannot name ("${mimeType}"); ` +
            "no file was written",
        )
      }

      const target = explicitTarget ?? join(outputDir, `voice-${fileNameStamp()}-${randomUUID().slice(0, 8)}.${extension}`)
      if (!explicitTarget) {
        try {
          refuseProtectedPath(target)
        } catch (err) {
          return fail(err instanceof Error ? err.message : "that path is not writable")
        }
      }
      try {
        await fs.writeFile(target, bytes)
      } catch {
        return fail("the audio file could not be written")
      }

      return ok({
        provider: chosen.slug,
        model: chosen.tts.model ?? null,
        voice: voiceId ?? null,
        language: language ?? null,
        characters: text.length,
        durationSeconds: durationSeconds ?? null,
        cost: costFromResult(costUsd),
        file: {
          path: target,
          mimeType,
          bytes: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      })
    },
  )
}
