import { IncomingMessage } from 'http';
import { readFileSync } from 'fs';
import { resolve as resolvePath } from 'path';
import { fileURLToPath } from 'url';
import {
  ModelPack,
  resolvePack,
  buildMappingFromPack,
  listPackIds,
  DEFAULT_PACK_ID,
  parseTransparentModel,
  validateLocalPacks,
  isRecord,
} from './packs.js';
import { getConfiguredEndpoints } from './endpoints.js';
import { DEVICE_PROVIDER_RE, KNOWN_PROVIDERS } from './providers.js';

// Helper: merged pack IDs (official + local). Cached after first call — the
// list is effectively static once getLocalPacks() has populated its cache.
let _mergedPackIdsCache: string[] | null = null;
export function getMergedPackIds(): string[] {
  if (_mergedPackIdsCache !== null) return _mergedPackIdsCache;
  _mergedPackIdsCache = [...new Set([...listPackIds(), ...Object.keys(getLocalPacks())])];
  return _mergedPackIdsCache;
}

export function resolvePackMerged(packId: string | null | undefined): ModelPack {
  if (!packId) packId = DEFAULT_PACK_ID;
  const local = getLocalPacks()[packId];
  if (local) return local;
  // resolvePack throws RangeError on unknown IDs; callers validate first via getMergedPackIds().
  return resolvePack(packId);
}

let _localPacksCache: Record<string, ModelPack> | null = null;

/** Outcome of reading packs.local.json from disk: the validated local packs,
 *  any field-scoped validation errors, and which candidate file was used. */
export interface LocalPacksLoad {
  packs: Record<string, ModelPack>;
  errors: string[];
  path: string | null;
}

// Read + validate local pack overrides from gitignored JSON (ESM-safe; uses
// fileURLToPath). Searches: CWD/packs.local.json, then src/packs.local.json
// (dev), then the directory of this module file. Returns the FIRST candidate
// carrying a `{ packs: {...} }` envelope, validated against the ModelPack shape;
// `errors` names each offending pack/field. Does NOT touch the cache — callers
// decide fail-soft (load time) vs hard-fail (the reload endpoint).
export function readLocalPacksFromDisk(): LocalPacksLoad {
  const moduleDir = fileURLToPath(new URL('.', import.meta.url));
  const candidates = [
    resolvePath(process.cwd(), 'packs.local.json'),
    resolvePath(process.cwd(), 'src', 'packs.local.json'),
    resolvePath(moduleDir, 'packs.local.json'),
  ];
  for (const localPath of candidates) {
    let raw: string;
    try {
      raw = readFileSync(localPath, 'utf-8');
    } catch {
      // file doesn't exist — try next candidate
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return { packs: {}, errors: [`${localPath}: invalid JSON — ${err instanceof Error ? err.message : String(err)}`], path: localPath };
    }
    // A file without a truthy `packs` envelope isn't a local-packs source —
    // ignore it and try the next candidate (unchanged from prior behaviour).
    if (!isRecord(parsed) || !('packs' in parsed) || !parsed.packs) {
      continue;
    }
    const result = validateLocalPacks(parsed);
    if (!result.ok) {
      return { packs: {}, errors: result.errors.map((e) => `${localPath}: ${e}`), path: localPath };
    }
    // validateLocalPacks (packs.ts) only checks shape — it doesn't know the
    // set of routable providers (that's runtime config: forge/nebius/the
    // endpoints file), so cross-checking each route's provider happens here,
    // at load, instead. A local pack may target a named endpoint id as its
    // provider (e.g. "bonsai") — anything else is a clear load-time error
    // rather than a confusing 400 the first time a client hits that code.
    const providerErrors = validateLocalPackProviders(result.packs);
    if (providerErrors.length > 0) {
      return { packs: {}, errors: providerErrors.map((e) => `${localPath}: ${e}`), path: localPath };
    }
    return { packs: result.packs, errors: [], path: localPath };
  }
  return { packs: {}, errors: [], path: null };
}

/**
 * Every route's `provider` must resolve somewhere: a canonical upstream
 * (anthropic, groq, …), forge, nebius, or a named endpoint from the
 * endpoints file. Returns one `<packId>.models.<code>.provider`-scoped
 * message per unresolvable provider — see the caller in readLocalPacksFromDisk.
 */
function validateLocalPackProviders(packs: Record<string, ModelPack>): string[] {
  const errors: string[] = [];
  for (const [packId, pack] of Object.entries(packs)) {
    for (const [code, route] of Object.entries(pack.models)) {
      if (!isKnownProvider(route.provider)) {
        errors.push(
          `packs.${packId}.models.${code}.provider: unknown provider "${route.provider}" ` +
            `(known: ${[...KNOWN_PROVIDERS, ...getConfiguredEndpoints().map((e) => e.id)].join(', ')})`,
        );
      }
    }
  }
  return errors;
}

