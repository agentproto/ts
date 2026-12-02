# @agentproto/voice

Reference implementation of AIP-VOICE ([agentproto/agentproto#169](https://github.com/agentproto/agentproto/pull/169),
`voice/v1`, Draft): three provider contracts, one voice session with two
engines, and the variables that choose them.

**Public.** This package is published to npm as `@agentproto/voice`, the base
that provider packages such as `@agentproto/voice-openai` depend on.

## What is here

- `SttProvider`, `TtsProvider`, `RealtimeProvider` and `defineVoiceProvider`
  (`src/types.ts`, `src/define.ts`).
- The provider registry, mounted with `makeProviderFamily()` from
  `@agentproto/provider-kit` (`src/registry.ts`): a slug resolves to an
  in-process provider or to a dynamic import of `@agentproto/voice-<slug>`.
- `VoiceSession` and its two engines: `startRealtime(provider, opts)` and
  `startCascade(opts)` (`src/realtime.ts`, `src/cascade/`).
- The `VOICE_PROVIDER` / `VOICE_STT_PROVIDER` / `VOICE_TTS_PROVIDER` /
  `VOICE_ID` priority rule (`src/selection.ts`).
- Turn-taking bricks for hosts with no native turn-end event: a semantic
  turn end (`createSemanticTurnEnd`, `describeUtterance`, language tables), a
  reply hold (`createReplyHold`) that keeps the reply back until the verdict
  commits, and the original silence window (`createLogicalTurnEnd`).
- Listening-cue bricks: `createListeningController` (a murmur at a breath of
  the speaker, never over a figure or an open sentence), `createNativeMurmurFilter`
  for full-duplex engines that murmur by themselves, and the shared cadence
  limiter (`createCueLimiter`).
- One defaults file, `src/defaults.ts`, every value with its origin.
- `@agentproto/voice/text`: pure spoken-text normalization for any TTS path
  (`src/text/`). `toSpokenText(text, locale?, { stripLabels? })` strips
  markdown, arrows, emojis and URLs and rewrites numbers, dates, times, money,
  percentages, ordinals, abbreviations and units to words (French and
  English); `normalizeWrittenForms`, `splitSpokenText` (sentence-boundary
  split, never mid-sentence), `hasWrittenOnlyContent` (code fences, tables),
  `SPEECH_CHARS_PER_SECOND`, and `spokenTextProcessor({ locale, stripLabels })`, the reference `textOut` transformer named `spoken-text` (holds text to a sentence boundary so a number is never cut between two chunks, passes brain events through). No I/O and no limit policy: label stripping and
  length caps belong to the host.
- `@agentproto/voice/testing`: fake providers, AIP-VOICE conformance cases
  and the duplex comparison harness.

No provider lives here (they are `@agentproto/voice-<slug>` packages) and no
agent framework is imported.

## The cascade

`startCascade` runs the local part of a cascaded conversation: a silence VAD,
barge-in (abort the brain and cancel TTS first, then purge, then emit
`interrupt`), a bounded outbound queue, streaming STT with a fallback to file
transcription, and brain guards. The brain yields reply text; the engine owns
synthesis. `vad: false` is a manual mode (push-to-talk): `commit()` ends the
utterance.

`src/cascade/pipeline.ts` and `src/cascade/speak-turn.ts` hold the call pipeline; the headers say what is left out on purpose and why.

## Defaults

The default engine is the cascade with ElevenLabs on both stages. OpenAI,
AssemblyAI and Gemini are providers selected by slug. A deployment that wants
OpenAI file transcription sets `VOICE_STT_PROVIDER=whisper`: the kit default
changes, no existing value changes meaning.

Also in `src/defaults.ts` (each value with its origin): the turn-level TTS
mode (`ttsMode`, `http-sentence` by default, `ws-continuous` opt-in, the
studio `VOICE_TTS_MODE` spellings accepted and read by `ttsModeFromEnv`), the
per-sentence TTS transport (`ttsTransport`, the provider's streaming socket by
default, `http` to opt out — `ttsTransportFromEnv`), the session mic-idle
close (`idleMicMs`, 60 s by default: vendors that bill the open socket per
second do not keep a forgotten session alive; 0 disables it;
`hooks.onMicIdle` is notified), the three-guard STT dedup (`sttDedup`, on by
default: identical transcripts inside 5 s and echoes of the assistant inside
10 s at 60 % token overlap never start a turn; `false` disables it), the
PCM16 even-chunk guarantee (`Pcm16ChunkAligner`, applied on every emitted
audio frame), and the data-only WebRTC/Opus transport values and per-vendor
billing model ids for future consumers.

Echo guard caveat: the STT dedup also drops a short genuine reply whose tokens
mostly appear in the assistant's last utterance within 10 s (answering "yes"
right after the assistant said "...say yes..."). Tune the thresholds or set
`sttDedup: false` if your prompts invite that kind of reply.

