/**
 * The voice provider registry, mounted with `makeProviderFamily()`
 * (@agentproto/provider-kit). A slug resolves to a `VoiceProvider` either from
 * a provider registered in process (tests, a product that bundles one) or from
 * a dynamic import of `@agentproto/voice-<slug>`.
 *
 * No provider lives in this package: the catalog only names the packages.
 */
import {
  makeCredsStore,
  makeEnvCredsStore,
  makeMemorySetupLedger,
  makeProviderFamily,
  type AdapterCatalog,
  type CredsStore,
  type FamilyHandle,
  type FamilyCreds,
  type ProviderFamily,
} from "@agentproto/provider-kit"
import type {
  RealtimeProvider,
  SttProvider,
  TtsProvider,
  VoiceProvider,
} from "./types.js"
import { apiKeyName } from "./define.js"

export const VOICE_CATALOG: AdapterCatalog = [
  { slug: "elevenlabs", name: "ElevenLabs", description: "TTS, Scribe STT and a hosted speech-to-speech agent", packageName: "@agentproto/voice-elevenlabs", hint: "stt · tts · realtime" },
  { slug: "openai", name: "OpenAI", description: "File and streaming STT, TTS and the Realtime API", packageName: "@agentproto/voice-openai", hint: "stt · tts · realtime" },
  { slug: "openai-live", name: "OpenAI Live", description: "The Live API (gpt-live-1.1) speech-to-speech sessions", packageName: "@agentproto/voice-openai", hint: "realtime" },
  { slug: "assemblyai", name: "AssemblyAI", description: "Streaming and file STT, and TTS", packageName: "@agentproto/voice-assemblyai", hint: "stt · tts" },
  { slug: "groq", name: "Groq", description: "Whisper file STT", packageName: "@agentproto/voice-groq", hint: "stt" },
  { slug: "local", name: "Local", description: "On-device TTS with model cards and pluggable local engines", packageName: "@agentproto/voice-local", hint: "tts" },
  { slug: "mistral", name: "Mistral", description: "Voxtral file STT and TTS", packageName: "@agentproto/voice-mistral", hint: "stt · tts" },
  { slug: "gemini", name: "Gemini", description: "Gemini Live realtime", packageName: "@agentproto/voice-gemini", hint: "realtime" },
  { slug: "qwen", name: "Qwen", description: "Qwen Realtime speech-to-speech (qwen-audio-3.1-realtime-flash)", packageName: "@agentproto/voice-qwen", hint: "realtime" },
  { slug: "qwen-live", name: "Qwen Live", description: "Qwen Live full-duplex sessions (qwen-audio-3.1-live)", packageName: "@agentproto/voice-qwen", hint: "realtime" },
]

/** Safe descriptor of a provider. Never carries a credential value. */
export interface VoiceProviderInfo {
  slug: string
  stages: Array<"stt" | "tts" | "realtime">
  apiKeyVariable: string
  realtimeId?: string
}

interface VoiceHandle extends FamilyHandle {
  readonly provider: VoiceProvider
}

export function toVoiceHandle(provider: VoiceProvider): VoiceHandle {
  const needsKey = provider.slug !== "local"
  return {
    slug: provider.slug,
    name: provider.name,
    version: "0.0.0",
    description: provider.name,
    requiresSetup: needsKey,
    provider,
    setupFields: needsKey
      ? [{ name: provider.env.apiKey, description: `${provider.name} API key`, sensitive: true }]
      : [],
    async check() {
      return true
    },
  }
}

const isVoiceProvider = (v: unknown): v is VoiceProvider =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as VoiceProvider).slug === "string" &&
  typeof (v as VoiceProvider).capabilities === "object"

export interface VoiceRegistryOptions {
  /** Providers registered in process, keyed by slug. Tried before any import. */
  providers?: readonly VoiceProvider[]
  /** Environment to read keys from. Default: `process.env`. */
  env?: Record<string, string | undefined>
  /** Import seam, for tests. Default: native dynamic `import()`. */
  importPackage?: (packageName: string) => Promise<Record<string, unknown>>
  /**
   * Persistent creds store (the configured profile). When omitted, a
   * file-backed store under `<home>/voice-creds/` is used. Env variables are
   * always read as a transition fallback; a configured profile wins.
   */
  credsStore?: CredsStore<FamilyCreds>
  /** Home directory for the default file-backed creds store. */
  home?: string
}

