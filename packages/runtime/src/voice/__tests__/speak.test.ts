import { describe, expect, it } from "vitest"
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { defineVoiceProvider, makeVoiceRegistry, writeVoicePreferences, type VoiceProvider } from "@agentproto/voice"
import { makeFakeStt, makeFakeTts } from "@agentproto/voice/testing"
import {
  MAX_SPEAK_TEXT_CHARS,
  SPEAK_PROVIDER_ORDER,
  registerVoiceSpeakTool,
  type RegisterVoiceSpeakToolOptions,
} from "../speak.js"

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>
type Body = { ok?: boolean; error?: string } & Record<string, unknown>

function fakeServer() {
  const tools = new Map<string, Handler>()
  const server = {
    tool: (name: string, _d: string, _s: unknown, handler: Handler) => {
      tools.set(name, handler)
    },
  } as unknown as McpServer
  return { server, tools }
}

interface Answer extends Body {
  provider?: string
  voice?: string | null
  language?: string | null
  characters?: number
  durationSeconds?: number | null
  model?: string | null
  cost?: { amount: number | null; currency: string; status: string }
  file?: { path: string; mimeType: string; bytes: number; sha256: string }
}

function body(res: { content: { text: string }[] }): Answer {
  return JSON.parse(res.content[0]!.text) as Answer
}

const SECRET = "sk-test-voice-secret"
const WAV = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4])

interface Said {
  text: string
  voiceId?: string
  language?: string
}

/** A TTS provider under `slug`, recording what it was asked to speak. */
function fakeProvider(
  slug: string,
  result: () => { bytes: Uint8Array; mimeType: string; durationSeconds?: number; costUsd?: number },
  opts: { rates?: number[]; fails?: boolean } = {},
): { provider: VoiceProvider; said: Said[] } {
  const said: Said[] = []
  const base = makeFakeTts({ slug })
  const tts = {
    ...base,
    capabilities: { ...base.capabilities, file: true, outputSampleRates: opts.rates ?? [24_000] },
    async synthesize(input: Said) {
      said.push({
        text: input.text,
        ...(input.voiceId ? { voiceId: input.voiceId } : {}),
        ...(input.language ? { language: input.language } : {}),
      })
      if (opts.fails) throw new Error("vendor said no")
      return result()
    },
  }
  const provider = defineVoiceProvider({
    slug,
    name: slug,
    env: { apiKey: `${slug.toUpperCase().replace(/-/g, "_")}_API_KEY` },
    tts,
  })
  return { provider, said }
}

interface SetupOptions extends Omit<RegisterVoiceSpeakToolOptions, "getAllowedRoots"> {
  roots: string[]
  /** Ready credentials for each provider of the registry. Default: every one. */
  unready?: readonly string[]
}

async function setup(providers: VoiceProvider[], opts: SetupOptions) {
  const { roots, unready, ...rest } = opts
  const { server, tools } = fakeServer()
  const env: Record<string, string> = {}
  for (const p of providers) {
    if (!(unready ?? []).includes(p.slug)) env[p.env.apiKey] = SECRET
  }
  const registry = makeVoiceRegistry({ providers, env, importPackage: async () => ({}) })
  registerVoiceSpeakTool(server, registry, {
    ...rest,
    getAllowedRoots: () => roots,
    defaultOutputDir: rest.defaultOutputDir ?? join(roots[0]!, "voice"),
  })
  return tools.get("voice_speak")!
}