## Usage

```ts
import { makeVoiceRegistry, resolveVoiceSelection, startCascade } from "@agentproto/voice"

const registry = makeVoiceRegistry()
const sel = await resolveVoiceSelection(process.env, registry)
if (sel.engine === "cascade") {
  const session = await startCascade({
    emit, hooks,
    stt: await registry.stt(sel.stt!),
    tts: await registry.tts(sel.tts!),
    ...(sel.voiceId ? { voiceId: sel.voiceId } : {}),
    brain: ({ text, signal }) => myBrain(text, signal), // AsyncIterable<string>
  })
}
```

## Usage sink

Pass `onUsage(usage)` in the start options to receive the final `VoiceUsage`
once when the session closes (cascade or realtime). A sink that throws or
rejects is ignored; it never interrupts audio or fails the close.

## Playback clock

When the host sends reply audio faster than the client plays it, give the
cascade a view of the client's queue so barge-in and turn settling follow what
the caller actually hears:

```ts
import { createPlaybackClock, startCascade } from "@agentproto/voice"

const playback = createPlaybackClock()
// startCascade({ ..., playback })
// after each audio chunk written to the client:  playback.sent(chunkMs)
// when the client flushes its queue (interrupt):  playback.reset()
// emit.interrupt(info) then carries { heardText, unheardText } (cascade engine with a playback view)
```

## Duplex

### The duplex descriptor