function makeCompositeCredsStore(
  primary: CredsStore<FamilyCreds>,
  fallback: CredsStore<FamilyCreds>,
): CredsStore<FamilyCreds> {
  return {
    async read(slug) {
      const [a, b] = await Promise.all([primary.read(slug), fallback.read(slug)])
      if (!a && !b) return null
      // Configured profile (primary) wins over the env transition fallback.
      return { ...(b ?? {}), ...(a ?? {}) }
    },
    async write(slug, creds) {
      await primary.write(slug, creds)
    },
    async exists(slug) {
      return (await primary.exists(slug)) || (await fallback.exists(slug))
    },
  }
}

function pickProvider(mod: Record<string, unknown>, slug: string): VoiceProvider | null {
  const named = [mod.default, mod.provider, ...Object.values(mod)].find(
    c => isVoiceProvider(c) && c.slug === slug,
  )
  const candidate = named ?? mod.default ?? mod.provider ?? Object.values(mod).find(isVoiceProvider)
  return isVoiceProvider(candidate) ? candidate : null
}

function pickFactory(mod: Record<string, unknown>, slug: string): ((cfg: { apiKey: string }) => VoiceProvider) | null {
  const factories = Object.entries(mod).filter(
    ([name, v]) => typeof v === "function" && /^create[A-Za-z0-9]*Provider$/.test(name),
  )
  for (const [, fn] of factories) {
    try {
      const p = (fn as (cfg: { apiKey: string }) => VoiceProvider)({ apiKey: "__probe__" })
      if (isVoiceProvider(p) && p.slug === slug) return fn as (cfg: { apiKey: string }) => VoiceProvider
    } catch {
      // not this factory
    }
  }
  return null
}

// Catalog-only providers (not in `local`) still need their known env aliases so
// a configured profile / env fallback is resolvable before import. Keep this in
// sync with the provider declarations.
const KNOWN_ALIASES: Record<string, readonly string[]> = {
  "openai-live": ["OPENAI_API_KEY"],
  gemini: ["GOOGLE_API_KEY"],
  qwen: ["DASHSCOPE_API_KEY"],
  "qwen-live": ["QWEN_API_KEY", "DASHSCOPE_API_KEY"],
}

function keyForSlug(slug: string, local: ReadonlyMap<string, VoiceProvider>): { key: string; aliases: string[] } {
  const p = local.get(slug)
  const declared = p?.env.aliases ?? []
  const known = KNOWN_ALIASES[slug] ?? []
  // Merge declared + known aliases (deduped). An empty declared list must not
  // hide catalog-known fallbacks.
  const aliases = [...new Set([...declared, ...known])]
  return { key: p?.env.apiKey ?? apiKeyName(slug), aliases }
}

function readKey(creds: FamilyCreds | null, slug: string, local: ReadonlyMap<string, VoiceProvider>): string | undefined {
  if (!creds) return undefined
  const { key, aliases } = keyForSlug(slug, local)
  for (const name of [key, ...aliases]) {
    const v = creds[name]
    if (typeof v === "string" && v.length > 0) return v
  }
  return undefined
}

export interface VoiceRegistry {
  readonly family: ProviderFamily<VoiceHandle, VoiceProviderInfo>
  /** A provider by slug, or null. */
  provider(slug: string): Promise<VoiceProvider | null>
  /** A stage by slug or value alias; throws naming the slug and the stage. */
  stt(slugOrAlias: string): Promise<SttProvider>
  tts(slugOrAlias: string): Promise<TtsProvider>
  realtime(slugOrId: string): Promise<RealtimeProvider>
  /** Every provider that resolves. */
  all(): Promise<VoiceProvider[]>
  /** The API key of a provider, from the configured profile or `<SLUG>_API_KEY` / a declared alias. */
  apiKey(provider: VoiceProvider): Promise<string | undefined>
}

