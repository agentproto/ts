/**
 * The public sources behind every data-policy entry.
 *
 * One record per passage that was actually read, keyed by a stable id the
 * entries cite. Keep this list to what entries use: a source nothing cites is
 * a lead, not evidence, and it belongs in the research notes rather than in a
 * versioned registry.
 *
 * `readAt` is the day the passage was read; `status: "partial"` marks a page
 * only fragments of which were reachable, and then `checkedAt` is required.
 */

import type { DataPolicySource } from "./schema.js"

export const DATA_POLICY_SOURCES: Readonly<Record<string, DataPolicySource>> = {
  // ── Anthropic ────────────────────────────────────────────────────────────
  "claude-code": {
    url: "https://code.claude.com/docs/en/data-usage",
    section: "Data policies",
    readAt: "2027-01-01",
    status: "read",
  },
  "claude-consumer": {
    url: "https://privacy.claude.com/en/articles/10023548-how-long-do-you-store-my-data",
    section: "Retention and model improvement",
    readAt: "2027-01-01",
    status: "read",
  },
  "claude-privacy": {
    url: "https://www.anthropic.com/legal/privacy",
    section: "§5 Data transfers",
    readAt: "2027-01-01",
    status: "read",
  },
  "claude-commercial": {
    url: "https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data",
    section: "Standard retention timeframe",
    readAt: "2027-01-01",
    status: "read",
  },
  "claude-training": {
    url: "https://privacy.claude.com/en/articles/7996868-is-my-data-used-for-model-training",
    section: "Commercial customers",
    readAt: "2027-01-01",
    status: "read",
  },
  "claude-geo": {
    url: "https://platform.claude.com/docs/en/manage-claude/data-residency",
    section: "Workspace and inference geography",
    readAt: "2027-01-01",
    status: "read",
  },
  "claude-covered": {
    url: "https://privacy.claude.com/en/articles/15425996-data-retention-practices-for-covered-models",
    section: "Covered models",
    readAt: "2027-01-01",
    status: "read",
  },

  // ── OpenAI ───────────────────────────────────────────────────────────────
  "codex-plan": {
    url: "https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan",
    section: "Terms and data use",
    readAt: "2027-01-01",
    status: "read",
  },
  "openai-training": {
    url: "https://help.openai.com/en/articles/5722486-how-your-data-is-used-to-improve-model-performance",
    section: "Individuals and business",
    readAt: "2027-01-01",
    status: "read",
  },
  "openai-privacy": {
    url: "https://openai.com/policies/eu-privacy-policy/",
    section: "§4, §10",
    readAt: "2027-01-01",
    status: "read",
  },
  "codex-chats": {
    url: "https://help.openai.com/en/articles/20001333-archiving-and-deleting-codex-chats-in-the-chatgpt-app",
    section: "Retention overview and deletion in the app",
    readAt: "2027-01-01",
    status: "read",
  },
  "openai-api": {
    url: "https://developers.openai.com/api/docs/guides/your-data",
    section: "Abuse monitoring, application state",
    readAt: "2027-01-01",
    status: "read",
  },
  "openai-api-region": {
    url: "https://developers.openai.com/api/docs/guides/data-residency",
    section: "Regional processing by model and endpoint",
    readAt: "2027-01-01",
    status: "read",
  },
  "openai-residency": {
    url: "https://help.openai.com/en/articles/9903489-data-residency-and-inference-residency-for-chatgpt",
    section: "Eligible workspace and inference",
    readAt: "2027-01-01",
    status: "read",
  },

  // ── Google ───────────────────────────────────────────────────────────────
  "google-api": {
    url: "https://aistudio.google.com/docs/terms",
    section: "Paid and unpaid data use",
    readAt: "2027-01-01",
    status: "read",
  },
  "google-logs": {
    url: "https://aistudio.google.com/docs/usage-policies",
    section: "Abuse monitoring",
    readAt: "2027-01-01",
    status: "read",
  },
  antigravity: {
    url: "https://antigravity.google/privacy/",
    section: "Privacy policies by plan",
    readAt: "2027-01-01",
    status: "read",
  },
  "antigravity-plans": {
    url: "https://antigravity.google/",
    section: "Plans and training",
    readAt: "2027-01-01",
    status: "read",
  },
  "gemini-cli": {
    url: "https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals",
    section: "Deprecation of consumer login",
    readAt: "2027-01-01",
    status: "read",
  },

  // ── Mistral ──────────────────────────────────────────────────────────────
  "mistral-hosting": {
    url: "https://help.mistral.ai/en/articles/347629-where-do-you-store-my-data-or-my-organization-s-data",
    section: "Default EU hosting and feature-specific transfers",
    readAt: "2027-01-01",
    status: "read",
  },
  "mistral-opt": {
    url: "https://help.mistral.ai/en/articles/455207-can-i-opt-out-of-my-input-or-output-data-being-used-for-training",
    section: "Vibe and API settings",
    readAt: "2027-01-01",
    status: "read",
  },
  "mistral-privacy": {
    url: "https://legal.mistral.ai/terms/privacy-policy/",
    section: "Retention of API data",
    readAt: "2027-01-01",
    status: "read",
  },
  "mistral-zdr": {
    url: "https://help.mistral.ai/en/articles/347612-can-i-activate-zero-data-retention-zdr",
    section: "Vibe CLI and stateless API",
    readAt: "2027-01-01",
    status: "read",
  },
  "mistral-terms": {
    url: "https://legal.mistral.ai/documents/Commercial%20Terms%20of%20Service.pdf#page=5",
    section: "Training exceptions",
    readAt: "2027-01-01",
    status: "read",
  },
  "mistral-vibe": {
    url: "https://docs.mistral.ai/vibe/code/cli/api-keys-profiles",
    section: "Sign-in, API keys, endpoint and overage",
    readAt: "2027-01-01",
    status: "read",
  },
  "mistral-plans": {
    url: "https://docs.mistral.ai/admin/billing-usage/subscriptions",
    section: "Free and paid plans",
    readAt: "2027-01-01",
    status: "read",
  },
  "mistral-consumer-eu": {
    url: "https://legal.mistral.ai/terms/eu-consumers-terms-of-service/",
    section: "Feedback and how we use your data",
    readAt: "2027-01-01",
    status: "read",
  },

  // ── Routers ──────────────────────────────────────────────────────────────
  "openrouter-collection": {
    url: "https://openrouter.ai/docs/guides/privacy/data-collection",
    section: "Within OpenRouter",
    readAt: "2027-01-01",
    status: "read",
  },
  "openrouter-logging": {
    url: "https://openrouter.ai/docs/guides/privacy/provider-logging",
    section: "Provider policies, paid and free settings",
    readAt: "2027-01-01",
    status: "read",
  },
  "openrouter-region": {
    url: "https://openrouter.ai/docs/guides/features/in-region-routing",
    section: "Regional payload boundaries, BYOK",
    readAt: "2027-01-01",
    status: "read",
  },
  "openrouter-zdr": {
    url: "https://openrouter.ai/docs/guides/features/zdr",
    section: "Endpoint policy and exceptions",
    readAt: "2027-01-01",
    status: "read",
  },
  requesty: {
    url: "https://www.requesty.ai/terms",
    section: "§5.9, §6",
    readAt: "2027-01-01",
    status: "read",
  },
  "requesty-region": {
    url: "https://www.requesty.ai/guides/eu-ai-data-residency-sovereign-ai",
    section: "Serving region",
    readAt: "2027-01-01",
    status: "read",
  },
  "requesty-dpa": {
    url: "https://www.requesty.ai/dpa",
    section: "Retention and EU ingress",
    readAt: "2027-01-01",
    status: "read",
  },
  hf: {
    url: "https://huggingface.co/docs/inference-providers/security",
    section: "Data security and privacy",
    readAt: "2027-01-01",
    status: "read",
  },
  "hf-chain": {
    url: "https://huggingface.co/docs/inference-providers/en/providers",
    section: "Language models and provider directory",
    readAt: "2027-01-01",
    status: "read",
  },

  // ── OpenCode ─────────────────────────────────────────────────────────────
  zen: {
    url: "https://opencode.ai/docs/console/models/",
    section: "Free models, privacy",
    readAt: "2027-01-01",
    status: "read",
  },
  go: {
    url: "https://opencode.ai/docs/console/go/",
    section: "Restricted models, privacy",
    readAt: "2027-01-01",
    status: "read",
  },
  "opencode-cli": {
    url: "https://opencode.ai/docs/cli/providers/",
    section: "Providers and credentials",
    readAt: "2027-01-01",
    status: "read",
  },
  "opencode-privacy": {
    url: "https://opencode.ai/legal/privacy-policy",
    section: "Privacy policy",
    readAt: "2027-01-01",
    status: "read",
  },

  // ── Direct providers ─────────────────────────────────────────────────────
  nebius: {
    url: "https://nebius.com/services/token-factory/inference-service",
    section: "Service security and data locality",
    readAt: "2027-01-01",
    status: "read",
  },
  "nebius-regions": {
    url: "https://nebius.com/newsroom/nebius-launches-nebius-token-factory-to-deliver-production-ai-inference-at-scale",
    section: "Zero-retention inference",
    readAt: "2027-01-01",
    status: "read",
  },
  "nebius-logs": {
    url: "https://nebius.com/blog/posts/token-factory-2026",
    section: "Data Lab",
    readAt: "2027-01-01",
    status: "read",
  },
  "xai-api": {
    url: "https://docs.grok.com/developers/faq/security",
    section: "API request data, ZDR",
    readAt: "2027-01-01",
    status: "read",
  },
  "grok-build": {
    url: "https://docs.grok.com/build/overview",
    section: "Sign-in methods",
    readAt: "2027-01-01",
    status: "read",
  },
  moonshot: {
    url: "https://platform.kimi.ai/docs/agreement/userprivacy",
    section: "Model training and optimisation, retention",
    readAt: "2027-01-01",
    status: "read",
  },
  "moonshot-terms": {
    url: "https://platform.kimi.ai/docs/agreement/modeluse",
    section: "Kimi OpenPlatform terms",
    readAt: "2027-01-01",
    status: "read",
  },
  minimax: {
    url: "https://platform.minimax.io/protocol/privacy-policy",
    section: "Open Platform privacy policy",
    readAt: "2027-01-01",
    checkedAt: "2027-01-01",
    status: "partial",
  },
  "minimax-terms": {
    url: "https://platform.minimax.io/protocol/terms-of-service",
    section: "Open Platform terms",
    readAt: "2027-01-01",
    status: "read",
  },
  groq: {
    url: "https://console.groq.com/docs/your-data",
    section: "Retention and storage region",
    readAt: "2027-01-01",
    status: "read",
  },
  "groq-current": {
    url: "https://console.groq.com/docs/legal/services-agreement",
    section: "AI model services and customer data",
    readAt: "2027-01-01",
    status: "read",
  },
  "command-code": {
    url: "https://commandcode.ai/privacy",
    section: "Retention of data, subprocessors",
    readAt: "2027-01-01",
    status: "read",
  },
  "command-zdr": {
    url: "https://commandcode.ai/docs/resources/zdr",
    section: "Upstream enforcement",
    readAt: "2027-01-01",
    status: "read",
  },
  copilot: {
    url: "https://docs.github.com/en/copilot/reference/ai-models/model-hosting",
    section: "Model-specific hosting and retention",
    readAt: "2027-01-01",
    status: "read",
  },
  "copilot-toggle": {
    url: "https://docs.github.com/en/copilot/how-tos/manage-your-account/manage-policies",
    section: "Individual training preference",
    readAt: "2027-01-01",
    status: "read",
  },
  "nous-privacy": {
    url: "https://portal.nousresearch.com/privacy",
    section: "Privacy mode and third parties",
    readAt: "2027-01-01",
    status: "read",
  },
  "nous-team": {
    url: "https://portal.nousresearch.com/docs/security-privacy-and-data-handling",
    section: "Team policies",
    readAt: "2027-01-01",
    status: "read",
  },
  "nous-plans": {
    url: "https://portal.nousresearch.com/",
    section: "Free and paid plans",
    readAt: "2027-01-01",
    status: "read",
  },
  "nous-chatgpt": {
    url: "https://portal.nousresearch.com/help/chatgpt-plan-sharing",
    section: "ChatGPT plan sharing",
    readAt: "2027-01-01",
    status: "read",
  },

  // ── On-device ────────────────────────────────────────────────────────────
  ollama: {
    url: "https://docs.ollama.com/faq",
    section: "Local-only mode",
    readAt: "2027-01-01",
    status: "read",
  },
  "lm-studio": {
    url: "https://lmstudio.ai/docs/app/offline",
    section: "Offline operation",
    readAt: "2027-01-01",
    status: "read",
  },
  "llama-cpp": {
    url: "https://github.com/ggml-org/llama.cpp/tree/master/tools/server",
    section: "Local inference server",
    readAt: "2027-01-01",
    status: "read",
  },
}
