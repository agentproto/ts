import { createServer } from 'http';
import { RequestOptions } from 'https';
import {
  ModelPack,
  PACK_REGISTRY,
  buildMappingFromPack,
  DEFAULT_PACK_ID,
  toAnthropicStyle,
  isRecord,
} from './packs.js';
import { handleBatchesRequest, isInternalLoopbackRequest, resumeIncompleteLocalQueueBatches } from './batches.js';
import {
  getConfiguredEndpoints,
  type ConfigurableUpstream,
  type EndpointConfig,
  type EndpointDefaultRequestFields,
} from './endpoints.js';
import {
  applyDefaultRequestFields,
  getConfigurableProviderSpec,
  isUpstreamKeyOptional,
  parseDeviceProvider,
  sendUpstreamRequest,
} from './providers.js';
import { fetchForgeModelIds, probeFileEndpointModels } from './model-probe.js';
import {
  getLocalPacks,
  getMergedPackIds,
  readLocalPacksFromDisk,
  readQueryAndToolOptions,
  resetLocalPacksCache,
  resolveModelRoute,
  resolvePackMerged,
} from './routing.js';
import { trimTools } from './tools.js';
import { type UpstreamCredential, buildUpstreamAuthHeaders, resolveUpstreamCredential } from './credentials.js';
import { handleEndpointsStatus, handleUpstreamTest, handleUpstreamsStatus } from './upstream-status.js';
import { handleChatCompletionsRequest, handleResponsesRequest } from './openai-surfaces.js';
import {
  AnthropicThinkingStripper,
  OpenAIToAnthropicStreamConverter,
  adaptAnthropicToOpenAI,
  isEmptyAnthropicTurn,
  openaiJsonToAnthropic,
  resolveEmptyTurnRetries,
  stripThinkingFromAnthropicJson,
} from './anthropic-translate.js';
import {
  accessTokens,
  edgeTokens,
  isAuthorized,
  isEdgeAuthorized,
  isPublicModelListPath,
  normalizeProxyPath,
  publicModels,
} from './access.js';

/** Re-exported for back-compat, see {@link ConfigurableUpstream} in endpoints.ts. */
export type { ConfigurableUpstream };
export { type ForgeUpstream, resolveForgeBaseUrl, resolveNebiusBaseUrl } from './providers.js';
export { type ModelRouteContext, resolveModelRoute } from './routing.js';
export { type ToolTrimOptions, trimTools } from './tools.js';
export { type UpstreamCredential, resolveUpstreamCredential, buildUpstreamAuthHeaders, isCredentialAllowedOnOpenAiSurface } from './credentials.js';
export { CANONICAL_UPSTREAMS, isCanonicalUpstream, type UpstreamSource, type UpstreamStatus, describeUpstreamStatus, collectUpstreamStatuses, type UpstreamTestResult, testUpstream } from './upstream-status.js';
export { stripThinkingFromAnthropicJson } from './anthropic-translate.js';
export { parseAccessTokens, extractInboundToken, isAuthorized, extractEdgeToken, isEdgeAuthorized, buildWafRuleExpression, normalizeProxyPath, isPublicModelListPath } from './access.js';

export const SPEC_NAME = "inference-endpoint/v1" as const;

// Port local du proxy — surchargeable via env (LLM_ENDPOINT_PORT | PORT).
// NOTE: evaluated once at module-load time. Set the env variable *before*
// importing this module if you need a non-default port without passing it
// explicitly to start(port).
const PORT = Number(process.env.LLM_ENDPOINT_PORT ?? process.env.PORT ?? 18090);