A realtime provider may declare `duplex` on its `RealtimeCapabilities`
(optional, additive): a declarative picture of how the vendor takes turns —
`duplexMode` (`full`: listens while it speaks, `vadTurns`: server-detected
turns with barge-in cancellation, `pipeline`: an orchestrated
STT-LLM-TTS chain), `listensWhileSpeaking`, `userInterjectionsTakeTurn`,
`modelInterjections`, who cuts an assistant turn (`interruption`:
`client`/`server`/`inModel`), `serverCancel`, whether turn end is `native`
(a vendor event) or `logical` (the kit's heuristic below), `transcription`,
`contextInjection`, `tools`, audio formats, `transport`s, `voices` and
`vad`. The kit runs no logic on it: it is data for hosts that need to know
what to expect, and for the harness below. `VoiceSessionCapabilities.duplex`
carries what actually ran.

### Logical turn end

For a vendor with no native turn-end event, `createLogicalTurnEnd` decides a
turn ended when the model has been quiet for a window. Any model output
(audio or transcript) re-arms the window; it fires once per opened turn.

```ts
import { createLogicalTurnEnd } from "@agentproto/voice"

const turnEnd = createLogicalTurnEnd({ quietMs: 250, onTurnEnd: () => emit.responseComplete() })
// on every piece of model output:
turnEnd.activity()
// the turn was cut (barge-in): close it without firing
turnEnd.cancel()
// on session close
turnEnd.close()
```

Pure `setTimeout`/`clearTimeout`, so it stays deterministic under fake timers.

### Semantic turn end

Silence alone ends a turn too early when the speaker pauses to think. The
semantic turn end decides on what was said and how it was said: a link word
("... and"), a hesitation sound or a comma means more is coming; an explicit
"that's all" ends the turn at once. Languages are data
(`TURN_END_LANGUAGES`: French and English today; an unknown language keeps the
structural signals only).

```ts
import { createSemanticTurnEnd } from "@agentproto/voice"

const turnEnd = createSemanticTurnEnd({ lang: "en", openMs: 4500 })
// on every final transcript of the speaker:
const v = turnEnd.verdict({ text, silenceMs })
if (v.action === "commit") emit.responseComplete()
// the speaker went on after a pause: let the estimator learn its length
turnEnd.noteResume(pauseMs)
// once a turn is committed
turnEnd.noteTurnEnd(pausedInsideTurn)
```

`verdict()` returns `{ action: "wait" | "commit", reason, holdMs, waitMs,
description }`. Delays are tuned by text (`explicitEndMs`, `closedMs`,
`completeMs`, `shortOpenMs`, `openMs`, `noTextMs`, `maxWaitMs`, `shortWords`,
`learnedShortMs`, `cleanTurnsToLearn`, `adaptiveFactor`); an ambiguous end
never waits less than the longest pause the speaker already resumed after.
`engineEnded: true` lets the engine's own detector confirm a closed sentence
without shortening an open one. `describeUtterance(text, { lang })` exposes
the per-text signal on its own.

`resolveSemanticTurnEnd(spec, { lang, where })` validates a stored `turnEnd`
spec (`{ mode, vadMs, lang, ...tuning }`) and returns the estimator and reply
hold settings, or `null` when the engine's VAD keeps the turn. A bad key or
value throws `VoiceConfigError`.

### Reply hold

The engine's VAD may start answering on a short silence; the reply hold keeps
the audio frames back, unheard, until the semantic estimator commits. If the
speaker goes on, the held reply is dropped. Frames are opaque, so any audio
frame type works.

```ts
import { createReplyHold, createSemanticTurnEnd } from "@agentproto/voice"

const hold = createReplyHold<Uint8Array>({ estimator: createSemanticTurnEnd({ lang: "en" }) })
// the speaker: voiced audio and final transcripts, with the host clock
hold.onSpeakerFrame(true, now)
hold.onSpeakerTranscript(text, now)
// the model's reply frames: play what push() returns now, keep the rest
for (const frame of replyFrames) for (const play of hold.push(frame, now)) play(play)
// on a timer
const released = hold.tick(now)
if (released) released.frames.forEach(play)
// barge-in / a follow-up that needs longer
hold.onInterrupt()
hold.defer(untilMs, now)
```

### Listening cues

A listener murmurs a short "mm-hm" while the speaker is still talking. The
cue waits for a breath of a speaker who has run long enough, never lands on a
figure, a result marker or a sentence still open on a link word, and is
played low. It is not a turn: it never reaches the model and never starts one.

```ts
import { normalizeListeningCues, createListeningController } from "@agentproto/voice"

const options = normalizeListeningCues(true, { enabled: true }, "listeningCues")
const listener = createListeningController({ options: options!, lang: "en" })
listener.voice(frameMs, now) // the speaker's voiced frame
const cue = listener.tick(now, { endVerdict: "wait" })
if (cue?.cue) play(synth(cue.cue), options!.volume)
listener.answerDone() // the counterpart took a full turn
```

`normalizeListeningCues` returns `null` when off and validates the spec
(breath window, minimum speech, cadence floor of 15 s, at most four per
minute, volume, and per-language phrases of at most
`MAX_BACKCHANNEL_WORDS`). A bad value throws `VoiceConfigError`.
`decideListeningCue` is the pure decision; `createNativeMurmurFilter` is the
frame filter for a full-duplex engine that murmurs by itself;
`applyGain`/`trimSilence` scale and trim a cue clip. The shared
`createCueLimiter` enforces at most N per minute, a minimum gap, and no
immediate repeat; time is always passed in.

### The duplex comparison harness

`@agentproto/voice/testing` replays one scripted scenario — synthetic PCM16
user audio, an interruption trigger, optional vendor-side socket events — on
several fake providers and measures, per provider, the turn-take latency
(end of scripted user speech → first assistant output) and the reaction to
interruption (was the interrupt event emitted, how long it took, did the
assistant output stop). Zero network: socket-based fakes run over
`createDuplexSockets()`. It measures provider logic only — not audio
quality, not network latency — and is deterministic under
`vi.useFakeTimers()`.

```ts
import { compareDuplex, createDuplexSockets } from "@agentproto/voice/testing"

const sockets = createDuplexSockets()
const results = await compareDuplex([providerA, providerB], {
  name: "user asks, assistant is cut mid-reply",
  steps: [
    { at: 0, type: "userAudio", ms: 300 },
    { at: 1000, type: "interrupt" },
  ],
}, { sockets: { [providerA.slug]: sockets } })
// [{ provider, turnTakeLatencyMs, interruptEmitted, interruptReactionMs, audioAfterInterrupt, events }]
```

## Browser transport

Two subpaths carry a call between a browser and a session, with no base64 in JSON:

- **Wire format.** Binary frames up: PCM16 mono at 16 kHz (the microphone). Binary frames down: PCM16 mono at 24 kHz (the reply). Text frames: up `{type:"interrupt"}` | `{type:"end"}`; down `ready | user | assistant | interrupt | complete | error | closed` (`ready` carries `inputRate`/`outputRate`, `closed` carries the host's report).
- **`@agentproto/voice/transport`** (server): `attachVoiceSocket(ws, { open, report?, ready? })`. The host opens the session in `open({ emit, playback })`, passing both to `startCascade`; the module keeps the playback clock (`createPlaybackClock`) in step with what it sends and with interrupts. Works with any socket shaped like `WireSocket` (the `ws` package fits).
- **`@agentproto/voice/client`** (browser, no Node imports): `createVoiceClient({ socket, capture, player })`. `createBrowserCapture()` (AudioWorklet microphone, resampled to the announced input rate) and `createBrowserPlayer()` (Web Audio, 1x playback, flushed on interrupt) are the defaults; both are small interfaces, so tests and other platforms plug their own. `client.end()` waits for the server's `closed` message.

**Without WebSocket.** When the proxy in front of the host does not relay WebSocket, the same protocol runs over plain HTTP: `createHttpWireSocket()` (server) is a `WireSocket` for `attachVoiceSocket`, `createHttpClientSocket({ url })` (client) is a `ClientSocket` for `createVoiceClient`. The downstream is one long `GET` (`text/event-stream`, frames numbered by `id`, binary as base64, ends with `event: close`); a dropped stream resumes with `Last-Event-ID` and replays what was missed (410 when the replay buffer no longer holds it). The upstream is small `POST` batches `{first, frames, ack?, fin?}`: frames are numbered, delivered in order, a retried batch is not delivered twice, an early batch waits for the gap. `close()` flushes, sends `fin`, and the server answers with `close` after the `closed` message. The host routes `GET` to `socket.attachDownstream(sink, lastEventId)` (or `serveDownstream(socket, res, lastEventId)` with a Node response) and `POST` to `socket.receiveUpstream(JSON.parse(body))`, one socket per call; authentication stays with the host.

```ts
// server
attachVoiceSocket(ws, {
  open: ({ emit, playback }) => startCascade({ emit, playback, hooks, stt, tts, brain }),
  report: () => usageReport(),
})
// browser
const client = createVoiceClient({ socket: new WebSocket(url), capture: createBrowserCapture(), player: createBrowserPlayer() })
await client.ready
```

The Web Audio defaults need a real browser and are not covered by the automated tests; the protocol, resampling, interrupt and playback-clock behaviour are tested end to end with fake providers over an in-memory socket.

## Brain callbacks and billing events

`deltasToIterable(run)` adapts a callback-style brain (`run(onDelta)`) to the
`AsyncIterable<string>` the cascade expects; a one-block answer with no delta
is still yielded.

`usageToCatalogEvents(session.getUsage(), { providers })` turns the usage record
into `{ kind, modelId, characters | seconds }` events keyed by a catalog id
(`<prefix>/<normalised model>`). Each provider is described by the host
(catalog prefix, vendor model prefix to strip, optional fallback model per
stage); entries with no mapping or no model are listed in `unbilled`, never
guessed. Pricing stays with the host. `meter.setCredentialSource(label)` tags every usage entry with an opaque host-defined label (for example whose key paid); the label is copied onto each event and the kit never interprets it.

## Processors

A cascade session can run **processors**: small named units that change or
watch what flows through four points (`audioIn`, `transcript`, `textOut`,
`audioOut`). Today the cascade engine runs `textOut` (the reply text, before
sentence splitting and TTS); the other three points are *reserved*: a
processor may be declared there and is validated at mount, but the engine
reports it `bypassed` (reason `reserved-hook`) until two products need it.

- **Transformer**: on the path, one item at a time, in the array order. It
  returns the item (changed or not), several items, or `null` to drop it. It has
  a measured time budget (defaults in `VOICE_DEFAULTS.processors`, overridable
  by `budgetMs`, `0` = none); on an exception, a rejection, an invalid result or
  an overrun the input goes on unchanged and `hooks.onProcessorEvent` is told.
  Five failures in a row bypass it for the rest of the call.
- **Observer**: off the path, never awaited, read-only (it gets a frozen copy of
  what leaves the transformers), bounded queue, can `ctx.publish(data)`.
- Every processor has a unique `name`. A transformer declares the facets it
  `modifies`; two transformers of one point that share a facet are only accepted
  if the later one lists every earlier one in `after`. A bad array makes
  `startCascade` reject with a `ProcessorConfigError` (`code`, `names`, `facet`)
  before any socket opens.
- `ctx.signal` is aborted at barge-in (textOut/audioOut) and on close. Pass it to
  any I/O. A processor that ignores it is reported `abandoned` after
  `stopDeadlineMs`; the engine never waits longer than that to interrupt or close.
- `emit.assistantTranscript` shows the brain's own text; the TTS, and the
  characters counted in the usage record, follow the processed text.
- `session.getProcessorStats()` gives `count / p50Ms / p95Ms / maxMs / overruns`
  per processor.

### Writing an overlay

An overlay is a package of your own that exports factories returning processors,
plus a function that assembles the ordered array for a product. Nothing in the
kit knows your product: word lists, phrases and rules are arguments.

```ts
import { defineTransformer, startCascade } from "@agentproto/voice"

/** Replace words the TTS says badly. The list belongs to the caller. */
export const glossary = (entries: Record<string, string>) =>
  defineTransformer({
    name: "glossary",
    hook: "textOut",
    modifies: ["text:glossary"],
    run: chunk => {
      let text = chunk.text
      for (const [word, spoken] of Object.entries(entries)) text = text.split(word).join(spoken)
      return text === chunk.text ? chunk : { ...chunk, text }
    },
  })

export const processorsFor = (product: { glossary: Record<string, string> }) => [glossary(product.glossary)]

// startCascade({ ..., processors: processorsFor(myProduct) })
```

A gain on outbound audio (a reserved point, run here on the runtime) is in
`src/__tests__/processors-example.test.ts` next to the glossary above; both are
executed by the tests.

### Contract tests

`@agentproto/voice/testing` exports `runProcessorContractSuite({ name,
makeSession })` (and `processorContractCases` for another runner): 13 cases for
the active point and the observers. An overlay runs it on its own processor
arrays in CI, and again on every kit version bump. `makeReferenceProcessorSession`
is the kit's own `makeSession`.

## Spec number

The spec is referred to as AIP-VOICE in this package until it has a number in
the canonical registry (draft: agentproto/agentproto#169). `check-aip-refs`
fails on an AIP number that does not resolve yet; the number goes back in once
the spec merges.
