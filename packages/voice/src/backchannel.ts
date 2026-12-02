/**
 * Listening interjections: the tiny "mm-hm", "right", "yes" a listener
 * murmurs WHILE the speaker is still talking. Not a turn: the cue is played
 * low, waits for a breath of the speaker, never reaches the model, never
 * starts a turn.
 *
 * Pure functions: no network, no provider, no clock of their own (the caller
 * passes `nowMs`, and a random generator that tests replace). Languages are
 * data (`BACKCHANNEL_DATA`). The cadence limiter is `createCueLimiter`.
 *
 * Measurement notes: a cue waits for a breath (`minPauseMs`..`maxPauseMs`) of a
 * speaker who has run long enough; a figure, a result marker or a sentence
 * still open on a link word is never talked over (`isImportantText`); the clip
 * is played at `volume` and trimmed of synthesizer silence.
 */
import { invalidInput } from "./config-error.js"
import { createCueLimiter, cueWords, type CueLimiter } from "./cue-limiter.js"

/** A listening cue is a murmur: at most this many words. */
export const MAX_BACKCHANNEL_WORDS = 3

/**
 * What a listener says, and what makes a sentence too important to talk over
 * (a figure, a result marker) or still open (it stops on a link word). Data
 * per language; every phrase is recognised by `classifyAcknowledgement` in the
 * host, but the murmur itself is drawn from `phrases`.
 */
export interface BackchannelLanguageData {
  phrases: readonly string[]
  important: readonly string[]
  link: readonly string[]
}

export const BACKCHANNEL_DATA: Readonly<Record<string, BackchannelLanguageData>> = {
  fr: {
    phrases: ["hm-hm", "mhm", "oui", "d'accord", "ouais", "je vois"],
    important: [
      "pourcent",
      "pour cent",
      "euros",
      "millions",
      "million",
      "milliers",
      "résultat",
      "chiffre",
      "le plus important",
      "surtout",
      "concrètement",
      "en revanche",
    ],
    link: [
      "et",
      "mais",
      "donc",
      "parce que",
      "car",
      "alors",
      "que",
      "qui",
      "de",
      "du",
      "des",
      "le",
      "la",
      "les",
      "un",
      "une",
      "à",
      "pour",
      "avec",
    ],
  },
  en: {
    phrases: ["mm-hm", "uh-huh", "yeah", "okay", "right", "I see"],
    important: [
      "percent",
      "per cent",
      "dollars",
      "euros",
      "million",
      "millions",
      "thousand",
      "result",
      "figure",
      "the most important",
      "above all",
      "specifically",
      "however",
    ],
    link: [
      "and",
      "but",
      "so",
      "because",
      "that",
      "which",
      "of",
      "the",
      "a",
      "an",
      "to",
      "for",
      "with",
    ],
  },
}

const langOf = (lang?: string | null): string =>
  String(lang ?? "")
    .toLowerCase()
    .split(/[-_]/)[0]!

const plain = (s: unknown): string =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()

/**
 * True when the recent words must not be talked over: a figure, a result
 * marker, or a sentence that stops on a link word (it is still open). The text
 * is whatever was heard last (any length); an empty text is not important (the
 * caller then relies on the audio gates only).
 */
export function isImportantText(text: unknown, { lang = "fr" }: { lang?: string } = {}): boolean {
  const t = plain(text)
  if (!t) return false
  const data = BACKCHANNEL_DATA[langOf(lang)] ?? BACKCHANNEL_DATA.fr!
  // the last sentence only: an old figure does not freeze the listener
  const tail =
    t
      .split(/(?<=[.!?])\s+/)
      .filter(Boolean)
      .pop() ?? t
  if (/\d/.test(tail) || data.important.some((k) => tail.includes(k))) return true
  const open = !/[.!?]\s*$/.test(tail)
  const last = tail
    .replace(/[,;:\s]+$/, "")
    .split(" ")
    .pop()
  return open && data.link.includes(last ?? "")
}