const server = createServer((req, res) => {
  // CORS & Options
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key, Authorization, anthropic-version, X-Proxy-Access, X-Proxy-Pack, X-Proxy-Format, X-Edge-Auth');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const rawUrl = req.url || '';
  const parsedUrl = new URL(rawUrl, `http://localhost:${PORT}`);
  // Le binary `claude` ajoute lui-même `/v1/messages` à ANTHROPIC_BASE_URL —
  // si celle-ci se termine déjà par `/v1` (config normale du proxy), la requête
  // arrive en `/v1/v1/messages`. `endsWith('/messages')` la route déjà
  // correctement plus bas, mais laisser le chemin brut dans les logs noie le
  // vrai souci (config base_url mal formée). Normalisé ici une fois pour
  // toutes — un `/v1/v1/...` redevient `/v1/...` pour le matching ET les logs.
  const urlPath = normalizeProxyPath(parsedUrl.pathname);

  // Discovery exemption — the DEFAULT model-list path may be read without a
  // token when LLM_ENDPOINT_PUBLIC_MODELS is set, so OpenAI-compatible clients
  // (e.g. Claude Desktop's launch-time model discovery) can populate their
  // selector. Only `/v1/models` (`/models`) — pack lists stay gated.
  const gateExempt = publicModels() && isPublicModelListPath(urlPath);

  // Loopback bypass — the local-queue batch emulation calls this proxy's own
  // /v1/messages over loopback and authenticates with a process-local token
  // instead of a normal access/edge token (see batches.ts).
  const internalLoopback = isInternalLoopbackRequest(req.headers);

  // Inbound access gate — 401 any non-preflight request without a valid token
  // when LLM_ENDPOINT_ACCESS_TOKENS is set. Gates discovery too (unless exempt
  // above), so pack config isn't readable unauthenticated.
  if (!gateExempt && !internalLoopback && !isAuthorized(req.headers, accessTokens())) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'Missing or invalid proxy access token.' } }));
    return;
  }

  // Edge/WAF token gate — independent of the inbound access gate above. Off
  // by default (unset LLM_ENDPOINT_EDGE_TOKENS); see buildWafRuleExpression
  // for enforcing the same policy at the edge instead of in-process.
  if (!gateExempt && !internalLoopback && !isEdgeAuthorized(req.headers, edgeTokens())) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'Missing or invalid edge token.' } }));
    return;
  }

  // ── Pack resolution ──────────────────────────────────────────────────────
  // Priority: header X-Proxy-Pack > URL path /v1/{pack}/messages > query param ?pack= > default
  let packId: string | null = null;

  // 1. Header personnalisé (Claude Desktop "Custom inference headers")
  const proxyPackHeader = req.headers['x-proxy-pack'];
  const proxyPackValue: string | null = (Array.isArray(proxyPackHeader) ? proxyPackHeader[0] : proxyPackHeader) || null;
  if (proxyPackValue) {
    if (getMergedPackIds().includes(proxyPackValue)) {
      packId = proxyPackValue;
    } else {
      console.warn(`[Proxy] Unknown pack "${proxyPackValue}" via X-Proxy-Pack header — returning 400.`);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: `Unknown pack "${proxyPackValue}" via X-Proxy-Pack. Available: ${getMergedPackIds().join(', ')}` } }));
      return;
    }
  }

  // 2. URL path /v1/{pack}/...
  if (!packId) {
    const packPathMatch = urlPath.match(/^\/v1\/([^\/]+)(?:\/messages(?:\/batches(?:\/[^/]+)?(?:\/(?:results|cancel))?)?|\/models|\/chat\/completions|\/responses)?$/);
    if (packPathMatch) {
      const potentialPack = packPathMatch[1];
      const RESERVED_SEGMENTS = new Set(['v1', 'messages', 'models', 'packs', 'chat', 'responses', 'upstreams', 'endpoints']);
      if (potentialPack && !RESERVED_SEGMENTS.has(potentialPack)) {
        if (getMergedPackIds().includes(potentialPack)) {
          packId = potentialPack;
        } else {
          console.warn(`[Proxy] Unknown pack "${potentialPack}" via URL path — returning 400.`);
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: `Unknown pack "${potentialPack}" in URL path. Available: ${getMergedPackIds().join(', ')}` } }));
          return;
        }
      }
    }
  }

  // 3. Query param ?pack=
  if (!packId) {
    const queryPack = parsedUrl.searchParams.get('pack');
    if (queryPack) {
      if (getMergedPackIds().includes(queryPack)) {
        packId = queryPack;
      } else {
        console.warn(`[Proxy] Unknown pack "${queryPack}" — returning 400.`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: `Unknown pack "${queryPack}". Available: ${getMergedPackIds().join(', ')}` } }));
        return;
      }
    }
  }

  const { queryProvider, queryModelCode, queryTools, queryNoTools, headerTools, headerNoTools, headerExcludeTools, forcedAliasCode, anthropicFormat } =
    readQueryAndToolOptions(parsedUrl, req);

  // Anthropic-style format: relabel the resolved pack's routes with opaque
  // `claude-<family>-<sha>` ids for THIS request only. Every downstream
  // consumer (model listing + message routing) then sees the transformed pack.
  const resolvedPack = resolvePackMerged(packId);
  const activePack = anthropicFormat ? toAnthropicStyle(resolvedPack) : resolvedPack;

  console.log(
    `[Proxy] Incoming request: ${req.method} ${rawUrl}` +
      (urlPath !== parsedUrl.pathname.replace(/\/+$/, '') ? ` (normalized: ${urlPath})` : '') +
      ` [pack: ${activePack.id}]`
  );

  // 0b. OpenAI Responses API facade for Codex custom providers
  if (req.method === 'POST' && urlPath.endsWith('/responses')) {
    handleResponsesRequest(req, res, {
      activePack,
      queryModelCode,
      queryProvider,
      queryTools,
      queryNoTools,
      headerTools,
      headerNoTools,
      headerExcludeTools,
      forcedAliasCode,
    });
    return;
  }

  // 0c. OpenAI chat/completions surface
  if (req.method === 'POST' && urlPath.endsWith('/chat/completions')) {
    handleChatCompletionsRequest(req, res, {
      activePack,
      queryProvider,
      queryTools,
      queryNoTools,
      headerTools,
      headerNoTools,
      headerExcludeTools,
    });
    return;
  }

  // 0. Endpoint /v1/packs pour la découverte des packs disponibles
  if (req.method === 'GET' && (urlPath === '/v1/packs' || urlPath === '/packs')) {
    const mergedRegistry = { ...PACK_REGISTRY, ...getLocalPacks() };
    const packsResponse = {
      object: 'list',
      data: Object.values(mergedRegistry).map((pack: ModelPack) => ({
        id: pack.id,
        label: pack.label,
        description: pack.description,
        model_count: Object.keys(pack.models).length,
        models: Object.entries(pack.models).map(([code, target]) => ({
          code,
          provider: target.provider,
          model: target.model,
          equivalent_claude_name: target.equivalentClaudeName,
        })),
      })),
    };
    console.log(`[Proxy] Returning pack list (${packsResponse.data.length} packs).`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(packsResponse));
    return;
  }

  // 0a. Hot-reload local packs from packs.local.json (POST). Gated by the same
  // access token as every other route (checked above). Re-reads + validates the
  // local envelope; unlike the fail-soft load path, an EXPLICIT reload gets a
  // hard 400 with the field-scoped errors so a bad edit is legible instead of
  // silently ignored. On success the cache is dropped and repopulated, and the
  // reloaded pack ids + count are returned.
  if (req.method === 'POST' && (urlPath === '/v1/packs/reload' || urlPath === '/packs/reload')) {
    const load = readLocalPacksFromDisk();
    if (load.errors.length > 0) {
      // Leave the previously-cached packs in place — a rejected reload must not
      // wipe a working config.
      console.warn(`[Proxy] Pack reload rejected — ${load.errors.length} validation error(s).`);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Invalid packs.local.json', errors: load.errors } }));
      return;
    }
    resetLocalPacksCache();
    const localPacks = getLocalPacks(); // repopulate the cache from the now-validated file
    const packIds = getMergedPackIds();
    console.log(`[Proxy] Reloaded packs from ${load.path ?? '(no local file)'} — ${packIds.length} packs (${Object.keys(localPacks).length} local).`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      object: 'packs.reload',
      reloaded: true,
      source: load.path,
      local_pack_ids: Object.keys(localPacks),
      pack_ids: packIds,
      count: packIds.length,
    }));
    return;
  }

  // 0d. Per-upstream credential status (GET /v1/upstreams). Reports, for each
  // canonical upstream, how a credential WOULD resolve (linked profile / env /
  // none + method) WITHOUT returning a secret. `?probe=1` adds the profile-
  // source `present` boolean at the cost of a keychain read; the default view
  // stays mapping-only. Gated by the same access token as every route (checked
  // above) — NOT covered by the /v1/models public exemption.
  if (req.method === 'GET' && (urlPath === '/v1/upstreams' || urlPath === '/upstreams')) {
    const probe = parsedUrl.searchParams.get('probe') === '1';
    void handleUpstreamsStatus(res, { probe });
    return;
  }

  // 0e. Optional per-upstream live test (POST /v1/upstreams/:provider/test).
  // The cheapest authenticated call to the upstream; {ok, status, detail} or
  // {ok:null, reason:"no-probe"}. Gated like every other route.
  const upstreamTestMatch = urlPath.match(/^\/(?:v1\/)?upstreams\/([^/]+)\/test$/);
  if (req.method === 'POST' && upstreamTestMatch) {
    void handleUpstreamTest(res, upstreamTestMatch[1]!);
    return;
  }

  // 0f. Named-endpoint health (GET /v1/endpoints, /endpoints). Per endpoint:
  // {id, baseUrl (no credential), reachable, models, latencyMs} — forge (if
  // FORGE_BASE_URL is set) plus every valid entry from the endpoints file.
  // nebius is deliberately excluded (a hosted provider with a well-known
  // static catalog, not a local/LAN model server). A live check every call —
  // no cache — since a health endpoint reporting a 30s-stale "reachable" would
  // defeat its own purpose. Gated by the same access token as /v1/upstreams
  // (NOT covered by the /v1/models public exemption).
  if (req.method === 'GET' && (urlPath === '/v1/endpoints' || urlPath === '/endpoints')) {
    void handleEndpointsStatus(res);
    return;
  }

  // 1. Endpoint /v1/models pour la découverte des modèles
  // Supporte aussi /v1/{pack}/models pour la sélection de pack via URL path
  if (req.method === 'GET' && (urlPath === '/v1/models' || urlPath === '/models' || urlPath.endsWith('/models'))) {
    void (async () => {
    const isAnthropicStyle = req.headers['anthropic-version'] !== undefined || req.headers['x-api-key'] !== undefined;
    const mapping = buildMappingFromPack(activePack);
    const isLocalPack = Boolean(getLocalPacks()[activePack.id]);
    // Alias-bearing: a local pack, or an official pack transformed to Anthropic
    // style for this request — either exposes equivalentClaudeName as the id.
    const isAliasPack = isLocalPack || anthropicFormat;

    // forge's LoRA adapters (and every file-configured named endpoint's
    // models) live on the upstream server itself, not in any committed pack —
    // merge them live into the default pack's listing only, so a curated pack
    // (xai, coding, ...) still returns exactly its own models. No-op (empty
    // list) when FORGE_BASE_URL is unset / no endpoints are configured. An
    // unreachable endpoint is skipped with a warning already logged by its
    // probe — never a 500 for the whole listing.
    if (activePack.id === DEFAULT_PACK_ID) {
      const forgeIds = await fetchForgeModelIds();
      for (const id of forgeIds) {
        mapping[`forge/${id}`] = { provider: 'forge', model: id };
      }
      for (const endpoint of getConfiguredEndpoints()) {
        const { ids } = await probeFileEndpointModels(endpoint);
        for (const id of ids) {
          mapping[`${endpoint.id}/${id}`] = { provider: endpoint.id, model: id };
        }
      }
    }

    if (isAnthropicStyle) {
      // Format 100% Natif d'Anthropic Claude
      const anthropicModelsResponse = {
        data: Object.entries(mapping).map(([code, target]) => {
          const id = (isAliasPack && target.equivalentClaudeName) ? target.equivalentClaudeName : code;
          return {
            id,
            display_name: code,
            created_at: '2026-02-04T00:00:00Z',
            type: 'model',
            capabilities: {},
            // Champs officiels du schéma Anthropic ModelInfo (docs
            // /en/api/models-list) : max_input_tokens = fenêtre de contexte,
            // max_tokens = budget de sortie max. Absents si non vérifiés.
            ...(target.contextWindow !== undefined ? { max_input_tokens: target.contextWindow } : {}),
            ...(target.maxOutputTokens !== undefined ? { max_tokens: target.maxOutputTokens } : {}),
          };
        }),
        has_more: false,
        first_id: null,
        last_id: null
      };
      console.log(`[Proxy] Returning native Anthropic-formatted model list.`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(anthropicModelsResponse));
      return;
    } else {
      // Format OpenAI standardisé
      const openaiModelsResponse = {
        object: 'list',
        data: Object.entries(mapping).map(([code, target]) => ({
          id: code,
          object: 'model',
          created: 1718841600,
          owned_by: target.provider,
          // Verified per-route limits only — fields are absent when unknown.
          ...(target.contextWindow !== undefined ? { context_length: target.contextWindow } : {}),
          ...(target.maxOutputTokens !== undefined ? { max_completion_tokens: target.maxOutputTokens } : {}),
        }))
      };
      console.log(`[Proxy] Returning standard OpenAI-formatted model list.`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(openaiModelsResponse));
      return;
    }
    })();
    return;
  }

  // 1b. /v1/messages/batches* — matched before the generic '/messages' check
  // below, since a batches path never ends in exactly '/messages'.
  if (
    handleBatchesRequest(
      req,
      res,
      {
        activePack,
        parsedUrl,
        queryModelCode,
        queryProvider,
        forcedAliasCode,
        anthropicFormat,
        queryTools,
        queryNoTools,
        headerTools,
        headerNoTools,
        headerExcludeTools,
      },
      urlPath,
    )
  ) {
    return;
  }

  // 2. Traitement des messages
  if (req.method !== 'POST' || !urlPath.endsWith('/messages')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'not_found', message: `Route not found` } }));
    return;
  }

  let body = '';
  req.on('data', chunk => {
    body += chunk;
  });

  req.on('end', async () => {
    try {
      const payload = JSON.parse(body);

      // Trouver la destination (Provider & Model)
      let resolvedTarget: { provider: string; model: string };
      try {
        resolvedTarget = resolveModelRoute(payload, {
          activePack,
          queryModelCode,
          queryProvider,
          forcedAliasCode,
          allowAliases: true,
          anthropicFormat,
        });
      } catch (e: any) {
        console.warn(`[Proxy] ${e.message}`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: e.message } }));
        return;
      }

      // Détail de la requête : modèle résolu + budget de sortie demandé. Rend
      // visibles les tours "warm-up" (max_tokens:1) et les appels coûteux dans
      // les logs sans capture de corps.
      //
      // Short-circuit warm-up (LLM_ENDPOINT_SHORTCIRCUIT_WARMUP=1) : les clients
      // type Claude Desktop sondent chaque modèle du pack avec des pings
      // max_tokens<=1 non-streaming avant/autour du vrai message — chaque ping
      // paie un aller-retour upstream complet (1-6 s mesurés). Quand le flag est
      // actif, le proxy répond localement sans upstream : disponibilité du
      // modèle toujours "OK", rafale quasi gratuite.
      if (
        process.env.LLM_ENDPOINT_SHORTCIRCUIT_WARMUP === '1' &&
        payload.stream !== true &&
        typeof payload.max_tokens === 'number' && payload.max_tokens <= 1 &&
        Array.isArray(payload.messages) && payload.messages.length <= 2
      ) {
        console.log(`[Proxy] warm-up short-circuit: model=${resolvedTarget.provider}:${resolvedTarget.model} max_tokens=${payload.max_tokens} (no upstream call)`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: `msg_warmup_${Date.now().toString(36)}`,
          type: 'message',
          role: 'assistant',
          model: payload.model,
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }));
        return;
      }
      {
        const mt = payload.max_tokens;
        const mtNote = (typeof mt === 'number' && mt <= 4) ? '  <== warm-up/1-token' : '';
        console.log(
          `[Proxy] req: model=${resolvedTarget.provider}:${resolvedTarget.model}` +
            ` max_tokens=${typeof mt === 'number' ? mt : 'unset'}` +
            ` stream=${payload.stream === true ? 'true' : 'false'}` +
            ` msgs=${Array.isArray(payload.messages) ? payload.messages.length : '?'}` +
            ` tools=${Array.isArray(payload.tools) ? payload.tools.length : 0}` +
            mtNote
        );
      }

      // Configuration de la requête sortante selon le provider résolu
      let hostname = '';
      let path = '';
      let port = 443;
      let protocol: 'http' | 'https' = 'https';
      let targetApiKey = '';
      let cred: UpstreamCredential | undefined;
      let headers: Record<string, string> = { 'Content-Type': 'application/json' };

      payload.model = resolvedTarget.model;
      // `<endpointId>@<device>` (DEVICES-PLAN item 2): the OTHER daemon's own
      // gateway resolves models against ITS endpoint id, with no `@device`
      // suffix — rewrite before it ever reaches `applyProviderOverride`'s
      // caller-visible model, same as the OpenAI chat/completions handler
      // below.
      const deviceRoute = parseDeviceProvider(resolvedTarget.provider);
      if (deviceRoute) payload.model = `${deviceRoute.endpointId}/${resolvedTarget.model}`;

      // Trimme les outils AVANT la transformation de forme propre à chaque provider
      // (ZAI/Groq mappent input_schema → function.parameters ; le trim doit voir la forme Anthropic).
      trimTools(payload, {
        provider: resolvedTarget.provider,
        queryTools,
        queryNoTools,
        headerTools,
        headerNoTools,
        headerExcludeTools,
        packToolsExclude: activePack.toolsExclude,
        packToolsAllow: activePack.toolsAllow,
      });

      // Configurable providers (forge, nebius, and every named endpoint from
      // the JSON file) share ONE dispatch branch instead of a switch case per
      // id — adding a named endpoint never needs a code change here. Handled
      // BEFORE the switch so an unmatched provider still falls through to the
      // switch's `default: moonshot` fallback exactly as before.
      const messagesConfigurableSpec = getConfigurableProviderSpec(resolvedTarget.provider);
      if (messagesConfigurableSpec) {
        const upstream = messagesConfigurableSpec.resolveUpstream();
        if (!upstream) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: messagesConfigurableSpec.unavailableMessage() } }));
          return;
        }
        hostname = upstream.hostname;
        port = upstream.port;
        protocol = upstream.protocol;
        path = `${upstream.pathPrefix}/chat/completions`;
        cred = await resolveUpstreamCredential(resolvedTarget.provider);
        targetApiKey = cred?.value ?? '';
        // A keyless-capable provider (forge, every file endpoint) must never
        // send a bare "Bearer " header; a required-key one (nebius) 401s below
        // before this matters if the value is empty.
        if (cred && cred.value) Object.assign(headers, buildUpstreamAuthHeaders(resolvedTarget.provider, cred));
        // The daemon's `/devices/:id/exec-stream` ALWAYS takes an outer POST
        // regardless of the real forwarded method — see that route's doc
        // comment in http-server.ts. This surface only ever reaches it via
        // chat/completions, so the real method is always POST too, but the
        // header is still required (the route 400s without it).
        if (deviceRoute) headers['x-agentproto-forward-method'] = 'POST';
        // adaptAnthropicToOpenAI drops `thinking` outright (OpenAI has no such
        // field) — capture it first so an explicit client `thinking:
        // {type:"enabled"}` can withhold a default `reasoning_effort` (e.g.
        // LM Studio's "none", which would otherwise cut reasoning to 0 tokens
        // even when the client asked for it).
        const clientThinkingEnabled = isRecord(payload.thinking) && payload.thinking.type === 'enabled';
        adaptAnthropicToOpenAI(payload);
        applyDefaultRequestFields(
          payload,
          messagesConfigurableSpec.defaultRequestFields,
          clientThinkingEnabled ? new Set(['reasoning_effort']) : undefined,
        );

        // Transformation des tools Anthropic (format OpenAI function) — même forme pour
        // tout upstream OpenAI-compatible configurable (forge/vLLM, nebius, endpoints file).
        if (payload.tools && Array.isArray(payload.tools)) {
          payload.tools = payload.tools.map((t: any) => {
            if (t.input_schema) {
              return {
                type: 'function',
                function: {
                  name: t.name,
                  description: t.description,
                  parameters: t.input_schema
                }
              };
            }
            return t;
          });
        }
      } else {
      switch (resolvedTarget.provider) {
        case 'anthropic':
          // Anthropic natif — pas de transformation de forme requise.
          hostname = 'api.anthropic.com';
          path = '/v1/messages';
          cred = await resolveUpstreamCredential('anthropic');
          targetApiKey = cred?.value ?? '';
          if (cred) Object.assign(headers, buildUpstreamAuthHeaders('anthropic', cred));
          break;

        case 'openrouter':
          // OpenRouter expose un endpoint Anthropic NATIF (/api/v1/messages) qui renvoie le
          // format Anthropic (content/stop_reason) tel quel — indispensable pour le CLI `claude`
          // qui ne parse PAS le format OpenAI (sinon : "malformed response HTTP 200").
          // Aucune adaptation request/response : tools (input_schema), system, thinking,
          // tool_choice, stop_sequences passent en natif Anthropic côté OpenRouter.
          hostname = 'openrouter.ai';
          path = '/api/v1/messages';
          cred = await resolveUpstreamCredential('openrouter');
          targetApiKey = cred?.value ?? '';
          if (cred) Object.assign(headers, buildUpstreamAuthHeaders('openrouter', cred));
          headers['anthropic-version'] = '2023-06-01';
          break;

        case 'requesty':
          // Requesty expose aussi un endpoint Anthropic NATIF — servi à
          // /v1/messages (et NON /anthropic/v1/messages comme l'annonce leur
          // doc, qui 404). Même traitement qu'OpenRouter : aucune adaptation
          // request/response, tools/system/thinking passent en natif.
          hostname = 'router.requesty.ai';
          path = '/v1/messages';
          cred = await resolveUpstreamCredential('requesty');
          targetApiKey = cred?.value ?? '';
          if (cred) Object.assign(headers, buildUpstreamAuthHeaders('requesty', cred));
          headers['anthropic-version'] = '2023-06-01';
          break;

        case 'zai':
          hostname = 'open.bigmodel.cn';
          path = '/api/paas/v4/chat/completions'; // Zhipu AI standard path
          cred = await resolveUpstreamCredential('zai');
          targetApiKey = cred?.value ?? '';
          if (cred) Object.assign(headers, buildUpstreamAuthHeaders('zai', cred));
          adaptAnthropicToOpenAI(payload);

          // Transformation des tools Anthropic pour ZAI
          if (payload.tools && Array.isArray(payload.tools)) {
            payload.tools = payload.tools.map((t: any) => {
              if (t.input_schema) {
                return {
                  type: 'function',
                  function: {
                    name: t.name,
                    description: t.description,
                    parameters: t.input_schema
                  }
                };
              }
              return t;
            });
          }
          break;

        case 'groq':
          hostname = 'api.groq.com';
          path = '/openai/v1/chat/completions'; // Groq utilise l'API OpenAI standard
          cred = await resolveUpstreamCredential('groq');
          targetApiKey = cred?.value ?? '';
          if (cred) Object.assign(headers, buildUpstreamAuthHeaders('groq', cred));
          adaptAnthropicToOpenAI(payload);
          // Raisonnement modèle-aware — Groq a 3 familles aux APIs incompatibles :
          //  - qwen/qwen3.6-27b : reasoning_effort:"none" coupe le raisonnement à la source
          //    (sinon leak <think> + finish:length). Ne supporte PAS reasoning_format.
          //  - gpt-oss-* : reasoning inclus par défaut (leak <think>). Pas de reasoning_format ;
          //    include_reasoning:false supprime le raisonnement du output.
          //  - llama-3.3-70b et modèles non-reasoning : AUCUN param reasoning (sinon 400).
          delete payload.reasoning_format;
          delete payload.reasoning_effort;
          delete payload.include_reasoning;
          if (resolvedTarget.model === 'qwen/qwen3.6-27b') {
            payload.reasoning_effort = 'none';
          } else if (resolvedTarget.model.startsWith('openai/gpt-oss')) {
            payload.include_reasoning = false;
          }

          // Transformation des tools Anthropic pour Groq
          if (payload.tools && Array.isArray(payload.tools)) {
            payload.tools = payload.tools.map((t: any) => {
              if (t.input_schema) {
                return {
                  type: 'function',
                  function: {
                    name: t.name,
                    description: t.description,
                    parameters: t.input_schema
                  }
                };
              }
              return t;
            });
          }
          break;

        case 'xai':
          hostname = 'api.x.ai';
          path = '/v1/chat/completions'; // xAI uses OpenAI-compatible API
          cred = await resolveUpstreamCredential('xai');
          targetApiKey = cred?.value ?? '';
          if (cred) Object.assign(headers, buildUpstreamAuthHeaders('xai', cred));
          adaptAnthropicToOpenAI(payload);

          // Transformation des tools Anthropic pour xAI (format OpenAI)
          if (payload.tools && Array.isArray(payload.tools)) {
            payload.tools = payload.tools.map((t: any) => {
              if (t.input_schema) {
                return {
                  type: 'function',
                  function: {
                    name: t.name,
                    description: t.description,
                    parameters: t.input_schema
                  }
                };
              }
              return t;
            });
          }
          break;

        case 'openai':
          hostname = 'api.openai.com';
          path = '/v1/chat/completions';
          cred = await resolveUpstreamCredential('openai');
          targetApiKey = cred?.value ?? '';
          if (cred) Object.assign(headers, buildUpstreamAuthHeaders('openai', cred));
          adaptAnthropicToOpenAI(payload);

          // Transformation des tools Anthropic pour OpenAI (format function)
          if (payload.tools && Array.isArray(payload.tools)) {
            payload.tools = payload.tools.map((t: any) => {
              if (t.input_schema) {
                return {
                  type: 'function',
                  function: {
                    name: t.name,
                    description: t.description,
                    parameters: t.input_schema
                  }
                };
              }
              return t;
            });
          }
          break;

        case 'moonshot':
        default:
          hostname = 'api.moonshot.ai';
          path = '/anthropic/v1/messages'; // Mode d'émulation Anthropic natif (Pas besoin de changer les tools)
          cred = await resolveUpstreamCredential('moonshot');
          targetApiKey = cred?.value ?? '';
          if (cred) Object.assign(headers, buildUpstreamAuthHeaders('moonshot', cred));
          headers['Accept'] = 'text/event-stream';

          if (!payload.max_tokens) {
            payload.max_tokens = 4096;
          }
          if (resolvedTarget.model === 'kimi-k2.7-code' && !payload.thinking) {
            payload.thinking = { type: 'enabled', budget_tokens: 4000 };
          }
          break;
      }
      }

      // Fail closed: buildUpstreamAuthHeaders returns null when a non-api-key
      // credential (e.g. a Claude subscription OAT) is resolved for a
      // non-anthropic upstream. The per-provider Object.assign above already
      // refused to emit it — but we must NOT fall through to an unauthenticated
      // https.request either. 401 before any request is sent.
      if (cred && buildUpstreamAuthHeaders(resolvedTarget.provider, cred) === null) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'authentication_error', message: `The resolved credential for provider "${resolvedTarget.provider}" cannot be used on this upstream (subscription/oauth credentials are only valid for the anthropic upstream).` } }));
        return;
      }

      // A configurable provider may declare its key optional (forge — a
      // private/self-hosted server); every other provider (including nebius)
      // requires one and 401s when absent, exactly as before.
      if (!targetApiKey && !isUpstreamKeyOptional(resolvedTarget.provider)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'authentication_error', message: `No API key for provider "${resolvedTarget.provider}"` } }));
        return;
      }

      console.log(`[Proxy Sortant] Redirection vers ${resolvedTarget.provider} (${hostname}${path}) avec le modèle "${payload.model}"`);

      const options: RequestOptions = {
        hostname,
        port,
        path,
        method: 'POST',
        headers
      };

      // Budget de rejeu sur tour vide — voir isEmptyAnthropicTurn. Réservé aux
      // providers needsStrip ; décrémenté à chaque rejeu, jamais réarmé.
      let emptyTurnRetriesLeft =
        (resolvedTarget.provider === 'openrouter' || resolvedTarget.provider === 'requesty')
          ? resolveEmptyTurnRetries()
          : 0;

      const sendUpstream = (): void => {
      // Chronométrage du tour upstream : ttfb = premier octet de réponse,
      // total = fin du corps. Gate LLM_ENDPOINT_DEBUG_TIMING=1 — diagnostic,
      // pas du bruit de production.
      const upstreamStart = Date.now();
      let upstreamTtfbMs: number | null = null;
      const proxyReq = sendUpstreamRequest(protocol, options, (proxyRes) => {
        const status = proxyRes.statusCode || 200;
        if (upstreamTtfbMs === null) upstreamTtfbMs = Date.now() - upstreamStart;
        proxyRes.on('end', () => {
          if (process.env.LLM_ENDPOINT_DEBUG_TIMING === '1') {
            console.log(
              `[Proxy] upstream done: ${resolvedTarget.provider}:${resolvedTarget.model}` +
                ` status=${status} ttfb=${upstreamTtfbMs}ms total=${Date.now() - upstreamStart}ms` +
                ` stream=${payload.stream === true ? 'true' : 'false'}`
            );
          }
        });
        // Un statut d'erreur upstream était jusqu'ici invisible dans le log
        // (le body n'est jamais tracé) — un second listener 'data' n'interfère
        // pas avec la consommation du flux faite plus bas (pipe/buffer selon
        // le provider), Node délivre les mêmes chunks à chaque listener.
        if (status < 200 || status >= 300) {
          let errBody = '';
          proxyRes.on('data', (c: Buffer | string) => {
            if (errBody.length < 300) errBody += c.toString('utf8');
          });
          proxyRes.on('end', () => {
            console.error(
              `[Proxy] upstream error: ${resolvedTarget.provider}:${resolvedTarget.model}` +
                ` status=${status} body=${JSON.stringify(errBody.slice(0, 300))}`
            );
          });
        }
        const contentType = proxyRes.headers['content-type'] as string || '';
        const isStreaming = (payload.stream === true) && /text\/event-stream/i.test(contentType);
        /** Rejoue le tour. Retourne false si le budget est épuisé. */
        const retryEmptyTurn = (): boolean => {
          if (status !== 200 || emptyTurnRetriesLeft <= 0) return false;
          emptyTurnRetriesLeft--;
          console.warn(
            `\x1b[33m[Proxy] tour vide (end_turn sans texte ni tool_use) de ` +
            `${resolvedTarget.provider}:${resolvedTarget.model} — rejeu ` +
            `(${emptyTurnRetriesLeft} restant(s))\x1b[0m`
          );
          proxyRes.resume(); // libère le socket avant de renvoyer
          sendUpstream();
          return true;
        };
        // OpenRouter renvoie des blocs thinking/redacted_thinking (signature vide) que le
        // CLI `claude` rejette pour les modèles courants → on les strip côté proxy.
        // Requesty a le même défaut (vérifié live : sference/* renvoie
        // {"type":"thinking",…,"signature":""}), et c'est précisément par le pack local —
        // où le modèle porte un nom Claude — que le CLI applique ce rejet.
        const needsStrip =
          resolvedTarget.provider === 'openrouter' || resolvedTarget.provider === 'requesty';
        // Groq/ZAI/xAI/OpenAI/forge/nebius parlent OpenAI : convertir la réponse (JSON ou SSE) en Anthropic.
        const needsConvert = resolvedTarget.provider === 'groq' || resolvedTarget.provider === 'zai' || resolvedTarget.provider === 'xai' || resolvedTarget.provider === 'openai' || Boolean(getConfigurableProviderSpec(resolvedTarget.provider));

        if (needsConvert && !isStreaming) {
          const respHeaders = { ...proxyRes.headers };
          delete respHeaders['content-length'];
          delete respHeaders['transfer-encoding'];
          respHeaders['content-type'] = 'application/json';
          res.writeHead(status, respHeaders);
          let body = '';
          proxyRes.setEncoding('utf8');
          proxyRes.on('data', (c: string) => { body += c; });
          proxyRes.on('end', () => {
            res.end(openaiJsonToAnthropic(body || '{}'));
          });
        } else if (needsConvert && isStreaming) {
          const respHeaders = { ...proxyRes.headers };
          delete respHeaders['content-length'];
          respHeaders['content-type'] = 'text/event-stream';
          res.writeHead(status, respHeaders);
          const converter = new OpenAIToAnthropicStreamConverter();
          proxyRes.setEncoding('utf8');
          proxyRes.on('data', (c: string) => {
            for (const out of converter.push(c)) res.write(out);
          });
          proxyRes.on('end', () => {
            for (const out of converter.flush()) res.write(out);
            res.end();
          });
        } else if (needsStrip && !isStreaming) {
          // Non-streaming : bufferiser le body JSON, strip les blocs thinking, renvoyer.
          // writeHead est différé jusqu'après la décision de rejeu : une fois les
          // en-têtes envoyés, la réponse est engagée et le rejeu impossible.
          let body = '';
          proxyRes.setEncoding('utf8');
          proxyRes.on('data', (c: string) => { body += c; });
          proxyRes.on('end', () => {
            if (isEmptyAnthropicTurn(body) && retryEmptyTurn()) return;
            const respHeaders = { ...proxyRes.headers };
            delete respHeaders['content-length']; // on va reformer le body
            delete respHeaders['transfer-encoding'];
            res.writeHead(status, respHeaders);
            res.end(stripThinkingFromAnthropicJson(body || '{}'));
          });
        } else if (needsStrip && isStreaming) {
          // Streaming SSE : filtrer les events thinking en flux (indices contigus).
          //
          // Les events sont retenus jusqu'au PREMIER bloc réellement visible
          // (text/tool_use). Coût nul : les blocs thinking étant strippés, rien
          // ne partait vers le client pendant la phase de raisonnement de toute
          // façon — cette fenêtre est exactement celle où le tour vide se joue.
          // Passé ce point on est engagé et on repasse en flux direct.
          const stripper = new AnthropicThinkingStripper();
          const pending: string[] = [];
          let committed = false;
          const commit = (): void => {
            if (committed) return;
            committed = true;
            const respHeaders = { ...proxyRes.headers };
            delete respHeaders['content-length'];
            res.writeHead(status, respHeaders);
            for (const out of pending) res.write(out);
            pending.length = 0;
          };
          proxyRes.setEncoding('utf8');
          proxyRes.on('data', (c: string) => {
            for (const out of stripper.push(c)) {
              if (committed) res.write(out);
              else pending.push(out);
            }
            if (!committed && stripper.hasMeaningfulContent) commit();
          });
          proxyRes.on('end', () => {
            for (const out of stripper.flush()) {
              if (committed) res.write(out);
              else pending.push(out);
            }
            if (!committed && stripper.hasMeaningfulContent) commit();
            if (!committed) {
              // Rien de visible n'a été produit. Rejouer si c'est la signature
              // du tour vide ; sinon livrer le flux tel quel (message bien formé,
              // fût-il vide) plutôt que de laisser le client pendre.
              const emptyTurn = stripper.stopReason === 'end_turn';
              if (emptyTurn && retryEmptyTurn()) return;
              commit();
            }
            res.end();
          });
        } else {
          // Moonshot (Anthropic natif) : pipe brut inchangé.
          res.writeHead(status, proxyRes.headers);
          proxyRes.pipe(res);
        }
      });

      proxyReq.on('error', (err) => {
        console.error('[Proxy SORTANT error]', err);
        // Un rejeu peut échouer après qu'un essai précédent a engagé la réponse —
        // n'écrire l'erreur que si rien n'est encore parti.
        if (res.headersSent) { res.end(); return; }
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'api_error', message: err.message } }));
      });

      proxyReq.write(JSON.stringify(payload));
      proxyReq.end();
      };

      sendUpstream();

    } catch (e: any) {
      console.error('[Payload Error]', e);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: e.message } }));
    }
  });
});

