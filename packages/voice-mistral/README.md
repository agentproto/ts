# @agentproto/voice-mistral

Mistral provider for [`@agentproto/voice`](../voice). Talks to api.mistral.ai
directly over HTTP; no agent framework is imported.

- **STT (file)**: Voxtral file transcription,
  `POST /v1/audio/transcriptions` (multipart `file`, `model`, optional
  `language`). Default model `voxtral-mini-transcribe-3-1`; override with
  `stt.modelId`. The sibling `voxtral-small-transcribe-3-1`, the 3.0 ids
  (`voxtral-mini-transcribe-3-0` / `voxtral-small-transcribe-3-0`) and the
  `voxtral-mini-transcribe-3` alias for `-3-0` remain selectable through the
  override. Raw PCM is wrapped in a WAV container first. The docs put the file
  limit at 2 GB on the API (1 GB in AI Studio), recordings over one hour
  supported within that limit (`413` past it), and the context window at
  65,536 tokens shared by audio and `context_bias`. The 54 documented file
  languages are declared; `language` pins one (ISO 639-1 or `yue`) and leaving
  it out lets the model detect it.
- **TTS (file)**: Voxtral TTS, `POST /v1/audio/speech` (JSON: `model`,
  `input`, `voice_id`, optional `language`, `response_format`). Default model
  `voxtral-mini-tts-3-1`; `voxtral-mini-tts-3-0` remains selectable through
  `tts.modelId`. Formats `pcm` (default, for the cascade), `wav`, `mp3`,
  `flac`, `opus`, mono 24 kHz. Every request needs a voice (`voice_id` or `ref_audio`);
  pass the default through the `voiceId` config parameter or per call, or let
  `VOICE_ID` / `MISTRAL_VOICE_ID` supply it through the voice kit. `language`
  is a base language code and the 39 documented base codes are declared.
- No streaming STT, no realtime transcription, no streaming TTS and no
  speaker diarization are implemented. `openStream` throws on both stages.

The key is read lazily from `MISTRAL_API_KEY` and is only sent as a bearer
header. Errors name the HTTP status without echoing the response body or key.
The 3.1 model ids and the transcription (`text` + `usage`) and speech (base64
`audio_data`) response shapes were confirmed against the live API on
2026-12-31 (`GET /v1/models` and real calls).

```ts
import { createMistralProvider } from "@agentproto/voice-mistral"

const mistral = createMistralProvider({ tts: { voiceId: "voice_478" } })
const { text } = await mistral.stt!.transcribe({ bytes, mimeType: "audio/wav" }, { language: "fr" })
const speech = await mistral.tts!.synthesize({ text: "Bonjour.", language: "fr" })
```

Documentation read 2026-12-31:

- https://docs.mistral.ai/studio/audio/speech-to-text/transcribe-files
- https://docs.mistral.ai/studio/audio/text-to-speech/generate-speech
- https://docs.mistral.ai/studio/audio/text-to-speech/voices
- https://docs.mistral.ai/studio/audio/specs-and-limits/limits
- https://docs.mistral.ai/studio/audio/specs-and-limits/audio-formats
- https://docs.mistral.ai/studio/audio/specs-and-limits/languages

Tests run against fixtures and a simulated transport (no network, no key).