/** Effective listening-cue settings. */
export interface ListeningCueSettings {
  minPauseMs: number
  maxPauseMs: number
  minRunMs: number
  minSpeechS: number
  minSpeechSinceCueS: number
  minGapMs: number
  maxPerMinute: number
  rate: number
  maxSkips: number
  volume: number
  holdOffMs: number
  phrases: Record<string, readonly string[]>
}

const DEFAULTS = {
  minPauseMs: 300, // a breath of the speaker this long is where a listener murmurs
  maxPauseMs: 1500, // beyond it the speaker has stopped: the engine's turn-taking owns the moment
  minRunMs: 800, // the speaker spoke at least this long without a pause (a phrase, not a stutter)
  minSpeechS: 8, // the answer must have run this long before the first cue
  minSpeechSinceCueS: 6, // and this long since the last one
  minGapMs: 15000, // cadence: at most one cue per 15 s
  maxPerMinute: 4,
  rate: 0.8, // chance an eligible breath gets a cue
  maxSkips: 1, // eligible breaths declined before the next one is given a cue
  volume: 0.35, // gain applied to the clip (0 to 1): murmured, never over the voice
  holdOffMs: 2500, // another cue waits this long after a backchannel
} as const

const NUMBERS: Readonly<Record<keyof typeof DEFAULTS, readonly [number, number]>> = {
  minPauseMs: [150, 2000],
  maxPauseMs: [300, 5000],
  minRunMs: [0, 20000],
  minSpeechS: [0, 300],
  minSpeechSinceCueS: [0, 120],
  minGapMs: [15000, 300000], // the 15 s cadence is a floor, not a default
  maxPerMinute: [1, 4],
  rate: [0, 1],
  maxSkips: [0, 20],
  volume: [0.05, 1],
  holdOffMs: [0, 20000],
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * Validate a listening-cue spec and return the effective settings, or `null`
 * when they are off. `raw`: undefined / false / `{ enabled: false }` = off,
 * `true` = defaults, an object tunes them (`phrases`: `{ fr: [...], en: [...] }`,
 * each at most `MAX_BACKCHANNEL_WORDS` words). Passing `enabled: false` (a
 * host-wide switch) turns them off whatever the spec says.
 */
export function normalizeListeningCues(
  raw: unknown,
  { enabled = true }: { enabled?: boolean } = {},
  where = "listeningCues",
): ListeningCueSettings | null {
  if (raw === undefined || raw === null || raw === false) return null
  if (raw !== true && !isRecord(raw)) throw invalidInput(where, `${where} must be true, false or an object`)
  const spec = raw === true ? {} : raw
  if (spec.enabled === false) return null
  const out: ListeningCueSettings = { ...DEFAULTS, phrases: {} }
  for (const [k, [lo, hi]] of Object.entries(NUMBERS) as [keyof typeof DEFAULTS, readonly [number, number]][]) {
    const v = spec[k]
    if (v === undefined) continue
    if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi)
      throw invalidInput(`${where}.${k}`, `${where}.${k} must be a number between ${lo} and ${hi}`)
    out[k] = v
  }
  if (out.maxPauseMs <= out.minPauseMs)
    throw invalidInput(`${where}.maxPauseMs`, `${where}.maxPauseMs must be above minPauseMs`)
  for (const [l, d] of Object.entries(BACKCHANNEL_DATA)) out.phrases[l] = d.phrases
  if (spec.phrases !== undefined) {
    if (!isRecord(spec.phrases))
      throw invalidInput(`${where}.phrases`, `${where}.phrases must map a language to a list of phrases`)
    for (const [l, list] of Object.entries(spec.phrases)) {
      if (!Array.isArray(list) || !list.length)
        throw invalidInput(`${where}.phrases.${l}`, `${where}.phrases.${l} must be a non-empty list`)
      for (const p of list)
        if (typeof p !== "string" || !p.trim() || cueWords(p) > MAX_BACKCHANNEL_WORDS)
          throw invalidInput(
            `${where}.phrases.${l}`,
            `${where}.phrases.${l}: each phrase is a text of at most ${MAX_BACKCHANNEL_WORDS} words`,
          )
      out.phrases[l] = list as string[]
    }
  }
  if (!enabled) return null
  return out
}

