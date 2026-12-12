import { passthroughThinking } from './access.js';

// Adapte un payload Anthropic Messages vers le schéma OpenAI Chat Completions
// (Groq / OpenRouter / ZAI / xAI / OpenAI). Moonshot expose un endpoint /anthropic
// natif et n'a PAS besoin de cette adaptation. Renvoie les champs problématiques
// supprimés et les champs sémantiquement équivalents convertis (system,
// tool_choice, stop).
export function adaptAnthropicToOpenAI(payload: any) {
  // 1. Fusionne le `system` top-level ET toute entrée messages[] de role
  //    system/developer — où qu'elle soit dans le tableau — en UN seul
  //    message role:system, en tête. Un system non-tête casse les templates
  //    de chat stricts (llama.cpp/LM Studio sur un GGUF Qwen : "System
  //    message must be at the beginning"). claude-code 2.x envoie justement
  //    son bloc "# Environment" comme message role:system APRÈS le tour
  //    user plutôt que dans le champ `system` — sans ce merge il survivait
  //    tel quel jusqu'à l'upstream (l'ancien code ne regardait que
  //    messages[0]).
  const sysParts: string[] = [];
  if (payload.system != null) {
    if (typeof payload.system === 'string') {
      if (payload.system) sysParts.push(payload.system);
    } else if (Array.isArray(payload.system)) {
      const text = payload.system
        .map((b: any) => (typeof b === 'string' ? b : b?.text ?? ''))
        .filter(Boolean)
        .join('\n\n');
      if (text) sysParts.push(text);
    }
    delete payload.system;
  }
  if (Array.isArray(payload.messages)) {
    payload.messages = payload.messages.filter((m: any) => {
      if (m?.role !== 'system' && m?.role !== 'developer') return true;
      const text = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((b: any) => (typeof b === 'string' ? b : b?.text ?? '')).filter(Boolean).join('\n\n')
          : '';
      if (text) sysParts.push(text);
      return false;
    });
  }
  if (sysParts.length) {
    if (!Array.isArray(payload.messages)) payload.messages = [];
    payload.messages.unshift({ role: 'system', content: sysParts.join('\n\n') });
  }

  // 2. tool_choice : {type:auto|any|tool|none, name?} -> schéma OpenAI.
  //    Groq n'accepte QUE "auto"/"none"/function — pas "required" — donc on
  //    mappe any -> "auto" (perte sémantique mineure, mais accepté partout).
  if (payload.tool_choice && typeof payload.tool_choice === 'object') {
    const tc = payload.tool_choice;
    if (tc.type === 'any') {
      payload.tool_choice = 'auto';
    } else if (tc.type === 'tool' && tc.name) {
      payload.tool_choice = { type: 'function', function: { name: tc.name } };
    }
    // 'auto' et 'none' passent tels quels côté OpenAI.
  }

  // 3. stop_sequences -> stop
  if (Array.isArray(payload.stop_sequences) && payload.stop_sequences.length) {
    payload.stop = payload.stop_sequences;
  }

  // 3b. Conversion des blocs de contenu Anthropic -> format OpenAI.
  //     Anthropic: content: [{type:"text"}, {type:"tool_use",id,name,input},
  //                         {type:"tool_result",tool_use_id,content}, {type:"thinking"}]
  //     OpenAI:    content "string" | null + tool_calls[] ;
  //                tool_result -> messages role:"tool" séparés.
  //     SANS cette conversion, Groq/ZAI renvoient 400 :
  //       - assistant content[0].type != "text" (tool_use non converti en tool_calls)
  //       - "Failed to call a function" (historique tool_use illisible par le modèle)
  //
  //     Cas particulier « orphaned tool call » : si le tools array a été
  //     tronqué (ex. Groq limité à 128), l'historique peut contenir des
  //     tool_use pour des outils non déclarés. Groq valide strictement et
  //     rejette (« attempted to call tool 'X' which was not in request.tools »).
  //     -> on convertit ces tool_use orphelins (et leur tool_result) en texte.
  if (Array.isArray(payload.messages)) {
    const declaredTools = new Set<string>(
      Array.isArray(payload.tools) ? payload.tools.map((t: any) => t?.name).filter(Boolean) : []
    );
    const orphanedToolUseIds = new Set<string>();
    if (process.env.PROXY_DEBUG) {
      console.error(`[adapt] declaredTools=${declaredTools.size} names=${JSON.stringify([...declaredTools].slice(0, 20))}`);
    }

    const newMessages: any[] = [];
    for (const msg of payload.messages) {
      if (msg.content == null || typeof msg.content === 'string') {
        newMessages.push(msg);
        continue;
      }
      if (!Array.isArray(msg.content)) {
        newMessages.push(msg);
        continue;
      }
      const blocks = msg.content;

      // Cas 1 : message user contenant des tool_result -> messages role:"tool" OpenAI
      //         (ou texte si le tool_use correspondant est orphelin)
      if (msg.role === 'user' && blocks.some((b: any) => b && b.type === 'tool_result')) {
        const userTextParts: string[] = [];
        for (const b of blocks) {
          if (!b) continue;
          if (b.type === 'tool_result') {
            let trContent = '';
            if (typeof b.content === 'string') trContent = b.content;
            else if (Array.isArray(b.content)) {
              trContent = b.content.map((c: any) => typeof c === 'string' ? c : (c?.text ?? '')).join('\n');
            }
            if (orphanedToolUseIds.has(b.tool_use_id)) {
              // tool_use orphelin : on garde le résultat comme contexte texte user
              if (trContent) userTextParts.push(`[Tool result: ${trContent}]`);
            } else {
              newMessages.push({ role: 'tool', tool_call_id: b.tool_use_id, content: trContent || '' });
            }
          } else if (b.type === 'text' && b.text) {
            userTextParts.push(b.text);
          }
        }
        if (userTextParts.length) {
          newMessages.push({ role: 'user', content: userTextParts.join('\n') });
        }
        continue;
      }

      // Cas 2 : assistant/user avec blocs text + tool_use (thinking ignoré)
      const textParts: string[] = [];
      const toolCalls: any[] = [];
      for (const b of blocks) {
        if (!b) continue;
        if (b.type === 'text' && b.text) {
          textParts.push(b.text);
        } else if (b.type === 'tool_use') {
          // Orphelin si l'outil n'est PAS déclaré, OU si aucun outil n'est déclaré
          // (ex. turn "lean" sans tools, ?notools=1, follow-up sans tools array).
          // Si on ne convertit pas, Groq rejette : « tool X not in request.tools »
          // car les tool_use passent en tool_calls OpenAI contre un tools array vide.
          const isOrphan = !declaredTools.has(b.name);
          if (process.env.PROXY_DEBUG) {
            console.error(`[adapt] tool_use name=${b.name} isOrphan=${isOrphan} declaredHas=${declaredTools.has(b.name)} declaredSize=${declaredTools.size}`);
          }
          if (isOrphan) {
            // Outil non déclaré (tools tronqué) : convertir en note texte
            const argStr = typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {});
            textParts.push(`[Used tool ${b.name} with args ${argStr}]`);
            if (b.id) orphanedToolUseIds.add(b.id);
          } else {
            toolCalls.push({
              id: b.id || `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
              type: 'function',
              function: {
                name: b.name,
                arguments: typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {})
              }
            });
          }
        }
        // thinking / redacted_thinking : ignorés (raisonnement interne, pas envoyé à OpenAI)
      }
      const newMsg: any = { role: msg.role };
      newMsg.content = textParts.length ? textParts.join('\n') : (toolCalls.length ? null : '');
      if (toolCalls.length) newMsg.tool_calls = toolCalls;
      if (msg.name) newMsg.name = msg.name;
      newMessages.push(newMsg);
    }
    payload.messages = newMessages;
  }

  // 4. Champs spécifiques Anthropic non reconnus par OpenAI -> suppression.
  //    (Le CLI `claude` 2.x peut envoyer output_config, context_management, etc.
  //    que Groq/ZAI/OpenRouter rejettent en 400 "unsupported".)
  delete payload.thinking;
  delete payload.context_management;
  delete payload.top_k;
  delete payload.metadata;
  delete payload.betas;
  delete payload.anthropic_beta;
  delete payload.stop_sequences;
  delete payload.cache_control;
  delete payload.output_config;
  delete payload.service_tier;
  delete payload.mcp_servers;
}

// --- OpenRouter : strip des blocs thinking/redacted_thinking ---
// Le CLI `claude` (Claude Code) VÉRIFIE la signature des blocs thinking pour les
// modèles courants (claude-sonnet-5, opus-4-8, fable-5, haiku-4-5). OpenRouter
// renvoie ces blocs avec signature:"" (invalide) → le CLI laisse tomber TOUT le
// contenu et n'affiche rien. On retire donc thinking/redacted_thinking côté proxy
// pour ne garder que les blocs text/tool_use que le CLI sait afficher.

export function stripThinkingFromAnthropicJson(jsonStr: string): string {
  try {
    const obj = JSON.parse(jsonStr);
    if (Array.isArray(obj.content)) {
      obj.content = obj.content.filter(
        (b: any) => b && b.type !== 'thinking' && b.type !== 'redacted_thinking'
      );
    }
    return JSON.stringify(obj);
  } catch {
    return jsonStr;
  }
}

// --- Empty-turn retry ---------------------------------------------------
// Certains modèles "reasoning" servis derrière un routeur (vérifié : Requesty
// sur sference/thinkingcap-qwen3.6-27b, ~12% des tours) raisonnent puis
// n'émettent RIEN : que des blocs thinking, aucun text, aucun tool_use, et
// stop_reason "end_turn". Le tour est un no-op silencieux — et comme on strip
// justement les blocs thinking, le client reçoit un message vide.
//
// Le tour vide est un défaut MODÈLE, pas un défaut de traduction : mesuré
// identique (12%) sur les deux surfaces de Requesty (Anthropic et OpenAI).
// On rejoue donc une fois, ce qui ramène ~12% à ~1.4%.
//
// Portée volontairement étroite :
//   - seulement les providers `needsStrip` (ceux qui présentent le défaut) ;
//   - seulement sur HTTP 200 — une 429/500 n'est pas un tour vide ;
//   - seulement sur stop_reason "end_turn" — un "max_tokens" signifie que le
//     modèle a brûlé son budget dans le thinking, et rejouer à budget
//     identique reproduirait le même résultat en facturant deux fois ;
//   - 1 essai par défaut (`LLM_ENDPOINT_EMPTY_TURN_RETRY=0` désactive).
// Chaque rejeu est loggé : un retry silencieux masquerait un vrai tour vide,
// que @agentproto/runtime remonte justement comme `empty: true`.
export const DEFAULT_EMPTY_TURN_RETRIES = 1;

export function resolveEmptyTurnRetries(): number {
  const raw = process.env.LLM_ENDPOINT_EMPTY_TURN_RETRY;
  if (raw === undefined) return DEFAULT_EMPTY_TURN_RETRIES;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_EMPTY_TURN_RETRIES;
}

/**
 * True when an Anthropic Messages JSON body is a "tour vide": ended normally
 * (`end_turn`) but carries no client-visible content once thinking is stripped.
 */
export function isEmptyAnthropicTurn(jsonStr: string): boolean {
  try {
    const obj = JSON.parse(jsonStr);
    if (!obj || obj.type === 'error' || !Array.isArray(obj.content)) return false;
    if (obj.stop_reason !== 'end_turn') return false;
    return !obj.content.some(
      (b: any) => b && b.type !== 'thinking' && b.type !== 'redacted_thinking'
    );
  } catch {
    return false;
  }
}

// Transformeur SSE en flux : filtre les content_block_start/delta/stop des blocs
// thinking/redacted_thinking et réindexe les blocs conservés (0,1,2…) pour que le
// CLI voie des indices contigus. Garde message_start/message_delta/message_stop/ping.
export class AnthropicThinkingStripper {
  private skipIndices = new Set<number>();
  private indexMap = new Map<number, number>();
  private nextOut = 0;
  private buffer = '';
  /**
   * True once a NON-thinking content block has started — i.e. the turn is
   * producing something the client will actually see (text or tool_use).
   * Read by the empty-turn retry: a turn that ends without this produced
   * nothing but stripped thinking, so nothing has been written downstream yet
   * and the attempt is still safely discardable.
   */
  hasMeaningfulContent = false;
  /** stop_reason seen on message_delta, if any. */
  stopReason: string | null = null;

  push(chunk: string): string[] {
    this.buffer += chunk;
    const out: string[] = [];
    const parts = this.buffer.split(/\r?\n\r?\n/);
    this.buffer = parts.pop() ?? '';
    for (const part of parts) {
      const transformed = this.transformEvent(part);
      if (transformed) out.push(transformed);
    }
    return out;
  }

  flush(): string[] {
    if (this.buffer.trim()) {
      const transformed = this.transformEvent(this.buffer);
      this.buffer = '';
      return transformed ? [transformed] : [];
    }
    return [];
  }

  private transformEvent(rawEvent: string): string | null {
    const lines = rawEvent.split(/\r?\n/);
    let eventLine: string | null = null;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) eventLine = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return rawEvent ? rawEvent + '\n\n' : null;

    let data: any;
    try {
      data = JSON.parse(dataLines.join('\n'));
    } catch {
      return rawEvent + '\n\n';
    }

    const type = data.type;
    if (type === 'content_block_start') {
      const ct = data.content_block && data.content_block.type;
      if (ct === 'thinking' || ct === 'redacted_thinking') {
        this.skipIndices.add(data.index);
        return null;
      }
      const outIdx = this.nextOut++;
      this.indexMap.set(data.index, outIdx);
      data.index = outIdx;
      this.hasMeaningfulContent = true;
    } else if (type === 'message_delta') {
      const sr = data.delta && data.delta.stop_reason;
      if (typeof sr === 'string') this.stopReason = sr;
    } else if (type === 'content_block_delta') {
      if (this.skipIndices.has(data.index)) return null;
      const dt = data.delta && data.delta.type;
      if (dt === 'thinking_delta' || dt === 'signature_delta' || dt === 'redacted_thinking_delta') return null;
      data.index = this.indexMap.get(data.index) ?? data.index;
    } else if (type === 'content_block_stop') {
      if (this.skipIndices.has(data.index)) return null;
      data.index = this.indexMap.get(data.index) ?? data.index;
    }

    const ev = eventLine ? `event: ${eventLine}\n` : '';
    return ev + `data: ${JSON.stringify(data)}\n\n`;
  }
}

// --- Groq/ZAI/xAI/OpenAI : conversion OpenAI → Anthropic ---
// Ces providers ne parlent que l'API OpenAI (chat/completions). Le CLI `claude`
// ne parse QUE le format Anthropic. On convertit donc la réponse OpenAI (JSON
// ou SSE) en Anthropic côté proxy.

export function openaiFinishToAnthropicStop(fr: string | null | undefined): string {
  switch (fr) {
    case 'stop': return 'end_turn';
    case 'length': return 'max_tokens';
    case 'tool_calls': return 'tool_use';
    case 'content_filter': return 'end_turn';
    default: return 'end_turn';
  }
}

export function openaiJsonToAnthropic(jsonStr: string): string {
  try {
    const o = JSON.parse(jsonStr);
    // Pass-through des erreurs upstream (OpenAI/ZAI renvoient {"error":{...}})
    // sous forme d'erreur Anthropic, au lieu d'un message vide trompeur.
    if (o && typeof o === 'object' && o.error) {
      const e = o.error;
      return JSON.stringify({
        type: 'error',
        error: {
          type: e.type || 'api_error',
          message: e.message || (typeof e === 'string' ? e : 'Upstream error')
        }
      });
    }
    const choice = o.choices && o.choices[0];
    const msg = choice && choice.message;
    const content: any[] = [];
    if (msg && typeof msg.content === 'string' && msg.content) {
      content.push({ type: 'text', text: msg.content });
    }
    if (msg && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        let input: any = {};
        try { input = tc.function && tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { input = {}; }
        content.push({
          type: 'tool_use',
          id: tc.id || `toolu_${Date.now()}`,
          name: tc.function && tc.function.name,
          input
        });
      }
    }
    // A reasoning model can burn its whole max_tokens budget "thinking" and
    // return no visible content at all (finish_reason stays e.g. "length" —
    // reproduced live on forge/bonsai-27b with a tight budget). Surfacing the
    // reasoning as a thinking block is opt-in (LLM_ENDPOINT_PASSTHROUGH_THINKING)
    // since it's raw model reasoning, not a normal response — a caller that
    // doesn't expect it should keep seeing today's empty-content message.
    if (content.length === 0 && msg && typeof msg.reasoning_content === 'string' && msg.reasoning_content && passthroughThinking()) {
      content.push({ type: 'thinking', thinking: msg.reasoning_content, signature: '' });
    }
    const usage = o.usage || {};
    const out = {
      id: o.id || `msg_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model: o.model || 'groq',
      content,
      stop_reason: openaiFinishToAnthropicStop(choice && choice.finish_reason),
      stop_sequence: null,
      usage: {
        input_tokens: usage.prompt_tokens || 0,
        output_tokens: usage.completion_tokens || 0
      }
    };
    return JSON.stringify(out);
  } catch {
    return jsonStr;
  }
}

// Convertit un flux SSE OpenAI (chat.completion.chunk) en flux SSE Anthropic.
// Séquence Anthropic émise :
//   message_start → content_block_start(text) → content_block_delta(text_delta)*
//   → content_block_stop → (tool_use blocks si tool_calls) → message_delta(stop) → message_stop
export class OpenAIToAnthropicStreamConverter {
  private msgId = `msg_${Date.now()}`;
  private sentStart = false;
  private textBlockOpen = false;
  private toolBlockIdx = -1;
  private buffer = '';
  private accUsage: { prompt_tokens?: number; completion_tokens?: number } = {};
  private finished = false;

  push(chunk: string): string[] {
    this.buffer += chunk;
    const out: string[] = [];
    const parts = this.buffer.split(/\r?\n\r?\n/);
    this.buffer = parts.pop() ?? '';
    for (const part of parts) {
      const transformed = this.transformChunk(part);
      if (transformed) out.push(...transformed);
    }
    return out;
  }

  flush(): string[] {
    if (this.buffer.trim()) {
      const transformed = this.transformChunk(this.buffer);
      this.buffer = '';
      return transformed || [];
    }
    return [];
  }

  private sse(event: string, data: any): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  private transformChunk(rawEvent: string): string[] | null {
    const lines = rawEvent.split(/\r?\n/);
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return null;

    const out: string[] = [];
    for (const dl of dataLines) {
      if (dl === '[DONE]') {
        if (this.finished) continue;
        if (this.textBlockOpen) { out.push(this.sse('content_block_stop', { type: 'content_block_stop', index: 0 })); this.textBlockOpen = false; }
        out.push(this.sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { input_tokens: this.accUsage.prompt_tokens || 0, output_tokens: this.accUsage.completion_tokens || 0 } }));
        out.push(this.sse('message_stop', { type: 'message_stop' }));
        this.finished = true;
        continue;
      }
      let data: any;
      try { data = JSON.parse(dl); } catch { continue; }

      const choice = data.choices && data.choices[0];
      const delta = choice && choice.delta;
      const content = delta && delta.content;

      // message_start au premier chunk utile
      if (!this.sentStart && (content !== undefined || (delta && delta.role))) {
        out.push(this.sse('message_start', {
          type: 'message_start',
          message: {
            id: this.msgId, type: 'message', role: 'assistant',
            model: data.model || 'groq', content: [],
            stop_reason: null, stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 }
          }
        }));
        this.sentStart = true;
      }

      // Contenu texte
      if (typeof content === 'string' && content) {
        if (!this.textBlockOpen) {
          out.push(this.sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
          this.textBlockOpen = true;
        }
        out.push(this.sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: content } }));
      }

      // tool_calls (streaming) — ouverture d'un bloc tool_use par appel
      if (delta && Array.isArray(delta.tool_calls)) {
        if (this.textBlockOpen) { out.push(this.sse('content_block_stop', { type: 'content_block_stop', index: 0 })); this.textBlockOpen = false; }
        for (const tc of delta.tool_calls) {
          if (tc.function && tc.function.name && tc.index !== undefined) {
            this.toolBlockIdx = tc.index + 1;
            out.push(this.sse('content_block_start', {
              type: 'content_block_start', index: this.toolBlockIdx,
              content_block: { type: 'tool_use', id: tc.id || `toolu_${Date.now()}`, name: tc.function.name, input: {} }
            }));
          }
          if (tc.function && tc.function.arguments) {
            out.push(this.sse('content_block_delta', {
              type: 'content_block_delta', index: this.toolBlockIdx,
              delta: { type: 'input_json_delta', partial_json: tc.function.arguments }
            }));
          }
        }
      }

      // usage (x_groq ou usage direct)
      const u = data.x_groq && data.x_groq.usage ? data.x_groq.usage : data.usage;
      if (u) { if (u.prompt_tokens != null) this.accUsage.prompt_tokens = u.prompt_tokens; if (u.completion_tokens != null) this.accUsage.completion_tokens = u.completion_tokens; }

      // finish_reason → fermeture
      const fr = choice && choice.finish_reason;
      if (fr && !this.finished) {
        if (this.textBlockOpen) { out.push(this.sse('content_block_stop', { type: 'content_block_stop', index: 0 })); this.textBlockOpen = false; }
        if (this.toolBlockIdx >= 0) { out.push(this.sse('content_block_stop', { type: 'content_block_stop', index: this.toolBlockIdx })); this.toolBlockIdx = -1; }
        out.push(this.sse('message_delta', { type: 'message_delta', delta: { stop_reason: openaiFinishToAnthropicStop(fr), stop_sequence: null }, usage: { input_tokens: this.accUsage.prompt_tokens || 0, output_tokens: this.accUsage.completion_tokens || 0 } }));
        out.push(this.sse('message_stop', { type: 'message_stop' }));
        this.finished = true;
      }
    }
    return out.length ? out : null;
  }
}
