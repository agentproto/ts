/**
 * AIP-VOICE VOICE: the three provider contracts and the voice session.
 *
 * Source of truth: the VOICE spec in agentproto/agentproto. Names and
 * rules below follow that document; a rule quoted here is quoted from it.
 *
 * No agent framework is imported here or anywhere in this package.
 */

import type { ProcessorEvent, ProcessorStats, VoiceProcessors } from "./processors.js"

/** Audio on every boundary: PCM16 little-endian, mono. */
export interface AudioFrame {
  pcm16: ArrayBuffer
  sampleRate: number
  /** Monotonic, preserved end to end. */
  sequenceNumber: number
}

// ── STT ─────────────────────────────────────────────────────────────

export interface SttCapabilities {
  /** `openStream` is implemented. */
  streaming: boolean
  /** `transcribe` is implemented. */
  file: boolean
  /** The stream emits partial transcripts. */
  partials: boolean
  /** The vendor decides where an utterance ends. */
  serverEndpointing: boolean
  /** `commit()` requests a final on demand. */
  manualCommit: boolean
  /** BCP-47; empty means vendor default. */
  languages: readonly string[]
  sampleRates: readonly number[]
  /** Maximum accepted file size in bytes, when the provider declares one. */
  maxFileBytes?: number
}

export interface SttStreamOptions {
  language?: string
  sampleRate: number
  signal?: AbortSignal
}

export interface SttTranscript {
  text: string
  startMs?: number
  endMs?: number
}

export interface SttStream {
  pushAudio(frame: AudioFrame): void
  /** Ask for a final for the audio pushed so far. */
  commit(): void
  on(event: "partial" | "final", cb: (t: SttTranscript) => void): void
  on(event: "error", cb: (err: Error) => void): void
  on(event: "closed", cb: () => void): void
  close(): Promise<void>
}

export interface SttFileInput {
  /** Audio bytes. Provide `bytes` or `filePath` (or both). */
  bytes?: Uint8Array
  /**
   * Local audio file path to read from. Providers that support it can stream
   * the file instead of buffering the whole payload in memory.
   */
  filePath?: string
  /** A container type, or `audio/pcm` for raw PCM16. */
  mimeType: string
  /** REQUIRED when `mimeType` is `audio/pcm`, ignored otherwise. */
  sampleRate?: number
}

/** A timed piece of a file transcript, typically one speaker's utterance. */
export interface SttSegment {
  text: string
  /** Milliseconds from the start of the media. */
  startMs: number
  /** Milliseconds from the start of the media. */
  endMs: number
  /** Stable speaker identifier within this transcript, when known. */
  speaker?: string
  /** BCP-47 code for this segment, when the vendor reports it. */
  language?: string
}

export interface SttWord {
  text: string
  /** Milliseconds from the start of the media. */
  startMs: number
  /** Milliseconds from the start of the media. */
  endMs: number
  confidence?: number
  speaker?: string
}

export interface SttResult {
  text: string
  language?: string
  durationSeconds?: number
  /** Model that actually processed the file, when the vendor reports it. */
  model?: string
  /** Present when the vendor returns timed utterances or segments. */
  segments?: SttSegment[]
  /** Present when the vendor returns word timings. */
  words?: SttWord[]
  /** Known cost in US dollars; omitted when the vendor does not report it. */
  costUsd?: number
}

export interface SttFileOptions {
  /** BCP-47 language code fixed for the whole file. */
  language?: string
  signal?: AbortSignal
  /** Ask for speaker separation; requires the vendor to label every segment. */
  speakerLabels?: boolean
  /** The audio may switch languages; detect and transcribe them together. */
  multilingual?: boolean
}

export interface SttProvider {
  readonly slug: string
  /**
   * The vendor models the provider transcribes with, when it knows them: the
   * realtime stream and file transcription usually run different models. The
   * cascade copies the one that produced each utterance onto the STT usage
   * entry so a host can price the seconds against the model that ran.
   */
  readonly models?: { readonly stream?: string; readonly file?: string }
  readonly capabilities: SttCapabilities
  openStream(opts: SttStreamOptions): Promise<SttStream>
  transcribe(
    input: SttFileInput,
    opts?: SttFileOptions,
  ): Promise<SttResult>
}

// ── TTS ─────────────────────────────────────────────────────────────