/** Le serveur HTTP du proxy (non démarré). Importable pour test/embed. */
export { server };

/** Exporté pour les tests — voir la note sur le rejeu de tour vide. */
export { isEmptyAnthropicTurn, resolveEmptyTurnRetries };

/** Exported for tests — reasoning_content passthrough (see passthroughThinking). */
export { openaiJsonToAnthropic };

/** Exporté pour les tests — normalisation system/developer -> un seul message en tête. */
export { adaptAnthropicToOpenAI };

/** Re-exported for the endpoints file config — see endpoints.ts. */
export {
  getConfiguredEndpoints,
  resetConfiguredEndpointsCache,
  resolveEndpointsFilePath,
  readEndpointsFromDisk,
  parseEndpointsConfig,
  type EndpointConfig,
  type EndpointDefaultRequestFields,
  type EndpointsFileLoad,
} from './endpoints.js';

/** Re-exported for local/LAN runtime connectors — see connectors.ts. */
export {
  CONNECTORS,
  CONNECTOR_IDS,
  DEFAULT_LOCAL_PORTS,
  connectorById,
  detectConnector,
  isConnectorId,
  type Connector,
  type ConnectorId,
  type ConnectorModel,
  type ConnectorModelState,
  type ConnectorQuirks,
} from './connectors.js';

