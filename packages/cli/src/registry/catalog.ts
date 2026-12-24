/**
 * Bundled catalog of known installable items.
 *
 * Used by `agentproto install` (no-arg interactive mode) to populate the
 * type → slug picker without any network calls or adapter resolution.
 *
 * The catalog is intentionally static: it's the "known good" list shipped
 * with this CLI version. Adapters discovered in node_modules at runtime
 * (via `listInstalledAdapters`) may exceed this list — the catalog is a
 * first-run UX affordance, not a complete registry.
 */

import type { AdapterCatalogEntry } from "@agentproto/provider-kit"

export type CatalogEntryType = "agent-cli" | "pack" | "mcp"

/**
 * Agent-CLI catalog entry. Extends the kit's `AdapterCatalogEntry` with the
 * family-specific `type` discriminator so entries can be filtered by kind
 * without resolving the package.
 */
export interface CatalogEntry extends AdapterCatalogEntry {
  type: CatalogEntryType
  /** The pieces `hint` is joined from — same source, see {@link traitsHint}. */
  traits?: readonly string[]
}

/** Separator between the pieces of a catalog hint. */
export const TRAIT_SEPARATOR = " · "

/**
 * One source for a static catalog hint and its structured pieces: `hint` is
 * always `traits.join(" · ")`, so the two cannot drift apart.
 */
export function traitsHint(...traits: string[]): { hint: string; traits: string[] } {
  return { hint: traits.join(TRAIT_SEPARATOR), traits }
}

// Re-export the kit type so consumers can use the canonical name.
export type { AdapterCatalogEntry }