export interface TtsCapabilities {
  streaming: boolean
  file: boolean
  /** Text may arrive in pieces on one stream. */
  chunkedInput: boolean
  /** `cancel()` stops generation at the vendor. */
  cancel: boolean
  languages: readonly string[]
  outputSampleRates: readonly number[]
}

export interface TtsStreamOptions {
  voiceId?: string
  language?: string
  sampleRate?: number
  signal?: AbortSignal
}

export interface TtsStream {
  /** Chunks of one reply, in order. */
  sendText(chunk: string): void
  /** Generate what is buffered now, keep the stream open. */
  flush(): void
  /** No more text for this reply; remaining audio is still delivered. */
  end(): void
  /** Interruption: stop now. After it returns no `audio` and no `done`. */
  cancel(): void
  on(event: "audio", cb: (frame: AudioFrame) => void): void
  on(event: "done", cb: () => void): void
  on(event: "error", cb: (err: Error) => void): void
  close(): Promise<void>
}

export interface TtsResult {
  bytes: Uint8Array
  mimeType: string
  durationSeconds?: number
  /**
   * Known cost in US dollars; omitted when the vendor does not report it.
   * `0` is for a run that genuinely costs nothing (on-device synthesis), never
   * a stand-in for "not known": omit the field when the price is unknown.
   */
  costUsd?: number
}

export interface TtsProvider {
  readonly slug: string
  /**
   * The vendor model the provider synthesizes with, when it knows one. The
   * cascade copies it onto the TTS usage entry so a host can price the
   * characters against the model that actually ran.
   */
  readonly model?: string
  readonly capabilities: TtsCapabilities
  openStream(opts: TtsStreamOptions): Promise<TtsStream>
  synthesize(input: {
    text: string
    voiceId?: string
    language?: string
    signal?: AbortSignal
  }): Promise<TtsResult>
}

// ── Session ─────────────────────────────────────────────────────────

export interface VoiceToolSchema {
  name: string
  description?: string
  parameters: Record<string, unknown>
}

export interface VoiceHistoryMessage {
  role: "system" | "user" | "assistant"
  content: string
}

/** Host side, all optional. */
export interface VoiceHooks {
  getSystemPrompt?(): Promise<string>
  getTools?(): Promise<VoiceToolSchema[]>
  loadHistory?(): Promise<VoiceHistoryMessage[]>
  onToolCall?(name: string, args: unknown): Promise<unknown>
  onTranscript?(turn: {
    role: "user" | "assistant"
    text: string
    finalizedAt: number
  }): Promise<void>
  /**
   * The mic went silent for the session idle bound (defaults.ts
   * `session.idleMicMs`, 60 s) and the session closed itself: the vendor
   * socket billed by the second is gone, and the host starts a fresh
   * session when the caller speaks again. Never called when the bound is
   * disabled (`idleMicMs: 0`).
   */
  onMicIdle?(info: { idleMs: number }): void | Promise<void>
  /**
   * Something happened to a processor (error, budget overrun, abandoned,
   * dropped, bypassed, published). Called without waiting; a throw is ignored.
   */
  onProcessorEvent?(event: ProcessorEvent): void
}

/**
 * What the caller heard of the assistant turn that was cut. Both halves come
 * from the text the engine sent to speech synthesis, in order: `heardText`
 * followed by `unheardText` is the whole reply. An estimate from the audio
 * delivered and the host's playback queue, cut at a word boundary.
 */
export interface InterruptInfo {
  /** The part of the reply already played to the caller. */
  heardText: string
  /** The rest: text played never, or not yet spoken, when the turn was cut. */
  unheardText: string
}

export interface VoiceEmit {
  audio(frame: AudioFrame): void
  userTranscript(text: string, final: boolean): void
  assistantTranscript(text: string, final: boolean): void
  toolCallStart(name: string, args: unknown): void
  toolCallEnd(name: string, result: unknown): void
  /**
   * The assistant turn was cut by a barge-in. `info` says what the caller
   * heard when the engine can tell (the cascade engine, with a playback
   * view); absent otherwise.
   */
  interrupt(info?: InterruptInfo): void
  /** The assistant turn finished. */
  responseComplete(): void
  error(err: Error): void
}

