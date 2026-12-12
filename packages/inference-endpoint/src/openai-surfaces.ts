import { IncomingMessage, ServerResponse } from 'http';
import { RequestOptions } from 'https';
import { ModelPack } from './packs.js';
import {
  validateResponsesRequest,
  responsesToChatCompletionsRequest,
  chatCompletionsJsonToResponses,
  OpenAIChatToResponsesStreamConverter,
} from './responses.js';
import {
  applyDefaultRequestFields,
  getChatCompletionsEndpoint,
  getConfigurableProviderSpec,
  isUpstreamKeyOptional,
  parseDeviceProvider,
  sendUpstreamRequest,
} from './providers.js';
import { resolveModelRoute } from './routing.js';
import { trimTools } from './tools.js';
import { isCredentialAllowedOnOpenAiSurface, resolveUpstreamCredential } from './credentials.js';
import { errorMessage, parseJsonObjectBody } from './wire.js';

/**
 * Handles POST /v1/responses (and /v1/{pack}/responses).
 *
 * Validates the Responses API request, translates it to an OpenAI Chat
 * Completions request, forwards it to the provider's OpenAI-compatible
 * endpoint, and converts the upstream response back to the Responses API
 * format (JSON or SSE).
 */
export function handleResponsesRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    activePack: ModelPack;
    queryModelCode: string | null;
    queryProvider: string | null;
    queryTools: string | null;
    queryNoTools: string | null;
    headerTools: string | null;
    headerNoTools: string | null;
    headerExcludeTools: string | null;
    forcedAliasCode: string | null;
  }
): void {
  let body = '';
  req.on('data', chunk => {
    body += chunk;
  });

  req.on('end', async () => {
    try {
      const payload: unknown = JSON.parse(body);
      const validated = validateResponsesRequest(payload);

      let resolvedTarget: { provider: string; model: string };
      try {
        resolvedTarget = resolveModelRoute(validated, {
          activePack: opts.activePack,
          queryModelCode: null, // Responses facade uses transparent routing only
          queryProvider: opts.queryProvider,
          forcedAliasCode: null,
          allowAliases: false,
        });
      } catch (e) {
        const message = errorMessage(e);
        console.warn(`[Proxy][responses] ${message}`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message } }));
        return;
      }

      const chatPayload = responsesToChatCompletionsRequest(validated, resolvedTarget);

      trimTools(chatPayload, {
        provider: resolvedTarget.provider,
        queryTools: opts.queryTools,
        queryNoTools: opts.queryNoTools,
        headerTools: opts.headerTools,
        headerNoTools: opts.headerNoTools,
        headerExcludeTools: opts.headerExcludeTools,
      });

      const responsesConfigurableSpec = getConfigurableProviderSpec(resolvedTarget.provider);
      const endpoint = getChatCompletionsEndpoint(resolvedTarget.provider);
      if (!endpoint) {
        const message = responsesConfigurableSpec
          ? responsesConfigurableSpec.unavailableMessage()
          : `Provider "${resolvedTarget.provider}" does not support the OpenAI-compatible /v1/responses surface.`;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message } }));
        return;
      }
      // defaultRequestFields may carry arbitrary vendor fields (e.g. LM
      // Studio's reasoning_effort); ChatCompletionsRequestBody's index
      // signature lets them ride on the outbound wire payload.
      if (responsesConfigurableSpec) applyDefaultRequestFields(chatPayload, responsesConfigurableSpec.defaultRequestFields);
      const { hostname, path, port = 443, protocol = 'https' } = endpoint;
      const cred = await resolveUpstreamCredential(resolvedTarget.provider);
      const targetApiKey = cred?.value ?? '';
      // Fail closed: this OpenAI-compatible surface is ALWAYS non-anthropic
      // (getChatCompletionsEndpoint returns null for anthropic). A non-api-key
      // credential (e.g. a Claude subscription OAT) must never be forwarded as a
      // Bearer token to a third-party host — reject before sending the request.
      if (!isCredentialAllowedOnOpenAiSurface(cred)) {
        console.warn(`[Proxy][responses] refusing to forward a ${cred!.method} credential to non-anthropic provider "${resolvedTarget.provider}"; returning 401.`);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'authentication_error', message: `Subscription/oauth credentials cannot be used on this OpenAI-compatible surface for provider "${resolvedTarget.provider}".` } }));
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

      console.log(`[Proxy Sortant][responses] Redirection vers ${resolvedTarget.provider} (${hostname}${path}) avec le modèle "${chatPayload.model}"`);

      // OpenAI-compatible surface — always Authorization: Bearer (never a
      // provider's Anthropic-surface header). buildUpstreamAuthHeaders is
      // keyed on provider, not surface, so it is NOT used here; only the
      // resolved credential value is (credentialRef-backed profiles included).
      const options: RequestOptions = {
        hostname,
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(targetApiKey ? { 'Authorization': `Bearer ${targetApiKey}` } : {}),
        },
      };

      const proxyReq = sendUpstreamRequest(protocol, options, (proxyRes) => {
        const status = proxyRes.statusCode || 200;
        const contentType = proxyRes.headers['content-type'] as string || '';
        const isStreaming = validated.stream === true && /text\/event-stream/i.test(contentType);

        if (isStreaming) {
          const respHeaders: Record<string, string | string[] | undefined> = { ...proxyRes.headers };
          delete respHeaders['content-length'];
          delete respHeaders['transfer-encoding'];
          respHeaders['content-type'] = 'text/event-stream';
          res.writeHead(status, respHeaders);
          const converter = new OpenAIChatToResponsesStreamConverter({ requestedModel: validated.model });
          proxyRes.setEncoding('utf8');
          proxyRes.on('data', (c: string) => {
            for (const out of converter.push(c)) res.write(out);
          });
          proxyRes.on('end', () => {
            for (const out of converter.flush()) res.write(out);
            res.end();
          });
        } else {
          const respHeaders: Record<string, string | string[] | undefined> = { ...proxyRes.headers };
          delete respHeaders['content-length'];
          delete respHeaders['transfer-encoding'];
          respHeaders['content-type'] = 'application/json';
          res.writeHead(status, respHeaders);
          let upstreamBody = '';
          proxyRes.setEncoding('utf8');
          proxyRes.on('data', (c: string) => { upstreamBody += c; });
          proxyRes.on('end', () => {
            res.end(chatCompletionsJsonToResponses(upstreamBody || '{}', { requestedModel: validated.model }));
          });
        }
      });

      proxyReq.on('error', (err) => {
        console.error('[Proxy SORTANT error]', err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'api_error', message: err.message } }));
      });

      proxyReq.write(JSON.stringify(chatPayload));
      proxyReq.end();

    } catch (e) {
      console.error('[Payload Error]', e);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: errorMessage(e) } }));
    }
  });
}

