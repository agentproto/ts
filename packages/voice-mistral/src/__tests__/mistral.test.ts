import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { VOICE_CATALOG, VOICE_DEFAULTS } from "@agentproto/voice"
import { sttConformanceCases, ttsConformanceCases } from "@agentproto/voice/testing"
import mistralDefault, {
  createMistralProvider,
  makeMistralStt,
  makeMistralTts,
  wavFromPcm16,
  DEFAULT_STT_MODEL,
  DEFAULT_TTS_MODEL,
  STT_LANGUAGES,
  TTS_LANGUAGES,
} from "../index.js"

const KEY = "test-key-not-a-secret"
const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures")
const fixture = <T>(name: string): T => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as T

function fakeFetch(status = 200, body: unknown = {}) {
  const requests: Array<{ url: string; headers: Record<string, string>; body: BodyInit | null | undefined }> = []
  const f = (async (url: string, init: RequestInit) => {
    requests.push({ url, headers: init.headers as Record<string, string>, body: init.body })
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { f, requests }
}

describe("fixtures", () => {
  it("hold recorded-shape exchanges, with no key or authorization header", () => {
    const files = readdirSync(dir)
    expect(files.sort()).toEqual(["stt-file.json", "tts-http.json"])
    for (const f of files) {
      const text = readFileSync(join(dir, f), "utf8")
      expect(text).not.toContain(KEY)
      expect(text).not.toMatch(/authorization/i)
      expect(text).not.toMatch(/bearer/i)
      expect(text.length).toBeLessThan(20_000)
    }
  })
})

describe("provider declaration", () => {
  it("declares STT and TTS, the key variable, models and only documented capabilities", () => {
    const p = createMistralProvider()
    expect(p.slug).toBe("mistral")
    expect(p.name).toBe("Mistral")
    expect(p.env.apiKey).toBe("MISTRAL_API_KEY")
    expect(Object.keys(p.capabilities).sort()).toEqual(["stt", "tts"])
    expect(p.stt!.capabilities).toMatchObject({
      streaming: false,
      file: true,
      partials: false,
      serverEndpointing: false,
      manualCommit: false,
    })
    expect(p.stt!.models).toEqual({ file: DEFAULT_STT_MODEL })
    expect(p.stt!.capabilities.languages).toEqual(STT_LANGUAGES)
    expect(p.stt!.capabilities.languages).toContain("fr")
    expect(p.stt!.capabilities.languages).toHaveLength(54)
    expect(p.tts!.model).toBe(DEFAULT_TTS_MODEL)
    expect(p.tts!.capabilities).toMatchObject({
      streaming: false,
      file: true,
      chunkedInput: false,
      cancel: false,
      outputSampleRates: [24000],
    })
    expect(p.tts!.capabilities.languages).toEqual(TTS_LANGUAGES)
    expect(p.tts!.capabilities.languages).toContain("en")
    expect(p.tts!.capabilities.languages).toHaveLength(39)
    expect(mistralDefault.slug).toBe("mistral")
  })
})

describe("catalog and default order", () => {
  it("lists Mistral next to the other voice providers without changing the unset-provider order", () => {
    const entry = VOICE_CATALOG.find(e => e.slug === "mistral")
    expect(entry).toEqual({
      slug: "mistral",
      name: "Mistral",
      description: "Voxtral file STT and TTS",
      packageName: "@agentproto/voice-mistral",
      hint: "stt · tts",
    })
    // The catalogue order used when no provider is named starts on the same entry.
    expect(VOICE_CATALOG[0]!.slug).toBe("elevenlabs")
    expect(VOICE_DEFAULTS.selection.stt.value).toBe("elevenlabs")
    expect(VOICE_DEFAULTS.selection.tts.value).toBe("elevenlabs")
    expect(VOICE_DEFAULTS.selection.realtime.value).toBe("elevenlabs")
  })
})

describe("STT over a simulated transport", () => {
  const sample = fixture<{ response: { body: Record<string, unknown> } }>("stt-file")
  const sttBody = sample.response.body

  it("posts a WAV file to the transcriptions endpoint with bearer auth, model and language", async () => {
    const { f, requests } = fakeFetch(200, sttBody)
    const stt = makeMistralStt({ apiKey: KEY, fetch: f })
    const r = await stt.transcribe(
      { bytes: wavFromPcm16(new Uint8Array(48000), 24000), mimeType: "audio/wav" },
      { language: "fr" },
    )
    expect(r).toEqual({ text: "Bonjour, ceci est un test de la voix.", durationSeconds: 2.5 })
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe("https://api.mistral.ai/v1/audio/transcriptions")
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${KEY}`)
    const form = requests[0]!.body as FormData
    expect(form.get("model")).toBe(DEFAULT_STT_MODEL)
    expect(form.get("language")).toBe("fr")
    const file = form.get("file") as File
    expect(file.type).toBe("audio/wav")
    expect(file.name).toBe("audio.wav")
  })

  it("wraps raw PCM in a WAV container and requires sampleRate", async () => {
    const { f, requests } = fakeFetch(200, sttBody)
    const stt = makeMistralStt({ apiKey: KEY, fetch: f })
    await expect(stt.transcribe({ bytes: new Uint8Array(4), mimeType: "audio/pcm" })).rejects.toThrow(/sampleRate/)
    await stt.transcribe({ bytes: new Uint8Array(20), mimeType: "audio/pcm", sampleRate: 16000 })
    const file = (requests[0]!.body as FormData).get("file") as File
    expect(file.type).toBe("audio/wav")
    expect(file.size).toBe(64)
  })

  it("transcribes a local file by path, streaming it instead of taking bytes", async () => {
    const { mkdtemp, rm, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { f, requests } = fakeFetch(200, sttBody)
    const dir = await mkdtemp(join(tmpdir(), "mistral-stt-"))
    try {
      const filePath = join(dir, "clip.webm")
      await writeFile(filePath, "audio-bytes")
      const r = await makeMistralStt({ apiKey: KEY, fetch: f }).transcribe({ filePath, mimeType: "audio/webm" })
      expect(r.text).toBe("Bonjour, ceci est un test de la voix.")
      expect(requests).toHaveLength(1)
      const file = (requests[0]!.body as FormData).get("file") as File
      // The API reads the container from the file name; the file is read lazily from disk.
      expect(file.name).toBe("audio.webm")
      expect(file.type).toBe("audio/webm")
      expect(await file.text()).toBe("audio-bytes")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("returns the detected language and duration when the API includes them", async () => {
    const { f } = fakeFetch(200, {
      text: "bonjour",
      language: "fr",
      usage: { prompt_audio_seconds: 1.25 },
    })
    const r = await makeMistralStt({ apiKey: KEY, fetch: f }).transcribe(
      { bytes: new Uint8Array(4), mimeType: "audio/ogg" },
    )
    expect(r).toEqual({ text: "bonjour", language: "fr", durationSeconds: 1.25 })
  })

  it("maps an mpeg mime type to the mp3 file name and supports model override", async () => {
    const { f, requests } = fakeFetch(200, sttBody)
    await makeMistralStt({ apiKey: KEY, fetch: f, modelId: "voxtral-small-transcribe-3-1" }).transcribe(
      { bytes: new Uint8Array(8), mimeType: "audio/mpeg" },
    )
    const form = requests[0]!.body as FormData
    expect((form.get("file") as File).name).toBe("audio.mp3")
    expect(form.get("model")).toBe("voxtral-small-transcribe-3-1")
  })

  it("reads the key lazily, fails clearly without one, and never puts the key in an error", async () => {
    const { f, requests } = fakeFetch(429, "rate limited")
    let key: string | undefined
    const stt = makeMistralStt({ apiKey: () => key, fetch: f })
    await expect(stt.transcribe({ bytes: new Uint8Array(4), mimeType: "audio/wav" })).rejects.toThrow(/MISTRAL_API_KEY/)
    key = KEY
    await expect(stt.transcribe({ bytes: new Uint8Array(4), mimeType: "audio/wav" })).rejects.toThrow(/429/)
    try {
      await stt.transcribe({ bytes: new Uint8Array(4), mimeType: "audio/wav" })
    } catch (err) {
      expect((err as Error).message).toContain("429")
      expect((err as Error).message).not.toContain(KEY)
      expect((err as Error).message).not.toContain("rate limited")
    }
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${KEY}`)
  })

  it("has no streaming endpoint", async () => {
    await expect(makeMistralStt({ apiKey: KEY }).openStream({} as never)).rejects.toThrow(/streaming/)
  })

  it("wavFromPcm16 writes a valid mono PCM16 header", () => {
    const b = Buffer.from(wavFromPcm16(new Uint8Array(10), 16000))
    expect(b.toString("ascii", 0, 4)).toBe("RIFF")
    expect(b.toString("ascii", 8, 12)).toBe("WAVE")
    expect(b.readUInt32LE(24)).toBe(16000)
    expect(b.readUInt32LE(40)).toBe(10)
    expect(b.byteLength).toBe(54)
  })

  for (const c of sttConformanceCases(
    makeMistralStt({ apiKey: KEY, fetch: fakeFetch(200, sttBody).f }),
    {
      sampleRate: 24000,
      frames: [{ pcm16: new Int16Array(4800).buffer, sampleRate: 24000, sequenceNumber: 0 }],
    },
  )) {
    it(`conformance: ${c.name}`, c.run)
  }
})

describe("TTS over a simulated transport", () => {
  const sample = fixture<{ response: { body: { audio_data: string } } }>("tts-http")
  const ttsBody = sample.response.body

  it("synthesizes audio bytes and format with model, default voice, language and base64 decoding", async () => {
    const { f, requests } = fakeFetch(200, ttsBody)
    const tts = makeMistralTts({ apiKey: KEY, fetch: f, voiceId: "voice_478" })
    const r = await tts.synthesize({ text: "Bonjour, ceci est un test de la voix.", language: "fr" })
    expect(Array.from(r.bytes)).toEqual(Array.from(Buffer.from(ttsBody.audio_data, "base64")))
    expect(r.mimeType).toBe("audio/pcm")
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe("https://api.mistral.ai/v1/audio/speech")
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${KEY}`)
    expect(requests[0]!.headers["content-type"]).toBe("application/json")
    expect(JSON.parse(requests[0]!.body as string)).toEqual({
      model: DEFAULT_TTS_MODEL,
      input: "Bonjour, ceci est un test de la voix.",
      voice_id: "voice_478",
      language: "fr",
      response_format: "pcm",
    })
  })

  it("takes the default voice as a parameter and lets a call override voice and format", async () => {
    const { f, requests } = fakeFetch(200, ttsBody)
    const withDefault = makeMistralTts({ apiKey: KEY, fetch: f, voiceId: "gb_jane_neutral", responseFormat: "wav" })
    const r = await withDefault.synthesize({ text: "Hello." })
    expect(r.mimeType).toBe("audio/wav")
    expect(JSON.parse(requests[0]!.body as string)).toEqual({
      model: DEFAULT_TTS_MODEL,
      input: "Hello.",
      voice_id: "gb_jane_neutral",
      response_format: "wav",
    })
    await withDefault.synthesize({ text: "Salut.", voiceId: "voice_589" })
    expect(JSON.parse(requests[1]!.body as string).voice_id).toBe("voice_589")
  })

  it("requires a voice parameter, with a clear error that never carries the key", async () => {
    const { f } = fakeFetch(200, ttsBody)
    const tts = makeMistralTts({ apiKey: KEY, fetch: f })
    try {
      await tts.synthesize({ text: "Hello." })
      throw new Error("expected synthesize to fail")
    } catch (err) {
      expect((err as Error).message).toMatch(/voiceId/)
      expect((err as Error).message).not.toContain(KEY)
    }
  })

  it("reads the key lazily and turns an HTTP error into a message with status, no key and no body echo", async () => {
    const { f } = fakeFetch(401, "invalid key")
    let key: string | undefined
    const tts = makeMistralTts({ apiKey: () => key, fetch: f, voiceId: "voice_478" })
    await expect(tts.synthesize({ text: "Hello." })).rejects.toThrow(/MISTRAL_API_KEY/)
    key = KEY
    const err = await tts.synthesize({ text: "Hello." }).catch((e: Error) => e)
    expect((err as Error).message).toMatch(/401/)
    expect((err as Error).message).not.toContain(KEY)
    expect((err as Error).message).not.toContain("invalid key")
  })

  it("has no streaming endpoint", async () => {
    await expect(makeMistralTts({ apiKey: KEY, voiceId: "voice_478" }).openStream({} as never)).rejects.toThrow(/streaming/)
  })

  for (const c of ttsConformanceCases(
    makeMistralTts({ apiKey: KEY, fetch: fakeFetch(200, ttsBody).f, voiceId: "voice_478" }),
  )) {
    it(`conformance: ${c.name}`, c.run)
  }
})

describe("catalog model metadata", () => {
  it("advertises the 3.1 Voxtral models by default", () => {
    expect(DEFAULT_STT_MODEL).toBe("voxtral-mini-transcribe-3-1")
    expect(DEFAULT_TTS_MODEL).toBe("voxtral-mini-tts-3-1")
    const p = createMistralProvider()
    expect(p.stt!.models).toEqual({ file: "voxtral-mini-transcribe-3-1" })
    expect(p.tts!.model).toBe("voxtral-mini-tts-3-1")
  })

  it("keeps the 3.0 ids, the transcript alias and the small model selectable through modelId", () => {
    const legacy = createMistralProvider({
      stt: { modelId: "voxtral-mini-transcribe-3" },
      tts: { modelId: "voxtral-mini-tts-3-0" },
    })
    expect(legacy.stt!.models).toEqual({ file: "voxtral-mini-transcribe-3" })
    expect(legacy.tts!.model).toBe("voxtral-mini-tts-3-0")
    const small = createMistralProvider({ stt: { modelId: "voxtral-small-transcribe-3-1" } })
    expect(small.stt!.models).toEqual({ file: "voxtral-small-transcribe-3-1" })
  })
})
