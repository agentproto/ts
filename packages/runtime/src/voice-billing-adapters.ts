/**
 * Voice and billing provider families on the daemon, riding on
 * `@agentproto/provider-kit`. The two registries are built by their own
 * packages (`makeVoiceRegistry`, `makeBillingRegistry`, both mounted with
 * `makeProviderFamily()`), so this module holds no provider and no catalog:
 * it only registers the tools their families produce.
 *
 *   - `list_voice_providers` / `setup_voice_provider` (diagnostic)
 *   - `list_billing_providers` / `setup_billing_provider`
 *
 * Voice credentials are read from the owner's local voice credential store
 * (`~/.agentproto/voice-creds/`) with `<SLUG>_API_KEY` host-environment
 * transition fallback. Billing credentials are read from the host environment
 * (`<RAIL>_SECRET_KEY`, `<RAIL>_WEBHOOK_SECRET`, ...) through the kit's
 * read-only environment store. No credential value is ever returned by list
 * tools, and no secret is accepted by MCP setup tools.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { makeBillingRegistry, type BillingRegistry } from "@agentproto/billing"
import { makeVoiceRegistry, type VoiceRegistry } from "@agentproto/voice"
import { z } from "zod"

import { importProviderModule } from "./first-party-modules.js"

export interface RegisterVoiceBillingToolsOptions {
  /** Override the voice registry (tests, a host that bundles providers). */
  voiceRegistry?: VoiceRegistry
  /** Override the billing registry (tests, a host that bundles providers). */
  billingRegistry?: BillingRegistry
}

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

  registerVoiceTranscribeTool(server, voice)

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
/** ~25 MB of audio once decoded; the common vendor upload ceiling. */
/** Ceiling on one vendor transcription request. */
export const TRANSCRIBE_TIMEOUT_MS = 120_000
const MAX_AUDIO_BASE64_CHARS = 34_000_000

/**
 * `voice_transcribe`: audio in, text out, through the host's own STT provider
 * (the same registry as `list_voice_providers`, same host-side credentials).
 * Lets a UI dictate without the browser's Web Speech API, which needs the
 * vendor's cloud and fails with a "network" error in Electron or any browser
 * build without that service.
 */
export function registerVoiceTranscribeTool(server: McpServer, voice: VoiceRegistry): void {
  server.tool(
    "voice_transcribe",
    "Transcribe one audio clip to text with a configured voice provider " +
      "(file STT). Pass the clip base64-encoded with its MIME type. Without " +
      "`provider`, the first ready one of groq, openai, elevenlabs, " +
      "assemblyai, mistral is used. Credentials come from the configured " +
      "voice profile or the host environment (transition fallback).",
    {
      audioBase64: z.string().min(1).describe("The audio clip, base64-encoded (no data: prefix)."),
      mimeType: z.string().min(1).describe("Container type, e.g. audio/webm, audio/mp4, audio/wav."),
      language: z.string().optional().describe("BCP-47 or ISO-639 hint, e.g. fr or fr-FR."),
      provider: z.string().optional().describe("Voice provider slug; default: first ready file-STT provider."),
    },
    async args => {
      const fail = (message: string) => ({
        isError: true as const,
        content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: message }) }],
      })
      if (args.audioBase64.length > MAX_AUDIO_BASE64_CHARS) return fail("audio clip is too large")
      // Raw PCM needs a sample rate this tool does not take: send a container.
      if (/^audio\/(x-)?pcm/i.test(args.mimeType)) {
        return fail("raw audio/pcm is not supported; send a container such as audio/webm or audio/wav")
      }
      try {
        const slugs = args.provider ? [args.provider] : [...TRANSCRIBE_PROVIDER_ORDER]
        const listed = await voice.family.list()
        const ready = new Set(listed.filter(e => e.status === "ready").map(e => e.slug))
        let chosen: { slug: string; stt: Awaited<ReturnType<VoiceRegistry["stt"]>> } | undefined
        for (const slug of slugs) {
          const p = await voice.provider(slug)
          if (!p?.stt || !p.stt.capabilities.file || !ready.has(p.slug)) continue
          chosen = { slug: p.slug, stt: p.stt }
          break
        }
        if (!chosen) {
          return fail(
            args.provider
              ? `voice provider "${args.provider}" has no ready file STT (configure it with \`agentproto voice setup ${args.provider}\` or set its API key on the host)`
              : "no voice provider with file STT is ready; run `agentproto voice setup <provider>` or set GROQ_API_KEY (or OPENAI_API_KEY, MISTRAL_API_KEY) on the daemon host",
          )
        }
        const bytes = Buffer.from(args.audioBase64, "base64")
        const language = args.language?.split("-")[0]?.toLowerCase()
        // Bound a hung vendor request instead of holding the tool open.
        const res = await chosen.stt.transcribe(
          { bytes, mimeType: args.mimeType },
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