// Load (and cache) local pack overrides. Fail-soft at load time: an invalid
// packs.local.json is skipped so the proxy keeps serving the built-in registry,
// but every offending pack/field is named in the warning — the reload endpoint
// turns the same errors into a hard 400.
export function getLocalPacks(): Record<string, ModelPack> {
  if (_localPacksCache !== null) return _localPacksCache;
  const { packs, errors } = readLocalPacksFromDisk();
  for (const e of errors) {
    console.warn(`[llm-endpoint] Skipping invalid packs.local.json — ${e}`);
  }
  _localPacksCache = packs;
  return _localPacksCache;
}

/**
 * Drop the cached local packs (and the derived merged-id cache) so the next
 * getLocalPacks()/getMergedPackIds() re-reads packs.local.json from disk. The
 * clear lives here rather than in the reload handler so the handler never
 * reaches into the module cache vars directly.
 */
export function resetLocalPacksCache(): void {
  _localPacksCache = null;
  _mergedPackIdsCache = null;
}

export interface ModelRouteContext {
  activePack: ModelPack;
  queryModelCode: string | null;
  queryProvider: string | null;
  forcedAliasCode: string | null;
  /**
   * When true, the Messages path is allowed to match local-pack
   * `equivalentClaudeName` aliases. The OpenAI chat/completions and Responses
   * surfaces are always transparent and never resolve default alias packs.
   */
  allowAliases: boolean;
  /**
   * When true, the active pack has been run through {@link toAnthropicStyle}
   * for this request, so its `equivalentClaudeName` aliases are resolvable even
   * though it is an official (non-local) pack.
   */
  anthropicFormat?: boolean;
}

/** KNOWN_PROVIDERS plus every id from the endpoints file — the file's ids are
 *  runtime-configured (unlike KNOWN_TRANSPARENT_PROVIDERS' static set), so
 *  they're checked separately rather than folded into that Set at import time. */
function isKnownProvider(provider: string): boolean {
  return (
    KNOWN_PROVIDERS.has(provider) ||
    getConfiguredEndpoints().some((e) => e.id === provider) ||
    DEVICE_PROVIDER_RE.test(provider)
  );
}

function applyProviderOverride(
  target: { provider: string; model: string; equivalentClaudeName?: string },
  providerOverride: string | null
): { provider: string; model: string } {
  const route = { provider: target.provider, model: target.model };
  if (!providerOverride) return route;
  if (!isKnownProvider(providerOverride)) {
    const allowed = [...KNOWN_PROVIDERS, ...getConfiguredEndpoints().map((e) => e.id)];
    throw new Error(`Unknown provider "${providerOverride}" in ?p= (allowed: ${allowed.join(', ')})`);
  }
  return { provider: providerOverride, model: route.model };
}

/**
 * Parse a transparent `provider/model` reference against BOTH the static
 * KNOWN_TRANSPARENT_PROVIDERS set (packs.ts) and the runtime-configured
 * endpoints file — so `bonsai/bonsai-27b` routes the same way `forge/my-lora`
 * always has. packs.ts stays dependency-free (no fs); this extension lives
 * here, where the endpoints file is already read.
 */
function parseAnyTransparentModel(model: string): { provider: string; model: string } | null {
  const known = parseTransparentModel(model);
  if (known) return known;
  const slashIdx = model.indexOf('/');
  if (slashIdx <= 0 || slashIdx === model.length - 1) return null;
  const provider = model.slice(0, slashIdx);
  if (!getConfiguredEndpoints().some((e) => e.id === provider) && !DEVICE_PROVIDER_RE.test(provider)) return null;
  return { provider, model: model.slice(slashIdx + 1) };
}

/**
 * Resolves the upstream provider/model for a request.
 *
 * Messages path (`allowAliases: true`):
 *   - X-Proxy-Model-Alias header / PROXY_MODEL_ALIAS env forces a pack code.
 *   - Explicit ?m=<code> selects a pack code.
 *   - Local packs may define `equivalentClaudeName` aliases.
 *   - Public pack codes match transparent model IDs.
 *   - `provider/model` references are parsed transparently.
 *   - `?p=<provider>` with a bare model id routes to that provider.
 *
 * Chat/Responses paths (`allowAliases: false`):
 *   - Only `provider/model` references or `?p=<provider>` with a bare model id.
 *   - Pack aliases and regex fallbacks are intentionally not used.
 *
 * Throws a plain Error for unknown explicit codes/providers.
 */