/** Re-exported for the harness fit check — see harness-fit.ts. */
export {
  checkHarnessFit,
  DEFAULT_HEADROOM_RATIO,
  HARNESS_FIRST_REQUEST_SIZE,
  type FitCheckInput,
  type FitCheckResult,
  type FitVerdict,
  type HarnessFirstRequestSize,
} from './harness-fit.js';

/** Re-exported for `pi` model-registry sync — see pi-sync.ts. Consumed by
 *  both `@agentproto/cli` (`agentproto llm endpoints sync-pi`) and
 *  `@agentproto/runtime` (session inference binding). */
export {
  resolvePiLedgerFilePath,
  resolvePiModelsFilePath,
  syncPiModels,
  type PiModelEntry,
  type PiSyncEntry,
  type PiSyncOptions,
  type PiSyncResult,
} from './pi-sync.js';

/** Démarre le proxy sur `port` (défaut : {@link PORT}). Renvoie le serveur en écoute. */
export function start(port: number = PORT) {
  void resumeIncompleteLocalQueueBatches().catch((err: unknown) => {
    console.error('[Proxy][batches] boot reconciliation failed', err);
  });
  return server.listen(port, () => {
    console.log(`[Proxy Server] Live on http://localhost:${port}`);
    console.log(`[Proxy Server] Anthropic Messages, OpenAI Chat Completions, and OpenAI Responses surfaces configured.`);
  });
}