/** The inputs `decideListeningCue` weighs. */
export interface ListeningCueInput {
  /** Silence since the speaker's last voice (a breath). */
  silenceMs: number
  /** The speaker's continuous speech before this breath. */
  runMs?: number
  /** The speaker's speech so far in this answer. */
  speechS: number
  /** Speech since the last cue (or the answer start). */
  speechSinceCueS?: number
  nowMs: number
  lang?: string
  /** What was heard last, for `isImportantText`. */
  recentText?: string
  /** Eligible breaths already declined in this answer. */
  skipped?: number
  /** "commit" from the turn-end estimator: a committing turn never gets a cue. */
  endVerdict?: "commit" | "wait"
}

export interface ListeningCueDecision {
  cue: string | null
  reason: string
}

/**
 * Should the listener murmur now? Pure and deterministic given `rng`.
 * `options` is `normalizeListeningCues` output; `limiter` is
 * `createCueLimiter()`.
 */
export function decideListeningCue(
  input: ListeningCueInput,
  options: ListeningCueSettings | null,
  limiter: CueLimiter,
  rng: () => number = Math.random,
): ListeningCueDecision {
  if (!options) return { cue: null, reason: "off" }
  const {
    silenceMs,
    runMs = Infinity,
    speechS,
    speechSinceCueS = speechS,
    nowMs,
    lang = "fr",
    recentText,
    skipped = 0,
    endVerdict,
  } = input
  if (silenceMs < options.minPauseMs) return { cue: null, reason: "speaking" }
  if (silenceMs > options.maxPauseMs) return { cue: null, reason: "pause-too-long" }
  if (endVerdict === "commit") return { cue: null, reason: "turn-end" }
  if (speechS < options.minSpeechS) return { cue: null, reason: "too-early" }
  if (speechSinceCueS < options.minSpeechSinceCueS) return { cue: null, reason: "too-soon" }
  if (runMs < options.minRunMs) return { cue: null, reason: "short-run" }
  if (isImportantText(recentText, { lang })) return { cue: null, reason: "important" }
  const blocked = limiter.check(nowMs)
  if (blocked) return { cue: null, reason: blocked }
  const list = options.phrases[langOf(lang)] ?? []
  const phrases = limiter.allowed(list)
  if (!phrases.length) return { cue: null, reason: "no-phrase" }
  if (skipped < options.maxSkips && !(rng() < options.rate))
    return { cue: null, reason: "declined" }
  const phrase = phrases[Math.min(phrases.length - 1, Math.floor(rng() * phrases.length))]!
  return { cue: phrase, reason: "breath" }
}

const readI16 = (pcm: Uint8Array, i: number): number =>
  ((pcm[i]! | (pcm[i + 1]! << 8)) << 16) >> 16

const writeI16 = (pcm: Uint8Array, i: number, v: number): void => {
  pcm[i] = v & 0xff
  pcm[i + 1] = (v >> 8) & 0xff
}

/**
 * Scale 16-bit little-endian PCM by `gain` (0 to 1): the murmur's volume.
 * Returns a new array; the clip in the cache is never modified.
 */
export function applyGain(pcm: Uint8Array, gain: number): Uint8Array {
  const out = new Uint8Array(pcm.byteLength - (pcm.byteLength % 2))
  for (let i = 0; i + 1 < pcm.byteLength; i += 2)
    writeI16(out, i, Math.max(-32768, Math.min(32767, Math.round(readI16(pcm, i) * gain))))
  return out
}

/**
 * Cut the silence a speech synthesizer leaves around a short utterance (a
 * "mhm" can come back as 1.8 s of audio for 0.3 s of sound): a murmur must
 * last as long as it sounds, or it lands on the voice that resumes. 16-bit
 * PCM at `rate`; keeps `padMs` on each side; an all-quiet clip is returned as
 * is.
 */