export const CATALOG: readonly CatalogEntry[] = [
  // ── Agent CLIs ────────────────────────────────────────────────────────
  {
    type: "agent-cli",
    slug: "claude-code",
    name: "Claude Code",
    description:
      "Anthropic's Claude Code via @agentclientprotocol/claude-agent-acp ACP wrapper.",
    packageName: "@agentproto/adapter-claude-code",
    ...traitsHint("anthropic", "ACP", "resumable"),
  },
  {
    type: "agent-cli",
    slug: "claude-code-cloud",
    name: "Claude Code (cloud)",
    description:
      "AIP-66 managed cloud agent: Anthropic hosts the machine and the " +
      "harness; this adapter relays `claude --cloud` / `claude -p --cloud` " +
      "and the Claude Code sessions API behind ACP. Refuses the AIP-66 §4 " +
      "spawn fields; re-attaches via the persisted vendor session id.",
    packageName: "@agentproto/adapter-claude-code-cloud",
    ...traitsHint("anthropic", "AIP-66 cloud", "resumable"),
  },
  {
    type: "agent-cli",
    slug: "opencode",
    name: "OpenCode",
    description:
      "sst/opencode with first-party ACP mode. Multi-provider: Anthropic, OpenAI, OpenRouter, Groq.",
    packageName: "@agentproto/adapter-opencode",
    ...traitsHint("multi-provider", "ACP", "resumable"),
  },
  {
    type: "agent-cli",
    slug: "mastracode",
    name: "Mastra Code",
    description:
      "Mastra Code terminal coding agent via its documented headless CLI. Current CLI does not expose ACP.",
    packageName: "@agentproto/adapter-mastracode",
    ...traitsHint("mastra", "headless", "multi-provider"),
  },
  {
    type: "agent-cli",
    slug: "mastracode-inprocess",
    name: "Mastra Code (in-process)",
    description:
      "Mastra Code driven in-process via its SDK (createMastraCode + runMC) — no " +
      "subprocess spawn, no npx cold-start. Same underlying agent as `mastracode`.",
    packageName: "@agentproto/adapter-mastracode-inprocess",
    ...traitsHint("mastra", "in-process", "resumable"),
  },
  {
    type: "agent-cli",
    slug: "antigravity",
    name: "Google Antigravity",
    description:
      "Google Antigravity's CLI (`agy acp`) — a multi-model coding agent " +
      "(Gemini 3.x, Claude, GPT-OSS) driven over the Agent Client Protocol.",
    packageName: "@agentproto/adapter-antigravity",
    ...traitsHint("google", "acp", "multi-model"),
  },
  {
    type: "agent-cli",
    slug: "pi",
    name: "Pi",
    description:
      "earendil-works/pi — MIT headless TypeScript coding agent, driven over pi's " +
      "persistent JSON-over-stdio RPC mode (`pi --mode rpc`). No ACP, no MCP: pi runs " +
      "only its own built-in file/shell tools.",
    packageName: "@agentproto/adapter-pi",
    ...traitsHint("multi-provider", "rpc", "no-mcp"),
  },
  {
    type: "agent-cli",
    slug: "codex",
    name: "Codex",
    description:
      "OpenAI Codex coding agent via the maintained @agentclientprotocol/codex-acp ACP wrapper.",
    packageName: "@agentproto/adapter-codex",
    ...traitsHint("openai", "ACP", "resumable"),
  },
  {
    type: "agent-cli",
    slug: "grok-cli",
    name: "Grok",
    description:
      "xAI's official Grok Build CLI in ACP mode (`grok agent stdio`). Native billing-auth: \"use my existing Grok login\".",
    packageName: "@agentproto/adapter-grok-cli",
    ...traitsHint("xai", "ACP", "resumable"),
  },
  {
    type: "agent-cli",
    slug: "copilot-cli",
    name: "GitHub Copilot",
    description:
      "GitHub's official Copilot CLI in ACP mode (`copilot --acp --stdio`). " +
      "Public github.com and GitHub Enterprise (GH_HOST).",
    packageName: "@agentproto/adapter-copilot-cli",
    ...traitsHint("github", "ACP", "resumable"),
  },
  {
    type: "agent-cli",
    slug: "hermes",
    name: "Hermes",
    description:
      "Nous Research Hermes agent with skills, sandboxes, and memory plugin surface.",
    packageName: "@agentproto/adapter-hermes",
    ...traitsHint("nous", "ACP", "sub-agents"),
  },
  {
    type: "agent-cli",
    slug: "mastra-agent",
    name: "Mastra Agent",
    description:
      "First-party agentproto agent — an AIP-42 AGENT.md run as a live Mastra agent behind an ACP server. No external CLI: our own loop, our own models.",
    packageName: "@agentproto/adapter-mastra-agent",
    ...traitsHint("first-party", "ACP", "mastra"),
  },
  {
    type: "agent-cli",
    slug: "mastra-controller",
    name: "Mastra AgentController",
    description:
      "A Mastra AgentController built in-process from a mastra.agent-controller/v1 manifest " +
      "(the `manifest` option): modes with plan to execute transitions, subagents, permissions. " +
      "Tool approvals, questions and plan approvals surface as agent prompts.",
    packageName: "@agentproto/adapter-mastra-controller",
    ...traitsHint("mastra", "in-process", "modes"),
  },
  {
    type: "agent-cli",
    slug: "openclaw",
    name: "OpenClaw",
    description:
      "OpenClaw coding-agent platform with native ACP bridge and plugin surface.",
    packageName: "@agentproto/adapter-openclaw",
    ...traitsHint("gateway", "ACP", "plugins"),
  },
  {
    type: "agent-cli",
    slug: "claude-sdk",
    name: "Claude (SDK)",
    description:
      "First-party agentproto adapter — Claude Code's agent harness run as a library via the Claude Agent SDK's headless query(), behind an ACP server. Clean model pinning, native usage, custom base_url.",
    packageName: "@agentproto/adapter-claude-sdk",
    ...traitsHint("anthropic", "first-party", "ACP", "resumable"),
  },
  {
    type: "agent-cli",
    slug: "jcode",
    name: "jcode",
    description:
      "1jehuang/jcode — RAM-efficient Rust coding agent with semantic memory and multi-agent swarm. " +
      "Multi-provider (Claude, OpenAI, Gemini, OpenRouter, DeepSeek, Groq, Mistral, Ollama). Print/headless arm.",
    packageName: "@agentproto/adapter-jcode",
    ...traitsHint("rust", "headless", "multi-provider", "swarm"),
  },
] as const

/** Filter the catalog by entry type. */
export function catalogByType(type: CatalogEntryType): CatalogEntry[] {
  return CATALOG.filter((e) => e.type === type) as CatalogEntry[]
}
