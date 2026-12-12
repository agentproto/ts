import { matchesPattern } from './packs.js';
import { asJsonObject, toolName, type JsonObject } from './wire.js';

// Limite max d'outils par provider (au-delà, Groq renvoie 400 "maximum number of items is 128").
// Les providers non listés sont illimités. Le CLI `claude` charge sa config MCP globale
// (~/.claude + .mcp.json + skills) → dépasse souvent 128 outils → on tronque côté proxy.
const PROVIDER_MAX_TOOLS: Record<string, number> = {
  groq: 128,
  xai: 200
};

// Options bag for trimTools — avoids tracking 7 ordered positional arguments.
export interface ToolTrimOptions {
  provider: string;
  queryTools: string | null;
  queryNoTools: string | null;
  headerTools: string | null;
  headerNoTools: string | null;
  headerExcludeTools: string | null;
  /** Pack-level exclude patterns (pack.toolsExclude) — applied last. */
  packToolsExclude?: string[];
  /** Pack-level allow patterns (pack.toolsAllow) — applied last. */
  packToolsAllow?: string[];
}

// Trimme/strip les outils du payload selon :
//  - queryTools ("a,b,c") : allow-list explicite (garde uniquement ces outils, par nom).
//  - queryNoTools ("1") : strip TOUS les outils (+ tool_choice) → mode "lean".
//  - headers X-Proxy-Tools (allow-list) et X-Proxy-No-Tools (strip total)
//  - sinon : tronque au cap du provider si dépassé.
// `toolName` extrait le nom d'un outil quelle que soit sa forme (Anthropic: .name ;
// OpenAI function: .function.name). Doit tourner AVANT la transformation de forme
// propre à chaque provider (ZAI/Groq mappent input_schema → function.parameters).
export function trimTools(payload: JsonObject | null | undefined, opts: ToolTrimOptions): void {
  const { provider, queryTools, queryNoTools, headerTools, headerNoTools, headerExcludeTools, packToolsExclude, packToolsAllow } = opts;
  if (!payload || !Array.isArray(payload.tools) || payload.tools.length === 0) return;
  let tools: unknown[] = payload.tools;
  const dropTools = (): void => { delete payload.tools; delete payload.tool_choice; };

  // 1. Strip total demandé explicite (?notools=1 ou ?tools=none ou header X-Proxy-No-Tools: 1)
  if (queryNoTools === '1' || queryTools === 'none' || headerNoTools === '1') {
    console.log(`[Proxy][tools] strip total (${tools.length} outils supprimés)`);
    dropTools();
    return;
  }

  // 2. Allow-list explicite (?tools=Bash,Read,Write ou header X-Proxy-Tools: Bash,Read,Write)
  //    Supporte les wildcards : "agentproto_*" garde tous les outils dont le nom commence par "agentproto_".
  const allowList = headerTools || queryTools;
  if (allowList) {
    const patterns = allowList.split(',').map(s => s.trim()).filter(Boolean);
    const before = tools.length;
    tools = payload.tools = tools.filter((t) => patterns.some(p => matchesPattern(toolNameString(t), p)));
    console.log(`[Proxy][tools] allow-list {${patterns.join(',')}} → ${before}→${tools.length}`);
    if (tools.length === 0) dropTools();
    return;
  }

  // 2b. Exclude-list via header X-Proxy-Exclude-Tools (strip certains outils, garde le reste)
  if (headerExcludeTools) {
    const patterns = headerExcludeTools.split(',').map((s: string) => s.trim()).filter(Boolean);
    const before = tools.length;
    tools = payload.tools = tools.filter((t) => !patterns.some((p: string) => matchesPattern(toolNameString(t), p)));
    console.log(`[Proxy][tools] exclude-list {${patterns.join(',')}} → ${before}→${tools.length}`);
    if (tools.length === 0) dropTools();
    return;
  }

  // 2c. Filtres déclarés au niveau du pack (toolsExclude / toolsAllow dans le
  // pack, typically packs.local.json) — s'appliquent à TOUTE requête routée via
  // ce pack, après les overrides explicites du client (headers/query ci-dessus).
  // Cas d'usage : un client type Claude Desktop envoie des centaines de
  // définitions d'outils que le prefill upstream paie à chaque tour ; le pack
  // rogne sans que le client ait à changer.
  if (packToolsExclude && packToolsExclude.length > 0) {
    const before = tools.length;
    tools = payload.tools = tools.filter((t) => !packToolsExclude.some((p) => matchesPattern(toolNameString(t), p)));
    console.log(`[Proxy][tools] pack exclude-list {${packToolsExclude.join(',')}} → ${before}→${tools.length}`);
  } else if (packToolsAllow && packToolsAllow.length > 0) {
    const before = tools.length;
    tools = payload.tools = tools.filter((t) => packToolsAllow.some((p) => matchesPattern(toolNameString(t), p)));
    console.log(`[Proxy][tools] pack allow-list {${packToolsAllow.join(',')}} → ${before}→${tools.length}`);
  }
  if (tools.length === 0) {
    dropTools();
    return;
  }

  // 3. Troncation au cap du provider (?tools absent)
  const cap = PROVIDER_MAX_TOOLS[provider];
  if (cap && tools.length > cap) {
    const before = tools.length;
    tools = payload.tools = tools.slice(0, cap);
    console.log(`[Proxy][tools] troncation cap ${cap} pour ${provider} → ${before}→${tools.length}`);
  }
}

/** A tool's name for pattern matching; a missing or non-string name matches as ''. */
function toolNameString(tool: unknown): string {
  const name = toolName(tool);
  return typeof name === 'string' ? name : '';
}

/**
 * Rewrite Anthropic tool definitions (`{name, description, input_schema}`) to
 * the OpenAI function shape, in place, for an OpenAI-compatible upstream.
 * Entries without an `input_schema` (already OpenAI-shaped) pass through.
 */
export function anthropicToolsToOpenAI(payload: JsonObject): void {
  if (!payload.tools || !Array.isArray(payload.tools)) return;
  payload.tools = payload.tools.map((t: unknown) => {
    const tool = asJsonObject(t);
    if (tool?.input_schema) {
      return {
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.input_schema
        }
      };
    }
    return t;
  });
}