export interface VoiceStartOptions {
  emit: VoiceEmit
  hooks: VoiceHooks
  /**
   * Receives the final usage record once, when the session closes (the same
   * content `getUsage()` returns after `close()`). A throw or a rejection is
   * swallowed: it never interrupts audio or fails the close.
   */
  onUsage?(usage: VoiceUsage): void | Promise<void>
  /**
   * Processors, in execution order (AIP-75, Processors). Validated when the
   * session starts: a `ProcessorConfigError` is thrown before any socket
   * opens. The cascade engine runs the `textOut` point; the realtime engine
   * ignores them.
   */
  processors?: VoiceProcessors
  language?: string
  voiceId?: string
  /** Opaque, product-owned, documented by the provider package. */
  provider?: Record<string, unknown>
}

export interface VoiceSessionCapabilities {
  serverVad: boolean
  interruption: boolean
  functionCalling: boolean
  say: boolean
  languages: readonly string[]
  /** What actually ran, when the provider declares duplex capabilities. */
  duplex?: RealtimeDuplexCapabilities
}

export type VoiceEngineId = "realtime" | "cascade"

export interface VoiceSession {
  readonly engine: VoiceEngineId
  readonly capabilities: VoiceSessionCapabilities
  pushAudio(frame: AudioFrame): Promise<void> | void
  /** Request a reply now; no-op when the engine detects turns itself. */
  commit(): Promise<void>
  /** Cancel the current assistant turn. */
  interrupt(): Promise<void>
  pushText?(text: string): Promise<void>
  refreshTools?(): Promise<void>
  say?(directive: string): Promise<void>
  /**
   * Add a conversation item WITHOUT requesting a reply (unlike `pushText`,
   * which is a user turn the engine answers). For a host that observes the
   * call and tells the model what just happened. `role` defaults to `"user"`.
   * Engines whose vendor has no role-tagged item map the role onto the closest
   * channel the vendor offers; the provider package documents the mapping.
   */
  injectContext?(text: string, role?: "user" | "assistant" | "system"): Promise<void>
  getUsage?(): VoiceUsage | undefined
  /** Measured time per processor (cascade engine with processors). */
  getProcessorStats?(): Record<string, ProcessorStats>
  close(): Promise<void>
}

// ── Realtime ────────────────────────────────────────────────────────

export interface RealtimeCapabilities {
  /** The `VOICE_PROVIDER` value that selects it. */
  id: string
  serverVad: boolean
  interruption: boolean
  functionCalling: boolean
  say: boolean
  refreshTools: boolean
  languages: readonly string[]
  inputSampleRates: readonly number[]
  outputSampleRate: number
  /** Duplex descriptor, when the provider declares one. Pure data. */
  duplex?: RealtimeDuplexCapabilities
}

// ── Duplex capabilities (declarative) ───────────────────────────────

/**
 * How the vendor takes turns: `full` listens while it speaks, `vadTurns`
 * detects turns server-side with barge-in cancellation, `pipeline` is an
 * orchestrated STT-LLM-TTS chain.
 */
export type DuplexMode = "full" | "vadTurns" | "pipeline"

/** One audio format the vendor accepts or produces, e.g. `audio/pcm` 24 kHz. */
export interface RealtimeDuplexAudioFormat {
  /** A mime type, such as `audio/pcm` or `audio/pcmu`. */
  encoding: string
  sampleRate: number
}

/**
 * A transport the vendor offers. The known names are listed; a provider may
 * report others (the field is open, the kit does not interpret it).
 */
export type RealtimeDuplexTransport = "websocket" | "webrtc" | "sip" | "udp" | (string & {})

/**
 * How a realtime provider behaves in duplex, declared by the provider
 * package. STRICTLY declarative: the kit runs no logic based on it. It is
 * data for hosts that need to know what to expect (a UI that shows who can
 * be barged in on, a billing layer that needs the transcript source, a
 * picker between providers) and for the duplex comparison harness.
 * `VoiceSessionCapabilities.duplex` carries what actually ran.
 */
