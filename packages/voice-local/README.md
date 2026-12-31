# @agentproto/voice-local

Generic on-device text-to-speech provider for [`@agentproto/voice`](../voice).
It runs locally, on the user's machine: no cloud endpoint, no API key, no
billing, and cost is zero.

The package is data-driven. A **model card** describes the model (id, engine,
languages, voices with label and gender, licence, download size, source URL,
number normalization). An **engine adapter** does three things only: install
check, model download/prepare, and synthesis to WAV. Shared code knows no
engine; adding one is a new adapter and a new card, never a change to the
provider logic. No model weights ship in this package.

## Default: `ptts` + `gradium/phonon-40m-fr`

The default provider pairs the [`ptts`](https://pypi.org/project/ptts/) engine
(the Phonon Rust runtime, installed from PyPI or as a binary on `PATH`) with
the Hugging Face card [`gradium/phonon-40m-fr`](https://huggingface.co/gradium/phonon-40m-fr):

- 15 French voices (9 female, 6 male), mono 24 kHz WAV output
- about 75 MB one-time download (74.6 MB q8 weights; peak memory is around 229 MB), never bundled here
- voices are fetched from the separate `gradium/phonon-voices` catalogue
- licence CC-BY-NC-4.0; the model is gated on Hugging Face
- numbers, currency, dates, emails and units are spelled out by the engine for
  the synthesis language (`fr`)

Setup shows the card to the user first, then downloads the model:

```ts
import { describeModelCard, PHONON_40M_FR, local } from "@agentproto/voice-local"

console.log(describeModelCard(PHONON_40M_FR)) // size, licence, source, voices
await local.tts.prepare({ acknowledge: true }) // explicit confirmation after showing the card
const { bytes } = await local.tts.synthesize({
  text: "Bonjour, ceci est un test.",
  voiceId: "Augustin",
  language: "fr",
})
```

For a gated model, accept its terms on the Hugging Face page and set
`HF_TOKEN` (or run `hf auth login`) before `prepare`. `prepare` downloads the
model and the card's voices once and records a marker keyed to the card,
engine and quantization in the cache (`~/.cache/agentproto/voice-local` by
default); changing the quantization or card voices triggers a fresh prepare,
and synthesis then runs from that cache with `HF_HUB_OFFLINE=1`. Install
`ptts` first with `pip install ptts`,
put the `ptts` binary on `PATH`, or point `PTTS_BIN` / `ptts.command` at it.

Clear typed errors (`LocalTtsError.code`): `ENGINE_MISSING`,
`MODEL_NOT_DOWNLOADED`, `UNKNOWN_VOICE`, `UNSUPPORTED_LANGUAGE`,
`ACKNOWLEDGEMENT_REQUIRED`, `ENGINE_FAILED` and `INVALID_CARD`.

## Adding an engine or a model card

An engine implements `LocalTtsEngine`:

```ts
import type { LocalTtsEngine } from "@agentproto/voice-local"
import { makeLocalTts } from "@agentproto/voice-local"

const myEngine: LocalTtsEngine = {
  id: "my-engine",
  async checkInstall() {},
  async prepare(card) {},
  async synthesize({ card, text, voice, language }) {
    return wavBytes
  },
}

const tts = makeLocalTts({
  engine: myEngine,
  card: {
    id: "acme/my-french-model",
    engine: "my-engine",
    languages: ["fr"],
    voices: [{ label: "Camille", gender: "female" }],
    license: "Apache-2.0",
    downloadSizeMb: 40,
    sourceUrl: "https://example.test/model",
    gated: false,
    sampleRate: 16_000,
    numberNormalization: { enabled: false, mode: "none", description: "Text is spoken as written." },
  },
})
```

`createLocalProvider({ engine, card })` returns a `VoiceProvider` with the
same `local` slug, TTS capabilities, validation and setup flow. The test suite
itself adds a fake second engine against the shared provider to prove no
shared code changes are needed.

## Provider contract

- Registered in `VOICE_CATALOG` as `local` (`@agentproto/voice-local`), stage
  `tts` only.
- File TTS (`synthesize`), no streaming, no chunked input, no vendor cancel.
- Declares the card's languages and output sample rate; validates language and
  voice against the card before touching the engine.
- `LOCAL_API_KEY` exists only because the provider contract requires a
  `<SLUG>_API_KEY` variable; it is never read and no key is needed.

Tests use injected engines and a fake child-process runner; they make no
network calls and need no model weights.