export function resolveModelRoute(
  payload: { model?: unknown },
  ctx: ModelRouteContext,
  localPacks: Record<string, ModelPack> = getLocalPacks()
): { provider: string; model: string } {
  const mapping = buildMappingFromPack(ctx.activePack);
  const isLocalPack = Boolean(localPacks[ctx.activePack.id]);
  // Alias-bearing when the pack is local OR has been transformed to Anthropic
  // style for this request. Either way its equivalentClaudeName ids resolve.
  const isAliasPack = isLocalPack || Boolean(ctx.anthropicFormat);

  if (ctx.forcedAliasCode) {
    const forcedCode = ctx.forcedAliasCode.toLowerCase();
    const target = Object.entries(mapping).find(([code]) => code.toLowerCase() === forcedCode)?.[1];
    if (!target) {
      throw new Error(`Unknown model alias "${ctx.forcedAliasCode}" in active pack "${ctx.activePack.id}"`);
    }
    console.log(`[Proxy] Forced model alias "${ctx.forcedAliasCode}" -> ${target.provider}:${target.model}`);
    return applyProviderOverride(target, ctx.queryProvider);
  }

  if (ctx.queryModelCode) {
    const queryCode = ctx.queryModelCode.toLowerCase();
    const target = Object.entries(mapping).find(([code]) => code.toLowerCase() === queryCode)?.[1];
    if (!target) {
      throw new Error(`Unknown model code "${ctx.queryModelCode}" in active pack "${ctx.activePack.id}"`);
    }
    console.log(`[Proxy] Detected URL model parameter code "${ctx.queryModelCode}" -> ${target.provider}:${target.model}`);
    return applyProviderOverride(target, ctx.queryProvider);
  }

  // A non-string `model` reads as missing (one 400 message for every bad shape).
  const incomingModel = typeof payload.model === 'string' ? payload.model.trim() : '';
  if (!incomingModel) {
    throw new Error('Missing "model" field in request body');
  }
  const incomingLower = incomingModel.toLowerCase();

  if (ctx.allowAliases && isAliasPack) {
    const aliasEntry = Object.entries(mapping).find(
      ([code, target]) =>
        target.equivalentClaudeName?.toLowerCase() === incomingLower ||
        code.toLowerCase() === incomingLower
    );
    if (aliasEntry) {
      const target = aliasEntry[1];
      console.log(`[Proxy] Matched alias "${incomingModel}" -> ${target.provider}:${target.model}`);
      return applyProviderOverride(target, ctx.queryProvider);
    }
  }

  if (ctx.allowAliases) {
    const codeEntry = Object.entries(mapping).find(([code]) => code.toLowerCase() === incomingLower);
    if (codeEntry) {
      const target = codeEntry[1];
      console.log(`[Proxy] Matched pack code "${incomingModel}" -> ${target.provider}:${target.model}`);
      return applyProviderOverride(target, ctx.queryProvider);
    }
  }

  const transparent = parseAnyTransparentModel(incomingModel);
  if (transparent) {
    console.log(`[Proxy] Transparent model reference "${incomingModel}" -> ${transparent.provider}:${transparent.model}`);
    return applyProviderOverride(transparent, ctx.queryProvider);
  }

  if (ctx.queryProvider) {
    return applyProviderOverride({ provider: ctx.queryProvider, model: incomingModel }, ctx.queryProvider);
  }

  throw new Error(
    `Unable to resolve model "${incomingModel}". Use a transparent "provider/model" reference (e.g. "moonshot/kimi-k2.7-code"), select a pack, or provide ?p=<provider>.`
  );
}

export function readQueryAndToolOptions(parsedUrl: URL, req: IncomingMessage) {
  const queryProvider = parsedUrl.searchParams.get('p');
  const queryModelCode = parsedUrl.searchParams.get('m');
  const queryTools = parsedUrl.searchParams.get('tools');
  const queryNoTools = parsedUrl.searchParams.get('notools');

  const rawHeaderTools = req.headers['x-proxy-tools'];
  const headerTools: string | null = (Array.isArray(rawHeaderTools) ? rawHeaderTools[0] : rawHeaderTools) || null;
  const rawHeaderNoTools = req.headers['x-proxy-no-tools'];
  const headerNoTools: string | null = (Array.isArray(rawHeaderNoTools) ? rawHeaderNoTools[0] : rawHeaderNoTools) || null;
  const rawHeaderExcludeTools = req.headers['x-proxy-exclude-tools'];
  const headerExcludeTools: string | null = (Array.isArray(rawHeaderExcludeTools) ? rawHeaderExcludeTools[0] : rawHeaderExcludeTools) || null;

  const rawHeaderAlias = req.headers['x-proxy-model-alias'];
  const headerAlias = (Array.isArray(rawHeaderAlias) ? rawHeaderAlias[0] : rawHeaderAlias)?.toLowerCase().trim();
  const envAlias = process.env.PROXY_MODEL_ALIAS?.toLowerCase().trim();
  const forcedAliasCode = headerAlias || envAlias || null;

  // Anthropic-style format toggle — relabels the active pack's routes with
  // opaque `claude-<family>-<sha>` ids (see toAnthropicStyle). Header
  // `X-Proxy-Format: anthropic` or `?format=anthropic`.
  const rawHeaderFormat = req.headers['x-proxy-format'];
  const headerFormat = (Array.isArray(rawHeaderFormat) ? rawHeaderFormat[0] : rawHeaderFormat)?.toLowerCase().trim();
  const queryFormat = parsedUrl.searchParams.get('format')?.toLowerCase().trim();
  const anthropicFormat = headerFormat === 'anthropic' || queryFormat === 'anthropic';

  return {
    queryProvider,
    queryModelCode,
    queryTools,
    queryNoTools,
    headerTools,
    headerNoTools,
    headerExcludeTools,
    forcedAliasCode,
    anthropicFormat,
  };
}

