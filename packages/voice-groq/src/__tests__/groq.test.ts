import { describe, expect, it } from "vitest"
import { VOICE_CATALOG } from "@agentproto/voice"
import { sttConformanceCases } from "@agentproto/voice/testing"
import groqDefault, { createGroqProvider, makeGroqStt, wavFromPcm16, DEFAULT_STT_MODEL } from "../index.js"

const KEY = "test-key-not-a-secret"

/** A transport double: records each request and answers with a Groq-shaped verbose_json body. */
function fakeFetch(status = 200, body: unknown = { text: "Bonjour, ceci est un test.", duration: 2.5, language: "fr" }) {
  const requests: Array<{ url: string; headers: Record<string, string>; form: FormData }> = []
  const f = (async (url: string, init: RequestInit) => {
    requests.push({ url, headers: init.headers as Record<string, string>, form: init.body as FormData })
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { f, requests }
}

describe("provider declaration", () => {
  it("declares only STT, the key variable and the slug", () => {
    const p = createGroqProvider()
    expect(p.slug).toBe("groq")
    expect(p.env.apiKey).toBe("GROQ_API_KEY")
    expect(Object.keys(p.capabilities)).toEqual(["stt"])
    expect(p.stt!.capabilities.streaming).toBe(false)
    expect(p.stt!.capabilities.file).toBe(true)
    expect(p.stt!.models).toEqual({ file: DEFAULT_STT_MODEL })
    expect(groqDefault.slug).toBe("groq")
  })
  it("forwards the transport and model override to STT", async () => {
    const { f, requests } = fakeFetch()
    const p = createGroqProvider({ apiKey: KEY, fetch: f, baseUrl: "http://x.test", stt: { modelId: "whisper-large-v3" } })
    await p.stt!.transcribe({ bytes: new Uint8Array(4), mimeType: "audio/wav" })
    expect(requests[0]!.url).toBe("http://x.test/openai/v1/audio/transcriptions")
    expect(requests[0]!.form.get("model")).toBe("whisper-large-v3")
  })
})

describe("catalog", () => {
  it("is discoverable by the default registry", () => {
    expect(VOICE_CATALOG.find(e => e.slug === "groq")?.packageName).toBe("@agentproto/voice-groq")
  })
})

describe("Whisper on Groq over a simulated transport", () => {
  it("posts a WAV file to the transcription endpoint with bearer auth, model and language", async () => {
    const { f, requests } = fakeFetch()
    const stt = makeGroqStt({ apiKey: KEY, fetch: f })
    const r = await stt.transcribe({ bytes: wavFromPcm16(new Uint8Array(48000), 24000), mimeType: "audio/wav" }, { language: "fr" })
    expect(r).toEqual({ text: "Bonjour, ceci est un test.", durationSeconds: 2.5 })
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions")
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${KEY}`)
    const form = requests[0]!.form
    expect(form.get("model")).toBe(DEFAULT_STT_MODEL)
    expect(form.get("response_format")).toBe("verbose_json")
    expect(form.get("language")).toBe("fr")
    const file = form.get("file") as File
    expect(file.type).toBe("audio/wav")
    expect(file.name).toBe("audio.wav")
  })
  it("wraps raw PCM in a WAV container", async () => {
    const { f, requests } = fakeFetch()
    await makeGroqStt({ apiKey: KEY, fetch: f }).transcribe({ bytes: new Uint8Array(20), mimeType: "audio/pcm", sampleRate: 16000 })
    const file = requests[0]!.form.get("file") as File
    expect(file.type).toBe("audio/wav")
    expect(file.size).toBe(64)
  })
  it("maps an mpeg mime type to the mp3 file name", async () => {
    const { f, requests } = fakeFetch()
    await makeGroqStt({ apiKey: KEY, fetch: f }).transcribe({ bytes: new Uint8Array(8), mimeType: "audio/mpeg" })
    expect((requests[0]!.form.get("file") as File).name).toBe("audio.mp3")
  })
  it("requires sampleRate for raw PCM", async () => {
    const { f } = fakeFetch()
    await expect(makeGroqStt({ apiKey: KEY, fetch: f }).transcribe({ bytes: new Uint8Array(4), mimeType: "audio/pcm" })).rejects.toThrow(/sampleRate/)
  })
  it("reads the key lazily from the function form and fails clearly without one", async () => {
    const { f, requests } = fakeFetch()
    let key: string | undefined
    const stt = makeGroqStt({ apiKey: () => key, fetch: f })
    await expect(stt.transcribe({ bytes: new Uint8Array(4), mimeType: "audio/wav" })).rejects.toThrow(/GROQ_API_KEY/)
    key = "late-key"
    await stt.transcribe({ bytes: new Uint8Array(4), mimeType: "audio/wav" })
    expect(requests[0]!.headers.Authorization).toBe("Bearer late-key")
  })
  it("turns an HTTP error into an error that names the status and not the key", async () => {
    const { f } = fakeFetch(429, "rate limited")
    const stt = makeGroqStt({ apiKey: KEY, fetch: f })
    const err = await stt.transcribe({ bytes: new Uint8Array(4), mimeType: "audio/wav" }).catch((e: Error) => e)
    expect((err as Error).message).toMatch(/429/)
    expect((err as Error).message).not.toContain(KEY)
  })
  it("has no streaming endpoint", async () => {
    await expect(makeGroqStt({ apiKey: KEY }).openStream({} as never)).rejects.toThrow(/streaming/)
  })
  it("wavFromPcm16 writes a valid mono PCM16 header", () => {
    const b = Buffer.from(wavFromPcm16(new Uint8Array(10), 16000))
    expect(b.toString("ascii", 0, 4)).toBe("RIFF")
    expect(b.toString("ascii", 8, 12)).toBe("WAVE")
    expect(b.readUInt32LE(24)).toBe(16000)
    expect(b.readUInt32LE(40)).toBe(10)
    expect(b.byteLength).toBe(54)
  })

  for (const c of sttConformanceCases(makeGroqStt({ apiKey: KEY, fetch: fakeFetch().f }), {
    sampleRate: 24000,
    frames: [{ pcm16: new Int16Array(4800).buffer, sampleRate: 24000, sequenceNumber: 0 }],
  })) {
    it(`conformance: ${c.name}`, c.run)
  }
})