export interface RealtimeDuplexCapabilities {
  /** The conversation model (`DuplexMode`). */
  duplexMode: DuplexMode
  /** The model hears the user while it speaks. */
  listensWhileSpeaking: boolean
  /** A user interjection counts for turn-taking (`false`: ignored, the behaviour of trained full-duplex models). */
  userInterjectionsTakeTurn: boolean
  /** The model can produce backchannels or interjections while the user speaks. */
  modelInterjections: boolean
  /** Who cuts an assistant turn: the app stops local playback / the server emits an interruption event / the model stops itself in the stream. */
  interruption: "client" | "server" | "inModel"
  /** The server cancels the in-flight reply (a `response.canceled`-style event). */
  serverCancel: boolean
  /** Turn end is a vendor event (`native`) or the kit's silence heuristic (`logical`, `createLogicalTurnEnd`). */
  turnEnd: "native" | "logical"
  /** User transcription comes from the vendor (`native`) or an external STT the host wires in. */
  transcription: "native" | "external"
  /** `injectContext` is available. */
  contextInjection: boolean
  tools: "native" | "delegated" | "none"
  /** Pure data (BCP-47); no kit logic attaches to it. */
  languages: readonly string[]
  /** Input and output audio formats; consistent with `inputSampleRates`/`outputSampleRate`. */
  audio: {
    input: readonly RealtimeDuplexAudioFormat[]
    output: readonly RealtimeDuplexAudioFormat[]
  }
  /** Transports the vendor offers. */
  transport: readonly RealtimeDuplexTransport[]
  voices: { catalog: boolean; cloning: boolean }
  /** Where speech is detected: the model itself, the server, the client, or a custom VAD the host wires in. */
  vad: "model" | "server" | "client" | "custom"
}

export interface RealtimeProvider {
  readonly slug: string
  readonly capabilities: RealtimeCapabilities
  start(opts: VoiceStartOptions): Promise<VoiceSession>
}

// ── Usage ───────────────────────────────────────────────────────────

export interface VoiceTokenBuckets {
  audioIn: number
  audioOut: number
  textIn: number
  textOut: number
  cachedAudioIn: number
  cachedTextIn: number
}

export interface VoiceUsageEntry {
  stage: "stt" | "tts" | "realtime"
  /** The provider slug. */
  provider: string
  /** The vendor model the stage ran, when known. */
  model?: string
  /** Seconds of audio the vendor processed. */
  audioSeconds?: number
  /** Characters sent to TTS. */
  characters?: number
  tokens?: VoiceTokenBuckets
  /** Only when the vendor itself reports a cost; never computed here. */
  reportedCostUsd?: number
  /**
   * Opaque tag the host attaches to say whose key paid for the stage (for
   * example the host's own key or one its customer supplied). The kit never
   * interprets it: it carries it from the host to the host's billing. Absent
   * when the host did not set one. Not normative in the spec.
   */
  credentialSource?: CredentialSource
}

/** An opaque, host-defined label. */
export type CredentialSource = string

/** Cumulative and monotonic; final after `close()`. No price, no content. */
export interface VoiceUsage {
  engine: VoiceEngineId
  wallSeconds: number
  entries: VoiceUsageEntry[]
}

// ── Provider declaration ────────────────────────────────────────────

export interface VoiceProviderEnv {
  /** MUST be `<SLUG>_API_KEY`. */
  apiKey: string
  /** Other names also accepted; the canonical name wins. */
  aliases?: readonly string[]
}

export interface VoiceValueAliases {
  stt?: readonly string[]
  tts?: readonly string[]
}

export interface VoiceProviderDefinition {
  slug: string
  name: string
  env: VoiceProviderEnv
  valueAliases?: VoiceValueAliases
  stt?: SttProvider
  tts?: TtsProvider
  realtime?: RealtimeProvider
}

export interface VoiceProvider {
  readonly slug: string
  readonly name: string
  readonly env: Required<VoiceProviderEnv>
  readonly valueAliases: { stt: readonly string[]; tts: readonly string[] }
  readonly stt?: SttProvider
  readonly tts?: TtsProvider
  readonly realtime?: RealtimeProvider
  readonly capabilities: {
    stt?: SttCapabilities
    tts?: TtsCapabilities
    realtime?: RealtimeCapabilities
  }
}

// ── Transport seam for provider packages ────────────────────────────

/**
 * The part of a WebSocket the provider packages use. A provider takes a
 * `VoiceSocketFactory` so tests can replay recorded vendor exchanges without
 * a network; the default factory of a provider wraps the `ws` package.
 */
export interface VoiceSocket {
  send(data: string | Uint8Array): void
  close(code?: number): void
  on(event: "open", cb: () => void): void
  on(event: "message", cb: (data: string) => void): void
  on(event: "error", cb: (err: Error) => void): void
  on(event: "close", cb: (code?: number) => void): void
}

export type VoiceSocketFactory = (
  url: string,
  init?: { headers?: Record<string, string> },
) => VoiceSocket
