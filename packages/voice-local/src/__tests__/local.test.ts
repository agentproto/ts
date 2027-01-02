import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { VOICE_CATALOG } from "@agentproto/voice"
import { ttsConformanceCases } from "@agentproto/voice/testing"
import localDefault, {
  createLocalProvider,
  describeModelCard,
  LocalTtsError,
  makeLocalTts,
  makePttsEngine,
  PHONON_40M_FR,
  type CommandResult,
  type CommandRunner,
  type LocalTtsEngine,
  type ModelCard,
} from "../index.js"

const WAV = new Uint8Array(64)
WAV.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
WAV.set([0x57, 0x41, 0x56, 0x45], 8) // WAVE

const FAKE_CARD: ModelCard = {
  id: "acme/fake-fr",
  engine: "fake-engine",
  languages: ["fr"],
  voices: [
    { label: "Camille", gender: "female" },
    { label: "Basile", gender: "male" },
  ],
  license: "MIT",
  downloadSizeMb: 12,
  sourceUrl: "https://example.test/fake",
  gated: false,
  sampleRate: 16_000,
  numberNormalization: { enabled: false, mode: "none", description: "Spoken as written." },
}

function fakeEngine(over: Partial<LocalTtsEngine> = {}) {
  const calls = {
    check: 0,
    prepare: 0,
    synth: [] as Array<{ text: string; voice: string; language: string; card: string }>,
  }
  const engine: LocalTtsEngine = {
    id: "fake-engine",
    async checkInstall() {
      calls.check++
    },
    async prepare() {
      calls.prepare++
    },
    async synthesize(input) {
      calls.synth.push({
        text: input.text,
        voice: input.voice.label,
        language: input.language,
        card: input.card.id,
      })
      return WAV
    },
    ...over,
  }
  return { engine, calls }
}