/**
 * Handles POST /v1/chat/completions (and /v1/{pack}/chat/completions).
 *
 * This is the normal OpenAI-compatible surface. It does not perform Anthropic
 * schema adaptation; it resolves a transparent `provider/model` reference and
 * forwards the request to the matching provider chat/completions endpoint.
 */
export function handleChatCompletionsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    activePack: ModelPack;
    queryProvider: string | null;
    queryTools: string | null;
    queryNoTools: string | null;
    headerTools: string | null;
    headerNoTools: string | null;
    headerExcludeTools: string | null;
  }
): void {
  let body = '';
  req.on('data', chunk => {
    body += chunk;
  });

  req.on('end', async () => {
    try {
      const payload = parseJsonObjectBody(body);

      let resolvedTarget: { provider: string; model: string };
      try {
        resolvedTarget = resolveModelRoute(payload, {
          activePack: opts.activePack,
          queryModelCode: null,
          queryProvider: opts.queryProvider,
          forcedAliasCode: null,
          allowAliases: false,
        });
      } catch (e) {
        const message = errorMessage(e);
        console.warn(`[Proxy][chat/completions] ${message}`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message } }));
        return;
      }

      payload.model = resolvedTarget.model;
      // `<endpointId>@<device>` (DEVICES-PLAN item 2) — see the /v1/messages
      // handler's identical rewrite for why.
      const deviceRoute = parseDeviceProvider(resolvedTarget.provider);
      if (deviceRoute) payload.model = `${deviceRoute.endpointId}/${resolvedTarget.model}`;

      trimTools(payload, {
        provider: resolvedTarget.provider,
        queryTools: opts.queryTools,
        queryNoTools: opts.queryNoTools,
        headerTools: opts.headerTools,
        headerNoTools: opts.headerNoTools,
        headerExcludeTools: opts.headerExcludeTools,
      });

      const chatConfigurableSpec = getConfigurableProviderSpec(resolvedTarget.provider);
      const endpoint = getChatCompletionsEndpoint(resolvedTarget.provider);
      if (!endpoint) {
        const message = chatConfigurableSpec
          ? chatConfigurableSpec.unavailableMessage()
          : `Provider "${resolvedTarget.provider}" does not support the OpenAI-compatible /v1/chat/completions surface.`;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message } }));
        return;
      }
      if (chatConfigurableSpec) applyDefaultRequestFields(payload, chatConfigurableSpec.defaultRequestFields);
      const { hostname, path, port = 443, protocol = 'https' } = endpoint;
      const cred = await resolveUpstreamCredential(resolvedTarget.provider);
      const targetApiKey = cred?.value ?? '';
      // Fail closed: this OpenAI-compatible surface is ALWAYS non-anthropic
      // (getChatCompletionsEndpoint returns null for anthropic). A non-api-key
      // credential (e.g. a Claude subscription OAT) must never be forwarded as a
      // Bearer token to a third-party host — reject before sending the request.
      if (!isCredentialAllowedOnOpenAiSurface(cred)) {
        console.warn(`[Proxy][chat/completions] refusing to forward a ${cred!.method} credential to non-anthropic provider "${resolvedTarget.provider}"; returning 401.`);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'authentication_error', message: `Subscription/oauth credentials cannot be used on this OpenAI-compatible surface for provider "${resolvedTarget.provider}".` } }));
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

      console.log(`[Proxy Sortant][chat/completions] Redirection vers ${resolvedTarget.provider} (${hostname}${path}) avec le modèle "${payload.model}"`);

      // OpenAI-compatible surface — always Authorization: Bearer (see the
      // /v1/responses handler above for why buildUpstreamAuthHeaders, which is
      // keyed on provider not surface, is deliberately not used here).
      const options: RequestOptions = {
        hostname,
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(targetApiKey ? { 'Authorization': `Bearer ${targetApiKey}` } : {}),
          // See the /v1/messages handler's identical header — the daemon's
          // /devices/:id/exec-stream 400s without it, always POST outer verb
          // notwithstanding.
          ...(deviceRoute ? { 'x-agentproto-forward-method': 'POST' } : {}),
        },
      };

      const proxyReq = sendUpstreamRequest(protocol, options, (proxyRes) => {
        const status = proxyRes.statusCode || 200;
        const respHeaders: Record<string, string | string[] | undefined> = { ...proxyRes.headers };
        delete respHeaders['content-length'];
        delete respHeaders['transfer-encoding'];
        res.writeHead(status, respHeaders);
        proxyRes.pipe(res);
      });

      proxyReq.on('error', (err) => {
        console.error('[Proxy SORTANT error]', err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'api_error', message: err.message } }));
      });

      proxyReq.write(JSON.stringify(payload));
      proxyReq.end();

    } catch (e) {
      console.error('[Payload Error]', e);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: errorMessage(e) } }));
    }
  });
}