export function trimSilence(
  pcm: Uint8Array,
  { rate = 24000, thr = 250, padMs = 40 }: { rate?: number; thr?: number; padMs?: number } = {},
): Uint8Array {
  const win = Math.round((rate * 20) / 1000) * 2
  const loud = (i: number): boolean => {
    let q = 0
    const end = Math.min(i + win, pcm.byteLength - (pcm.byteLength % 2))
    let n = 0
    for (let k = i; k + 1 < end; k += 2) {
      q += readI16(pcm, k) ** 2
      n++
    }
    return Math.sqrt(q / Math.max(1, n)) > thr
  }
  let a = 0
  while (a < pcm.byteLength && !loud(a)) a += win
  let b = pcm.byteLength - (pcm.byteLength % win || win)
  while (b > a && !loud(b)) b -= win
  if (a >= pcm.byteLength) return pcm
  const pad = Math.round((rate * padMs) / 1000) * 2
  return pcm.subarray(Math.max(0, a - pad), Math.min(pcm.byteLength, b + win + pad))
}

export interface ListeningControllerOptions {
  options: ListeningCueSettings | null
  lang?: string
  rng?: () => number
}

export interface ListeningCueEvent {
  at: number
  cue: string | null
  reason: string
  silenceMs: number
  speechS: number
  runMs: number
  backchannel: true
  cancelled?: boolean
}

export interface ListeningController {
  /** A frame of the speaker's voice of `ms` ms arrived at `nowMs`. */
  voice(ms: number, nowMs: number): void
  /** The counterpart took a full turn: a new answer starts. */
  answerDone(): void
  /** False once the speaker has spoken again since the decision (checked just
   *  before the clip plays: a murmur never lands on the voice). */
  quiet(): boolean
  /** The decided cue was not played: give its slot back. */
  cancel(reason?: string): void
  /** Milliseconds since the last cue that was recorded (Infinity: none). */
  sinceLastCueMs(nowMs: number): number
  /** One poll. `null` when nothing was decided (no answer in progress, not yet
   *  a breath, or this breath was already decided), else the decision. */
  tick(nowMs: number, extra?: Partial<ListeningCueInput>): ListeningCueEvent | null
  readonly log: ListeningCueEvent[]
  readonly limiter: CueLimiter
  /** Every phrase this call may murmur (to synthesize ahead of time). */
  readonly phrases: readonly string[]
}

/**
 * The listener's state for one call: fed with the speaker's voice frames,
 * polled on a short timer, at most ONE decision per breath. The host plays the
 * returned cue. Time is passed in (`nowMs`), never read here.
 */
export function createListeningController({
  options,
  lang = "fr",
  rng = Math.random,
}: ListeningControllerOptions): ListeningController {
  const limiter = createCueLimiter({
    maxPerMinute: options?.maxPerMinute,
    minGapMs: options?.minGapMs,
  })
  let speechMs = 0
  let sinceCueMs = 0
  let runMs = 0
  let skipped = 0
  let lastVoiceAt = 0
  let decidedFor = -1
  let cuedFor = -1
  let lastCueAt = -Infinity
  const log: ListeningCueEvent[] = []
  return {
    voice(ms: number, nowMs: number) {
      // a gap this long was a breath: the next words start a new run
      if (lastVoiceAt && nowMs - lastVoiceAt >= (options?.minPauseMs ?? 300)) runMs = 0
      runMs += ms
      speechMs += ms
      sinceCueMs += ms
      lastVoiceAt = nowMs
    },
    answerDone() {
      speechMs = 0
      sinceCueMs = 0
      runMs = 0
      skipped = 0
    },
    quiet() {
      return cuedFor === lastVoiceAt
    },
    cancel(reason = "cancelled-resumed") {
      limiter.undo()
      lastCueAt = -Infinity
      const l = log.at(-1)
      if (l?.cue) Object.assign(l, { reason, cancelled: true })
    },
    sinceLastCueMs: (nowMs: number) => nowMs - lastCueAt,
    tick(nowMs: number, extra: Partial<ListeningCueInput> = {}) {
      if (!options || speechMs <= 0 || decidedFor === lastVoiceAt) return null
      const silenceMs = nowMs - lastVoiceAt
      if (silenceMs < options.minPauseMs) return null
      decidedFor = lastVoiceAt // one decision per breath
      const d = decideListeningCue(
        {
          silenceMs,
          runMs,
          speechS: speechMs / 1000,
          speechSinceCueS: sinceCueMs / 1000,
          nowMs,
          lang,
          skipped,
          ...extra,
        },
        options,
        limiter,
        rng,
      )
      const out: ListeningCueEvent = {
        at: Date.now(),
        cue: d.cue,
        reason: d.reason,
        silenceMs: Math.round(silenceMs),
        speechS: Math.round(speechMs / 1000),
        runMs: Math.round(runMs),
        backchannel: true,
      }
      log.push(out)
      if (!d.cue && d.reason === "declined") skipped++
      if (d.cue) {
        cuedFor = lastVoiceAt
        limiter.record(d.cue, nowMs)
        lastCueAt = nowMs
        sinceCueMs = 0
        skipped = 0
      }
      return out
    },
    log,
    limiter,
    phrases: options?.phrases[langOf(lang)] ?? [],
  }
}