export function makeVoiceRegistry(opts: VoiceRegistryOptions = {}): VoiceRegistry {
  const env = opts.env ?? process.env
  const local = new Map((opts.providers ?? []).map(p => [p.slug, p]))
  const knownSlugs = [
    ...new Set([...VOICE_CATALOG.map(e => e.slug), ...local.keys()]),
  ]
  const vars: Record<string, Record<string, string>> = {}
  for (const slug of knownSlugs) {
    const { key, aliases } = keyForSlug(slug, local)
    const mapping: Record<string, string> = { [key]: key }
    for (const a of aliases) mapping[a] = a
    vars[slug] = mapping
  }
  const envStore = makeEnvCredsStore({ env, vars })
  // Default to the persistent file-backed store (survives restart). When a
  // caller explicitly injects an env map (tests, sandboxed hosts) and no home/
  // store is given, keep the env-only behavior to avoid touching the real home.
  const primary =
    opts.credsStore ??
    (opts.home || opts.env === undefined
      ? makeCredsStore<FamilyCreds>({ family: "voice", ...(opts.home ? { home: opts.home } : {}) })
      : null)
  const base = primary ? makeCompositeCredsStore(primary, envStore) : envStore
  // "exists" means a key is actually resolvable for this slug (not just that a
  // creds file is present). This keeps family.list() readiness and
  // voice_transcribe selection from picking a provider with an unusable profile.
  const credsStore: CredsStore<FamilyCreds> = {
    read: slug => base.read(slug),
    write: (slug, creds) => base.write(slug, creds),
    exists: async slug => readKey(await base.read(slug), slug, local) !== undefined,
  }
  const family = makeProviderFamily<VoiceHandle, VoiceProviderInfo>({
    family: "voice",
    catalog: [
      ...VOICE_CATALOG,
      ...[...local.values()]
        .filter(p => !VOICE_CATALOG.some(e => e.slug === p.slug))
        .map(p => ({
          slug: p.slug,
          name: p.name,
          description: p.name,
          packageName: `@agentproto/voice-${p.slug}`,
        })),
    ],
    credsStore,
    ledger: makeMemorySetupLedger(),
    toInfo: h => ({
      slug: h.slug,
      stages: (["stt", "tts", "realtime"] as const).filter(s => h.provider[s]),
      apiKeyVariable: h.provider.env.apiKey,
      ...(h.provider.realtime ? { realtimeId: h.provider.realtime.capabilities.id } : {}),
    }),
    load: async (slug, ctx) => {
      const inProcess = local.get(slug)
      if (inProcess) return toVoiceHandle(inProcess)
      // `ctx.entry` is optional since #2814: a slug outside the catalog reaches
      // `load` with no entry, and no package name to import — it does not resolve.
      if (!ctx.entry) return null
      const mod = await ctx.importPackage(ctx.entry.packageName)
      const apiKey = readKey(ctx.creds, slug, local)
      const provider = apiKey ? (pickFactory(mod, slug)?.({ apiKey }) ?? pickProvider(mod, slug)) : pickProvider(mod, slug)
      return provider ? toVoiceHandle(provider) : null
    },
    ...(opts.importPackage ? { importPackage: opts.importPackage } : {}),
  })

  const provider = async (slug: string) => (await family.resolve(slug))?.provider ?? null

  const all = async () => {
    const out: VoiceProvider[] = []
    for (const e of family.catalog) {
      const p = await provider(e.slug)
      if (p) out.push(p)
    }
    return out
  }

  const findByAlias = async (stage: "stt" | "tts", value: string) => {
    const hits = (await all()).filter(
      p => p[stage] && (p.slug === value || p.valueAliases[stage].includes(value)),
    )
    if (hits.length > 1) {
      throw new Error(
        `voice ${stage} value "${value}" is declared by several providers: ${hits.map(h => h.slug).join(", ")}`,
      )
    }
    return hits[0] ?? null
  }

  const stage = async <K extends "stt" | "tts">(k: K, value: string) => {
    const bySlug = await provider(value)
    const p = bySlug ?? (await findByAlias(k, value))
    if (!p) throw new Error(`voice provider "${value}" does not resolve (stage ${k})`)
    const impl = p[k]
    if (!impl) throw new Error(`voice provider "${p.slug}" has no ${k} stage`)
    return impl as NonNullable<VoiceProvider[K]>
  }

  return {
    family,
    provider,
    all,
    stt: v => stage("stt", v) as Promise<SttProvider>,
    tts: v => stage("tts", v) as Promise<TtsProvider>,
    async realtime(value) {
      const providers = await all()
      const byId = providers.find(p => p.realtime?.capabilities.id === value)
      const p = byId ?? (await provider(value))
      if (!p) throw new Error(`voice provider "${value}" does not resolve (stage realtime)`)
      if (!p.realtime) throw new Error(`voice provider "${p.slug}" has no realtime stage`)
      return p.realtime
    },
    async apiKey(p) {
      const fromStore = readKey(await base.read(p.slug), p.slug, local)
      if (fromStore) return fromStore
      for (const name of [p.env.apiKey, ...p.env.aliases]) {
        const v = env[name]
        if (v) return v
      }
      return undefined
    },
  }
}

export type { FamilyCreds }