async function withTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "voice-speak-"))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe("voice_speak", () => {
  it("writes a playable file and answers with the usage data", async () => {
    await withTmp(async dir => {
      const acme = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav", durationSeconds: 1.5 }))
      const speak = await setup([acme.provider], { roots: [dir] })

      const res = await speak({ text: "hello there" })
      expect(res.isError).toBeFalsy()
      const out = body(res)
      expect(out.ok).toBe(true)
      expect(out.provider).toBe("openai")
      expect(out.characters).toBe("hello there".length)
      expect(out.durationSeconds).toBe(1.5)
      expect(out.file?.mimeType).toBe("audio/wav")
      expect(out.file?.bytes).toBe(WAV.byteLength)
      expect(out.file!.path.startsWith(await realpath(join(dir, "voice")))).toBe(true)
      expect(out.file!.path.endsWith(".wav")).toBe(true)
      expect(new Uint8Array(await readFile(out.file!.path))).toEqual(WAV)
      expect(acme.said).toHaveLength(1)
      // No credential ever leaves the daemon.
      expect(res.content[0]!.text).not.toContain(SECRET)
    })
  })

  it("wraps raw PCM in a WAVE container instead of writing bare bytes", async () => {
    await withTmp(async dir => {
      const pcm = new Uint8Array(24_000 * 2) // one second of PCM16 mono at 24 kHz
      const acme = fakeProvider("openai", () => ({ bytes: pcm, mimeType: "audio/pcm" }), { rates: [24_000] })
      const speak = await setup([acme.provider], { roots: [dir] })

      const res = await speak({ text: "hello" })
      expect(res.isError).toBeFalsy()
      const out = body(res)
      expect(out.file?.mimeType).toBe("audio/wav")
      expect(out.file?.bytes).toBe(44 + pcm.byteLength)
      expect(out.durationSeconds).toBe(1)
      const written = await readFile(out.file!.path)
      expect(written.subarray(0, 4).toString("latin1")).toBe("RIFF")
      expect(written.subarray(8, 12).toString("latin1")).toBe("WAVE")
    })
  })

  it("reports an unknown cost as unknown, and keeps a measured zero", async () => {
    await withTmp(async dir => {
      const unknownCost = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const free = fakeProvider("elevenlabs", () => ({ bytes: WAV, mimeType: "audio/wav", costUsd: 0 }))
      const speak = await setup([unknownCost.provider, free.provider], { roots: [dir] })

      expect(body(await speak({ text: "hello", provider: "openai" })).cost).toEqual({
        amount: null,
        currency: "USD",
        status: "unknown",
      })
      expect(body(await speak({ text: "hello", provider: "elevenlabs" })).cost).toEqual({
        amount: 0,
        currency: "USD",
        status: "measured",
      })
    })
  })

  it("routes by the owner's synthesis preference, voice and language", async () => {
    await withTmp(async dir => {
      const acme = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const beta = fakeProvider("elevenlabs", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const speak = await setup([acme.provider, beta.provider], {
        roots: [dir],
        voicePreferences: { uses: { synthesis: { provider: "elevenlabs", voice: "V-two", language: "en-GB" } } },
      })

      const out = body(await speak({ text: "hello" }))
      expect(out.provider).toBe("elevenlabs")
      expect(out.voice).toBe("V-two")
      expect(out.language).toBe("en-GB")
      expect(beta.said).toEqual([{ text: "hello", voiceId: "V-two", language: "en-GB" }])
      expect(acme.said).toHaveLength(0)
    })
  })

  it("reads the daemon's own voice-preferences.json when the host passes none", async () => {
    await withTmp(async dir => {
      const home = join(dir, "home")
      await mkdir(home, { recursive: true })
      await writeVoicePreferences({ defaults: { synthesis: "elevenlabs" }, defaultVoice: "V-home" }, home)
      const acme = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const beta = fakeProvider("elevenlabs", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const speak = await setup([acme.provider, beta.provider], { roots: [dir], home })

      const out = body(await speak({ text: "hello" }))
      expect(out.provider).toBe("elevenlabs")
      expect(out.voice).toBe("V-home")
    })
  })

  it("refuses an output path outside the allowed roots before any synthesis", async () => {
    await withTmp(async dir => {
      const inside = join(dir, "inside")
      await mkdir(inside, { recursive: true })
      const outside = join(dir, "outside")
      await mkdir(outside, { recursive: true })
      const acme = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const speak = await setup([acme.provider], { roots: [inside] })

      const res = await speak({ text: "hello", outputPath: join(outside, "reply.wav") })
      expect(res.isError).toBe(true)
      expect(body(res).error).toMatch(/outside the allowed directories/)
      expect(acme.said).toHaveLength(0)
      await expect(stat(join(outside, "reply.wav"))).rejects.toThrow()
    })
  })

  it("writes to an explicit path inside the roots", async () => {
    await withTmp(async dir => {
      const acme = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const speak = await setup([acme.provider], { roots: [dir] })
      const target = join(dir, "reply.wav")

      const res = await speak({ text: "hello", outputPath: target })
      expect(res.isError).toBeFalsy()
      expect(body(res).file?.path).toBe(await realpath(target))
      expect(new Uint8Array(await readFile(target))).toEqual(WAV)
    })
  })

  it("refuses a protected destination without writing", async () => {
    await withTmp(async dir => {
      const previousHome = process.env.AGENTPROTO_HOME
      const home = join(dir, "home")
      await mkdir(home, { recursive: true })
      await writeFile(join(home, "config.json"), "{}")
      process.env.AGENTPROTO_HOME = home
      try {
        const acme = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav" }))
        const speak = await setup([acme.provider], { roots: [dir] })
        const res = await speak({ text: "hello", outputPath: join(home, "config.json") })
        expect(res.isError).toBe(true)
        expect(body(res).error).toMatch(/no tool writes there/)
        expect(await readFile(join(home, "config.json"), "utf8")).toBe("{}")
      } finally {
        if (previousHome === undefined) delete process.env.AGENTPROTO_HOME
        else process.env.AGENTPROTO_HOME = previousHome
      }
    })
  })

  it("refuses text over the ceiling without calling the provider", async () => {
    await withTmp(async dir => {
      const acme = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const speak = await setup([acme.provider], { roots: [dir], maxTextChars: 10 })

      const res = await speak({ text: "x".repeat(11) })
      expect(res.isError).toBe(true)
      expect(body(res).error).toMatch(/text is too long \(11 characters; the limit for one request is 10\)/)
      expect(acme.said).toHaveLength(0)
    })
  })

  it("sets the documented ceiling", () => {
    expect(MAX_SPEAK_TEXT_CHARS).toBe(4_000)
    expect([...SPEAK_PROVIDER_ORDER]).toEqual(["openai", "elevenlabs", "assemblyai", "mistral", "local"])
  })

  it("names the setup command when no provider is ready, and the known slugs for a bad one", async () => {
    await withTmp(async dir => {
      const { server, tools } = fakeServer()
      registerVoiceSpeakTool(server, makeVoiceRegistry({ providers: [], env: {}, importPackage: async () => ({}) }), {
        getAllowedRoots: () => [dir],
        defaultOutputDir: join(dir, "voice"),
        voicePreferences: {},
      })
      const none = await tools.get("voice_speak")!({ text: "hello" })
      expect(none.isError).toBe(true)
      expect(body(none).error).toMatch(/no voice provider with speech synthesis is ready/)
      expect(body(none).error).toMatch(/agentproto voice setup/)

      const acme = fakeProvider("acme", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const speak = await setup([acme.provider], { roots: [dir] })
      const bad = await speak({ text: "hello", provider: "nope" })
      expect(bad.isError).toBe(true)
      expect(body(bad).error).toMatch(/voice provider "nope" is not available/)
      expect(body(bad).error).toMatch(/acme/)
    })
  })

  it("spells out the configuration of a provider that is not ready", async () => {
    await withTmp(async dir => {
      const acme = fakeProvider("acme", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const speak = await setup([acme.provider], { roots: [dir], unready: ["acme"] })

      const res = await speak({ text: "hello", provider: "acme" })
      expect(res.isError).toBe(true)
      expect(body(res).error).toMatch(/is not ready for speech synthesis/)
      expect(body(res).error).toMatch(/agentproto voice setup acme/)
      expect(body(res).error).toMatch(/ACME_API_KEY/)
      expect(acme.said).toHaveLength(0)
    })
  })

  it("leaves digits alone when the content language is unknown, and reads them only for a known one", async () => {
    await withTmp(async dir => {
      const acme = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const speak = await setup([acme.provider], { roots: [dir] })

      // No language at all: the tokens go, the digits stay. Never another
      // language's number words ("5" must not become "cinq").
      await speak({ text: "I have **5** apples", spokenText: true })
      expect(acme.said.at(-1)!.text).toBe("I have 5 apples")

      // A language the kit knows: the number is spoken.
      await speak({ text: "I have **5** apples", language: "en", spokenText: true })
      expect(acme.said.at(-1)!.text).toBe("I have five apples")

      // A language it does not know: still no invented words.
      await speak({ text: "Ich habe **5** Äpfel", language: "de", spokenText: true })
      expect(acme.said.at(-1)!.text).toBe("Ich habe 5 Äpfel")
    })
  })

  it("creates no default output directory outside the caller's roots", async () => {
    await withTmp(async dir => {
      const inside = join(dir, "inside")
      await mkdir(inside, { recursive: true })
      const outsideDir = join(dir, "outside", "voice")
      const acme = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const speak = await setup([acme.provider], { roots: [inside], defaultOutputDir: outsideDir })

      const res = await speak({ text: "hello" })
      expect(res.isError).toBe(true)
      expect(body(res).error).toMatch(/outside the allowed directories/)
      // The root check runs before mkdir: nothing was created on disk.
      await expect(stat(join(dir, "outside"))).rejects.toThrow()
      expect(acme.said).toHaveLength(0)
    })
  })

  it("refuses a provider that has no speech synthesis stage", async () => {
    await withTmp(async dir => {
      const provider = defineVoiceProvider({
        slug: "earonly",
        name: "Ear only",
        env: { apiKey: "EARONLY_API_KEY" },
        stt: makeFakeStt({ slug: "earonly", file: true }),
      })
      const speak = await setup([provider], { roots: [dir] })

      const res = await speak({ text: "hello", provider: "earonly" })
      expect(res.isError).toBe(true)
      expect(body(res).error).toMatch(/has no speech synthesis stage/)
    })
  })

  it("strips markdown only when asked", async () => {
    await withTmp(async dir => {
      const acme = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav" }))
      const speak = await setup([acme.provider], { roots: [dir] })

      await speak({ text: "**hello** there", language: "en" })
      expect(acme.said.at(-1)!.text).toBe("**hello** there")

      await speak({ text: "**hello** there", language: "en", spokenText: true })
      expect(acme.said.at(-1)!.text).toBe("hello there")
    })
  })

  it("reports a failed synthesis once, with no second call", async () => {
    await withTmp(async dir => {
      const acme = fakeProvider("openai", () => ({ bytes: WAV, mimeType: "audio/wav" }), { fails: true })
      const speak = await setup([acme.provider], { roots: [dir] })

      const res = await speak({ text: "hello" })
      expect(res.isError).toBe(true)
      expect(body(res).error).toMatch(/speech synthesis failed: vendor said no/)
      expect(acme.said).toHaveLength(1)
    })
  })
})