export interface NativeMurmurFilterOptions {
  options: ListeningCueSettings | null
  burstGapMs?: number
  maxBurstMs?: number
  voiceWindowMs?: number
}

export interface NativeMurmurFilter {
  /** Returns the PCM to play, or `null` when the burst is a dropped murmur. */
  filter(pcm: Uint8Array, nowMs: number, voiceAgoMs: number): Uint8Array | null
  readonly stats: { bursts: number; kept: number; dropped: number; droppedMs: number }
  readonly limiter: CueLimiter
}

/**
 * For an engine that murmurs by itself (a full-duplex model that says
 * "right" / "mm-hmm" while the speaker talks, at its own volume and cadence):
 * the filter every frame of the model's audio goes through. A burst that
 * starts while the speaker's voice is on is a murmur: it is dropped when the
 * murmurs are off (`options` null) or when it breaks the cadence (gap, per
 * minute), else it is played at the murmur volume. A burst that goes on past
 * `maxBurstMs` is a real turn: let through from then on. Bursts that start in
 * silence are never touched.
 *
 * The host decides which engines to filter; this is a generic audio filter.
 */
export function createNativeMurmurFilter({
  options,
  burstGapMs = 1200,
  maxBurstMs = 2000,
  voiceWindowMs = 500,
}: NativeMurmurFilterOptions): NativeMurmurFilter {
  const limiter = createCueLimiter({
    maxPerMinute: options?.maxPerMinute,
    minGapMs: options?.minGapMs,
  })
  let lastFrameAt = -Infinity
  let burstStart = 0
  let mode: "pass" | "drop" | "soft" = "pass"
  const stats = { bursts: 0, kept: 0, dropped: 0, droppedMs: 0 }
  return {
    filter(pcm: Uint8Array, nowMs: number, voiceAgoMs: number) {
      if (nowMs - lastFrameAt > burstGapMs) {
        burstStart = nowMs
        if (voiceAgoMs < voiceWindowMs) {
          stats.bursts++
          if (!options || limiter.check(nowMs)) {
            mode = "drop"
            stats.dropped++
          } else {
            mode = "soft"
            stats.kept++
            limiter.record("native", nowMs)
          }
        } else mode = "pass"
      } else if (mode !== "pass" && nowMs - burstStart > maxBurstMs) {
        // a real turn, not a murmur
        if (mode === "drop") stats.dropped--
        else {
          stats.kept--
          limiter.undo() // it took no cadence slot
        }
        stats.bursts--
        mode = "pass"
      }
      lastFrameAt = nowMs
      if (mode === "drop") {
        stats.droppedMs += pcm.byteLength / 48
        return null
      }
      return mode === "soft" ? applyGain(pcm, options!.volume) : pcm
    },
    stats,
    limiter,
  }
}