async function errorOf(p: Promise<unknown>): Promise<LocalTtsError> {
  const err = await p.then(
    () => {
      throw new Error("expected a rejection")
    },
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(LocalTtsError)
  return err as LocalTtsError
}

describe("Phonon 40m French model card", () => {
  it("describes the model, licence, size, source and number normalization", () => {
    expect(PHONON_40M_FR.id).toBe("gradium/phonon-40m-fr")
    expect(PHONON_40M_FR.engine).toBe("ptts")
    expect(PHONON_40M_FR.languages).toEqual(["fr"])
    expect(PHONON_40M_FR.license).toMatch(/CC-BY-NC/)
    expect(PHONON_40M_FR.downloadSizeMb).toBe(74.6)
    expect(PHONON_40M_FR.sourceUrl).toBe("https://huggingface.co/gradium/phonon-40m-fr")
    expect(PHONON_40M_FR.gated).toBe(true)
    expect(PHONON_40M_FR.sampleRate).toBe(24_000)
    expect(PHONON_40M_FR.numberNormalization.enabled).toBe(true)
    expect(PHONON_40M_FR.numberNormalization.mode).toBe("language")
    expect(PHONON_40M_FR.numberNormalization.description).toMatch(/numbers/i)
  })

  it("lists 15 French voices with labels and genders (9 female, 6 male)", () => {
    const voices = PHONON_40M_FR.voices
    expect(voices).toHaveLength(15)
    expect(new Set(voices.map(v => v.label)).size).toBe(15)
    expect(voices.filter(v => v.gender === "female")).toHaveLength(9)
    expect(voices.filter(v => v.gender === "male")).toHaveLength(6)
    expect(voices.map(v => v.label)).toEqual([
      "Noémie", "Coralie", "Tiphaine", "Maëlys", "Orianne", "Solène",
      "Ninon", "Lilou", "Hélène", "Augustin", "Arnaud", "Jules",
      "Baptiste", "Lucien", "Marius",
    ])
  })

  it("prints size, licence, source and voice count for setup", () => {
    const text = describeModelCard(PHONON_40M_FR)
    expect(text).toContain("gradium/phonon-40m-fr")
    expect(text).toContain("74.6 MB")
    expect(text).toContain("CC-BY-NC-4.0")
    expect(text).toContain("https://huggingface.co/gradium/phonon-40m-fr")
    expect(text).toContain("15 (9 female, 6 male)")
    expect(text).toMatch(/numbers/i)
  })
})

describe("catalogue and default provider", () => {
  it("registers local in VOICE_CATALOG without changing the default order", () => {
    expect(VOICE_CATALOG.find(e => e.slug === "local")).toEqual({
      slug: "local",
      name: "Local",
      description: "On-device TTS with model cards and pluggable local engines",
      packageName: "@agentproto/voice-local",
      hint: "tts",
    })
    expect(VOICE_CATALOG[0]!.slug).toBe("elevenlabs")
  })

  it("ships metadata only and never bundles model weights", async () => {
    const pkg = JSON.parse(
      await readFile(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { files?: string[]; dependencies?: Record<string, string> }
    expect(pkg.files).toEqual(["dist", "README.md", "LICENSE"])
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(["@agentproto/voice"])
  })

  it("declares file TTS only, with the card's languages and sample rate", () => {
    const p = localDefault
    expect(p.slug).toBe("local")
    expect(p.name).toBe("Local")
    expect(p.env.apiKey).toBe("LOCAL_API_KEY")
    expect(Object.keys(p.capabilities)).toEqual(["tts"])
    expect(p.tts).toBeDefined()
    expect(p.tts.model).toBe("gradium/phonon-40m-fr")
    expect(p.tts.capabilities).toEqual({
      streaming: false,
      file: true,
      chunkedInput: false,
      cancel: false,
      languages: ["fr"],
      outputSampleRates: [24_000],
    })
    expect(p.modelCard).toBe(PHONON_40M_FR)
    expect(p.engine.id).toBe("ptts")
  })
})

describe("shared local TTS provider", () => {
  it("validates a fake second engine and card with no engine-specific shared code", async () => {
    const { engine, calls } = fakeEngine()
    const tts = makeLocalTts({ engine, card: FAKE_CARD })
    expect(tts.slug).toBe("local")
    expect(tts.engine).toBe("fake-engine")
    expect(tts.model).toBe("acme/fake-fr")
    expect(tts.capabilities.languages).toEqual(["fr"])
    expect(tts.capabilities.outputSampleRates).toEqual([16_000])

    const r = await tts.synthesize({ text: "Bonjour.", voiceId: "Basile", language: "fr-CA" })
    expect(r.mimeType).toBe("audio/wav")
    expect(r.bytes).toBe(WAV)
    // On-device: a measured zero, so a caller can tell it from an unknown price.
    expect(r.costUsd).toBe(0)
    expect(calls.synth).toEqual([{ text: "Bonjour.", voice: "Basile", language: "fr", card: "acme/fake-fr" }])
    expect(calls.check).toBe(1)
  })

  it("builds the same provider shape via createLocalProvider for a second engine", async () => {
    const { engine } = fakeEngine()
    const provider = createLocalProvider({ engine, card: FAKE_CARD })
    expect(provider.slug).toBe("local")
    expect(provider.tts.model).toBe("acme/fake-fr")
    expect(provider.modelCard).toBe(FAKE_CARD)
    expect(provider.engine).toBe(engine)
    const r = await provider.tts.synthesize({ text: "Salut." })
    expect(r.bytes).toBe(WAV)
  })

  it("resolves voices by label, accent-insensitively, and by id; defaults to the first voice", async () => {
    const { engine, calls } = fakeEngine({ id: "ptts" })
    const tts = makeLocalTts({ engine, card: PHONON_40M_FR })
    await tts.synthesize({ text: "a" })
    await tts.synthesize({ text: "b", voiceId: "noemie" })
    await tts.synthesize({ text: "c", voiceId: "Tek4tJXiX6_yvXq7" })
    expect(calls.synth.map(s => s.voice)).toEqual(["Noémie", "Noémie", "Augustin"])
    expect(calls.check).toBe(1)
  })

  it("fails clearly for an unknown voice", async () => {
    const { engine } = fakeEngine()
    const tts = makeLocalTts({ engine, card: FAKE_CARD })
    const err = await errorOf(tts.synthesize({ text: "x", voiceId: "Inconnu" }))
    expect(err.code).toBe("UNKNOWN_VOICE")
    expect(err.message).toContain("Inconnu")
    expect(err.message).toContain("Camille")
    expect(err.message).toContain("Basile")
  })

  it("fails clearly for an unsupported language", async () => {
    const { engine } = fakeEngine()
    const tts = makeLocalTts({ engine, card: FAKE_CARD })
    const err = await errorOf(tts.synthesize({ text: "x", language: "en" }))
    expect(err.code).toBe("UNSUPPORTED_LANGUAGE")
    expect(err.message).toContain('"en"')
    expect(err.message).toContain("fr")
  })

  it("fails clearly when the engine is missing", async () => {
    const { engine, calls } = fakeEngine({
      async checkInstall() {
        throw new LocalTtsError("ENGINE_MISSING", "fake-engine is missing")
      },
    })
    const tts = makeLocalTts({ engine, card: FAKE_CARD })
    const err = await errorOf(tts.synthesize({ text: "x" }))
    expect(err.code).toBe("ENGINE_MISSING")
    expect(err.message).toContain("missing")
    expect(calls.synth).toHaveLength(0)
  })

  it("wraps an untyped install failure as ENGINE_MISSING", async () => {
    const { engine } = fakeEngine({
      async checkInstall() {
        throw new Error("spawn fake ENOENT")
      },
    })
    const tts = makeLocalTts({ engine, card: FAKE_CARD })
    const err = await errorOf(tts.checkInstall())
    expect(err.code).toBe("ENGINE_MISSING")
    expect(err.message).toContain("fake ENOENT")
  })

  it("passes through MODEL_NOT_DOWNLOADED from the engine", async () => {
    const { engine } = fakeEngine({
      async synthesize() {
        throw new LocalTtsError("MODEL_NOT_DOWNLOADED", "model not downloaded")
      },
    })
    const tts = makeLocalTts({ engine, card: FAKE_CARD })
    const err = await errorOf(tts.synthesize({ text: "x" }))
    expect(err.code).toBe("MODEL_NOT_DOWNLOADED")
  })

  it("requires the card acknowledgement before prepare and delegates download", async () => {
    const { engine, calls } = fakeEngine()
    const tts = makeLocalTts({ engine, card: FAKE_CARD })
    const err = await errorOf(tts.prepare({ acknowledge: false } as never))
    expect(err.code).toBe("ACKNOWLEDGEMENT_REQUIRED")
    expect(err.message).toContain("12 MB")
    expect(err.message).toContain("MIT")
    expect(calls.prepare).toBe(0)

    await tts.prepare({ acknowledge: true })
    expect(calls.check).toBe(1)
    expect(calls.prepare).toBe(1)
  })

  it("propagates AbortError from an engine instead of wrapping it as ENGINE_FAILED", async () => {
    const { engine } = fakeEngine({
      async prepare() {
        const err = new Error("The operation was aborted")
        err.name = "AbortError"
        throw err
      },
    })
    const tts = makeLocalTts({ engine, card: FAKE_CARD })
    await expect(tts.prepare({ acknowledge: true })).rejects.toMatchObject({ name: "AbortError" })
  })

  it("refuses a card whose engine id does not match the adapter", () => {
    const { engine } = fakeEngine()
    expect(() => makeLocalTts({ engine, card: { ...FAKE_CARD, engine: "other" } })).toThrow(/other/)
  })

  it("refuses cards with no languages, voices or valid sample rate", () => {
    const { engine } = fakeEngine()
    expect(() => makeLocalTts({ engine, card: { ...FAKE_CARD, languages: [] } })).toThrow(/languages/)
    expect(() => makeLocalTts({ engine, card: { ...FAKE_CARD, voices: [] } })).toThrow(/voices/)
    expect(() => makeLocalTts({ engine, card: { ...FAKE_CARD, sampleRate: 0 } })).toThrow(/sampleRate/)
  })

  it("has no streaming implementation", async () => {
    const { engine } = fakeEngine()
    const tts = makeLocalTts({ engine, card: FAKE_CARD })
    await expect(tts.openStream({})).rejects.toThrow(/streaming/)
  })
})

describe("shared local TTS conformance", () => {
  const tts = makeLocalTts({ engine: fakeEngine().engine, card: FAKE_CARD })
  for (const c of ttsConformanceCases(tts)) it(`conformance: ${c.name}`, c.run)
})

describe("ptts engine adapter", () => {
  function fakeRunner(wav: Uint8Array = WAV, fail?: { match: string; stderr: string; exitCode?: number }) {
    const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = []
    const runner: CommandRunner = async (command, args, opts): Promise<CommandResult> => {
      calls.push({ command, args: [...args], ...(opts?.env ? { env: opts.env } : {}) })
      if (args.includes("--version")) return { exitCode: 0, stdout: "ptts 0.10.2\n", stderr: "" }
      if (fail && args.join(" ").includes(fail.match)) {
        return { exitCode: fail.exitCode ?? 1, stdout: "", stderr: fail.stderr }
      }
      const out = args[args.indexOf("-o") + 1]!
      const input = args[args.indexOf("--file") + 1]!
      expect((await readFile(input, "utf8")).length).toBeGreaterThan(0)
      await writeFile(out, wav)
      return { exitCode: 0, stdout: "", stderr: "" }
    }
    return { runner, calls }
  }

  async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "voice-local-test-"))
    try {
      return await fn(dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  it("reports ENGINE_MISSING when the ptts command is not found", async () => {
    const runner: CommandRunner = async () => {
      const err = new Error("spawn ptts ENOENT") as NodeJS.ErrnoException
      err.code = "ENOENT"
      throw err
    }
    const engine = makePttsEngine({ runner })
    const err = await errorOf(engine.checkInstall())
    expect(err.code).toBe("ENGINE_MISSING")
    expect(err.message).toContain("pip install ptts")
  })

  it("checks install with ptts --version and reports a failed check", async () => {
    const { runner, calls } = fakeRunner()
    const engine = makePttsEngine({ runner })
    await engine.checkInstall()
    expect(calls[0]!.args).toEqual(["--version"])

    const failing = makePttsEngine({
      runner: async () => ({ exitCode: 2, stdout: "", stderr: "broken runtime" }),
    })
    const err = await errorOf(failing.checkInstall())
    expect(err.code).toBe("ENGINE_FAILED")
    expect(err.message).toContain("broken runtime")
  })

  it("refuses synthesis before the model is downloaded, without spawning", async () => {
    await withTempDir(async dir => {
      const { runner, calls } = fakeRunner()
      const engine = makePttsEngine({ runner, stateDir: join(dir, "state") })
      const err = await errorOf(
        engine.synthesize({
          card: PHONON_40M_FR,
          text: "Bonjour.",
          voice: PHONON_40M_FR.voices[0]!,
          language: "fr",
        }),
      )
      expect(err.code).toBe("MODEL_NOT_DOWNLOADED")
      expect(err.message).toContain("74.6 MB")
      expect(err.message).toContain("CC-BY-NC")
      expect(err.message).toContain("prepare({ acknowledge: true })")
      expect(calls).toHaveLength(0)
    })
  })

  it("downloads every listed voice at prepare and synthesizes WAV from the cache", async () => {
    await withTempDir(async dir => {
      const { runner, calls } = fakeRunner()
      const engine = makePttsEngine({ runner, stateDir: join(dir, "state"), env: { PATH: "/usr/bin" } })
      const tts = makeLocalTts({ engine, card: PHONON_40M_FR })

      await tts.prepare({ acknowledge: true })
      // One --version check plus one ptts run per voice in the card.
      const downloads = calls.filter(c => !c.args.includes("--version"))
      expect(downloads).toHaveLength(15)
      expect(downloads.map(c => c.args[c.args.indexOf("--voice") + 1])).toEqual(
        PHONON_40M_FR.voices.map(v => v.label),
      )
      for (const c of downloads) {
        expect(c.args).toContain("hf://gradium/phonon-40m-fr")
        expect(c.args[c.args.indexOf("--lang") + 1]).toBe("fr")
        expect(c.args[c.args.indexOf("--quant") + 1]).toBe("q8")
      }

      await tts.prepare({ acknowledge: true })
      expect(calls.filter(c => !c.args.includes("--version"))).toHaveLength(15)

      const out = await tts.synthesize({ text: "Bonjour.", voiceId: "Augustin", language: "fr" })
      expect(out.mimeType).toBe("audio/wav")
      expect(out.bytes).toEqual(WAV)
      const synthCall = calls.at(-1)!
      expect(synthCall.args).toContain("hf://gradium/phonon-40m-fr")
      expect(synthCall.args[synthCall.args.indexOf("--voice") + 1]).toBe("Augustin")
      expect(synthCall.args).toContain("--file")
      expect(synthCall.args).toContain("-o")
      expect(synthCall.env?.HF_HUB_OFFLINE).toBe("1")
      expect(downloads[0]!.env?.HF_HUB_OFFLINE).toBeUndefined()
      expect(downloads[0]!.env?.HF_TOKEN).toBeUndefined()
    })
  })

  it("re-runs prepare when quantization or the card voice list changes", async () => {
    await withTempDir(async dir => {
      const { runner, calls } = fakeRunner()
      const stateDir = join(dir, "state")
      const oneVoice = { ...PHONON_40M_FR, voices: [PHONON_40M_FR.voices[0]!] }
      const downloads = () => calls.filter(c => !c.args.includes("--version"))

      const q8 = makePttsEngine({ runner, stateDir, quant: "q8" })
      await q8.prepare(oneVoice)
      expect(downloads()).toHaveLength(1)
      await q8.prepare(oneVoice)
      expect(downloads()).toHaveLength(1)

      const q4 = makePttsEngine({ runner, stateDir, quant: "q4" })
      await q4.prepare(oneVoice)
      expect(downloads()).toHaveLength(2)
      expect(downloads()[1]!.args[downloads()[1]!.args.indexOf("--quant") + 1]).toBe("q4")

      const differentVoice = { ...oneVoice, voices: [PHONON_40M_FR.voices[1]!] }
      await q4.prepare(differentVoice)
      expect(downloads()).toHaveLength(3)
      expect(downloads()[2]!.args[downloads()[2]!.args.indexOf("--voice") + 1]).toBe("Coralie")
    })
  })

  it("refuses a card for another engine in prepare and synthesize without spawning", async () => {
    await withTempDir(async dir => {
      const { runner, calls } = fakeRunner()
      const engine = makePttsEngine({ runner, stateDir: join(dir, "state") })
      const card = { ...PHONON_40M_FR, engine: "other" }

      const prepErr = await errorOf(engine.prepare(card))
      expect(prepErr.code).toBe("INVALID_CARD")
      expect(prepErr.message).toContain("other")

      const synthErr = await errorOf(
        engine.synthesize({ card, text: "Bonjour.", voice: card.voices[0]!, language: "fr" }),
      )
      expect(synthErr.code).toBe("INVALID_CARD")
      expect(calls).toHaveLength(0)
    })
  })

  it("preserves AbortError when prepare is aborted mid-download", async () => {
    await withTempDir(async dir => {
      const controller = new AbortController()
      const argsSeen: string[][] = []
      const runner: CommandRunner = async (_command, args) => {
        argsSeen.push([...args])
        if (args.includes("--version")) return { exitCode: 0, stdout: "ptts 0.10.2\n", stderr: "" }
        controller.abort()
        const err = new Error("The operation was aborted")
        err.name = "AbortError"
        throw err
      }
      const engine = makePttsEngine({ runner, stateDir: join(dir, "state"), env: { PATH: "/usr/bin" } })
      const card = { ...PHONON_40M_FR, voices: [PHONON_40M_FR.voices[0]!] }
      const tts = makeLocalTts({ engine, card })
      const err = await tts.prepare({ acknowledge: true, signal: controller.signal }).then(
        () => {
          throw new Error("expected prepare to reject")
        },
        (e: unknown) => e,
      )
      expect(err).not.toBeInstanceOf(LocalTtsError)
      expect(err).toMatchObject({ name: "AbortError" })
      expect(argsSeen.filter(args => !args.includes("--version"))).toHaveLength(1)
    })
  })

  it("passes the configured environment to prepare, including HF_TOKEN for a gated model", async () => {
    await withTempDir(async dir => {
      const { runner, calls } = fakeRunner()
      const engine = makePttsEngine({
        runner,
        stateDir: join(dir, "state"),
        env: { PATH: "/usr/bin", HF_TOKEN: "hf_test" },
      })
      await engine.prepare({ ...PHONON_40M_FR, voices: [PHONON_40M_FR.voices[0]!] })
      expect(calls[0]!.env?.HF_TOKEN).toBe("hf_test")
      expect(calls[0]!.env?.HF_HUB_OFFLINE).toBeUndefined()
    })
  })

  it("explains gated-model authentication when prepare fails", async () => {
    await withTempDir(async dir => {
      const { runner } = fakeRunner(WAV, { match: "--model", stderr: "401 gated repo" })
      const engine = makePttsEngine({ runner, stateDir: join(dir, "state") })
      const err = await errorOf(engine.prepare(PHONON_40M_FR))
      expect(err.code).toBe("ENGINE_FAILED")
      expect(err.message).toContain("https://huggingface.co/gradium/phonon-40m-fr")
      expect(err.message).toContain("HF_TOKEN")
      expect(err.message).toContain("401 gated repo")
    })
  })

  it("reports failed synthesis without leaking a huge stderr body", async () => {
    await withTempDir(async dir => {
      const { runner } = fakeRunner()
      const card = { ...PHONON_40M_FR, voices: [PHONON_40M_FR.voices[0]!] }
      const engine = makePttsEngine({ runner, stateDir: join(dir, "state") })
      await engine.prepare(card)
      const failing = makePttsEngine({
        runner: async (command, args, opts) => {
          if (args.includes("--version")) return { exitCode: 0, stdout: "ok", stderr: "" }
          return { exitCode: 1, stdout: "", stderr: "x".repeat(2000) }
        },
        stateDir: join(dir, "state"),
      })
      const err = await errorOf(
        failing.synthesize({
          card,
          text: "Bonjour.",
          voice: card.voices[0]!,
          language: "fr",
        }),
      )
      expect(err.code).toBe("ENGINE_FAILED")
      expect(err.message.length).toBeLessThan(500)
      expect(engine).toBeDefined()
      expect(runner).toBeDefined()
    })
  })
})
