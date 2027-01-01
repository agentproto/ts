/**
 * Subscription and account accesses — the plans a person or an organisation
 * signs into, where the provider's own account setting governs training.
 *
 * The reason this file is separate from the API-key one: the same model on the
 * same route carries different terms through an account than through a key,
 * and a launch preview must follow the account the caller actually picked.
 */

import type { DataPolicyEntry } from "../schema.js"

export const ACCOUNT_ENTRIES: readonly DataPolicyEntry[] = [
  {
    id: "claude-consumer",
    match: { route: "anthropic", accessKind: "subscription", tier: "individual" },
    hops: [
      {
        operator: "Anthropic",
        role: "host",
        inferenceRegion: "international, including the United States",
        inferenceRegions: ["global", "us"],
        scope: "general privacy policy",
      },
    ],
    retention: {
      kind: "until-deletion",
      days: 30,
      detail:
        "Saved conversation history is kept until you delete it, then removed from back-end systems within 30 days. With improvement sharing on, a de-identified copy may be kept for up to five years.",
    },
    training: {
      kind: "configurable",
      detail:
        "Governed by the account's model-improvement setting, which applies to Claude Code in this account.",
    },
    conditions:
      "Feedback you send and content you report have their own rules. No fixed retention per CLI call is published.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "claude-code", covers: ["conditions", "training"] },
      { source: "claude-consumer", covers: ["retention", "training"] },
      { source: "claude-privacy", covers: ["region"] },
    ],
  },
  {
    id: "claude-work",
    match: { route: "anthropic", accessKind: "subscription", tier: "organization" },
    hops: [
      {
        operator: "Anthropic",
        role: "host",
        scope: "commercial terms; inference country not published for this account",
      },
    ],
    retention: {
      kind: "until-deletion",
      days: 30,
      detail:
        "Saved conversation history is kept; back-end deletion follows within 30 days of the deletion. Enterprise settings follow the agreement.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "No training by default under commercial terms, outside an explicit agreement or feedback you send.",
    },
    conditions:
      "Enterprise zero-data-retention depends on eligibility and on the exceptions of covered models, including Opus 5.6.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "claude-code", covers: ["conditions", "training"] },
      { source: "claude-commercial", covers: ["retention"] },
      { source: "claude-training", covers: ["training"] },
      { source: "claude-covered", covers: ["conditions", "retention"] },
    ],
  },
  {
    id: "codex-consumer",
    match: { route: "openai", accessKind: "subscription", tier: "individual" },
    hops: [
      {
        operator: "OpenAI",
        role: "host",
        inferenceRegion: "United States and partner countries may apply under the European policy",
        inferenceRegions: ["us", "other"],
        scope: "ChatGPT plan terms",
      },
    ],
    retention: {
      kind: "until-deletion",
      days: 30,
      detail:
        "No fixed retention per CLI call is published. For Codex chats in the app, content is generally removed from systems within 30 days of deletion.",
    },
    training: {
      kind: "configurable",
      detail:
        "Governed by the ChatGPT model-improvement setting. Data attached to feedback you send may be used. The API log retention does not apply to a plan account.",
    },
    conditions:
      "The ChatGPT setting covers Codex on this plan; the API's own monitoring retention is a different access.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "codex-plan", covers: ["conditions", "training"] },
      { source: "openai-training", covers: ["training"] },
      { source: "openai-privacy", covers: ["region"] },
      { source: "codex-chats", covers: ["retention"] },
    ],
  },
  {
    id: "codex-work",
    match: { route: "openai", accessKind: "subscription", tier: "organization" },
    hops: [
      {
        operator: "OpenAI",
        role: "host",
        scope: "workspace terms; inference residency for eligible configurations",
      },
    ],
    retention: {
      kind: "per-setting",
      detail: "Depends on the workspace and the surface; the CLI's standard retention is not published.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "No training by default on business plans, with explicit sharing depending on the plan.",
    },
    conditions:
      "Retention and residency follow the workspace configuration; confirm the effective workspace before relying on a figure.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "codex-plan", covers: ["conditions", "retention", "training"] },
      { source: "openai-training", covers: ["training"] },
      { source: "openai-residency", covers: ["conditions"] },
    ],
  },
  {
    id: "google-antigravity-personal",
    match: { route: "google", accessKind: "subscription", tier: "individual" },
    hops: [
      {
        operator: "Google",
        role: "host",
        scope: "plan privacy documents; inference country not published",
      },
    ],
    retention: {
      kind: "unknown",
      detail: "Not published in the passages read for this plan.",
    },
    training: {
      kind: "unknown",
      detail: "Not established for this plan in the passages read.",
    },
    conditions:
      "An observed Google account does not identify the product or the plan, and Google points to its general policy. Direct consumer access to Gemini CLI was withdrawn in June 2026.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "antigravity", covers: ["conditions"] },
      { source: "gemini-cli", covers: ["conditions"] },
    ],
  },
  {
    id: "google-antigravity-business",
    match: { route: "google", accessKind: "subscription", tier: "organization" },
    hops: [
      {
        operator: "Google",
        role: "host",
        scope: "business offering; inference country not published",
      },
    ],
    retention: {
      kind: "unknown",
      detail: "Not published for this offering in the passages read.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "No training by default on the business offering, where Google states it.",
    },
    conditions:
      "Confirm the effective plan: Google publishes distinct privacy documents per offering.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "antigravity", covers: ["conditions"] },
      { source: "antigravity-plans", covers: ["training"] },
    ],
  },
  {
    id: "mistral-vibe-personal",
    match: { route: "mistral", accessKind: "subscription", tier: "individual" },
    hops: [
      {
        operator: "Mistral AI",
        role: "host",
        inferenceRegion: "European Union by default",
        inferenceRegions: ["eu"],
        storageRegion: "European Union by default",
        storageRegions: ["eu"],
        scope: "default hosting, with feature-specific transfers and a US API endpoint when selected",
      },
    ],
    retention: {
      kind: "days",
      days: 30,
      detail:
        "30 days under the documented standard API regime; the subscription quota's own delay is not published.",
    },
    training: {
      kind: "configurable",
      detail:
        "The Vibe setting is separate from the API preference, and Mistral states the refusal is not enabled by default.",
    },
    conditions:
      "The CLI sends stateless calls and keeps client-side history separately. Vibe Work is out of scope of this entry.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "mistral-vibe", covers: ["conditions"] },
      { source: "mistral-plans", covers: ["conditions"] },
      { source: "mistral-hosting", covers: ["region"] },
      { source: "mistral-privacy", covers: ["retention"] },
      { source: "mistral-opt", covers: ["training"] },
      { source: "mistral-zdr", covers: ["retention"] },
      { source: "mistral-consumer-eu", covers: ["training"] },
    ],
  },
  {
    id: "mistral-vibe-work",
    match: { route: "mistral", accessKind: "subscription", tier: "organization" },
    hops: [
      {
        operator: "Mistral AI",
        role: "host",
        inferenceRegion: "European Union by default",
        storageRegion: "European Union by default",
        scope: "default hosting, with feature-specific transfers and a US API endpoint when selected",
      },
    ],
    retention: {
      kind: "unknown",
      detail: "The subscription quota's own delay is not published in the passages read.",
    },
    training: {
      kind: "configurable",
      detail:
        "Enterprise disables training by default, with an administrator opt-in. That default is not established for the Team plan.",
    },
    conditions:
      "Past the quota, identify the route actually billed: it may not be the subscription rail this entry describes.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "mistral-vibe", covers: ["conditions"] },
      { source: "mistral-plans", covers: ["conditions"] },
      { source: "mistral-hosting", covers: ["region"] },
      { source: "mistral-opt", covers: ["training"] },
      { source: "mistral-zdr", covers: ["retention"] },
    ],
  },
  {
    id: "copilot-individual",
    match: { route: "github-copilot", accessKind: "subscription", tier: "individual" },
    hops: [
      {
        operator: "GitHub",
        role: "relay",
        hostChosenAtCall: true,
        scope: "per provider, model and plan",
      },
    ],
    retention: {
      kind: "unknown",
      detail: "Not published per model in the passages read.",
    },
    training: {
      kind: "configurable",
      detail: "GitHub may use individual interactions since April 2026; the account policy toggles it.",
    },
    conditions:
      "The retention of another Copilot surface does not carry over to the CLI. Hosting and retention are read model by model.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "copilot", covers: ["conditions", "retention"] },
      { source: "copilot-toggle", covers: ["training"] },
    ],
  },
  {
    id: "copilot-business",
    match: { route: "github-copilot", accessKind: "subscription", tier: "organization" },
    hops: [
      {
        operator: "GitHub",
        role: "relay",
        hostChosenAtCall: true,
        scope: "per provider, model and plan",
      },
    ],
    retention: {
      kind: "unknown",
      detail: "Not published per model in the passages read.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "No training without the customer's authorisation on business plans.",
    },
    conditions:
      "Hosting and retention are read model by model; the business plan does not state one figure for the whole CLI.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "copilot", covers: ["conditions", "retention"] },
      { source: "copilot-toggle", covers: ["training"] },
    ],
  },
  {
    id: "grok-build-account",
    match: { route: "xai", accessKind: "subscription", tier: "individual" },
    hops: [
      { operator: "xAI", role: "host", scope: "Grok Build TUI plan; inference country not published" },
    ],
    retention: {
      kind: "per-setting",
      detail:
        "Code and traces are not retained under zero-data-retention; code retention can be disabled separately. The TUI's standard duration is not published in the passages read.",
    },
    training: {
      kind: "configurable",
      detail: "The TUI exposes a setting that allows improvement use.",
    },
    conditions:
      "Build Web rules and the API rules are distinct from this TUI access; a local OAuth sign-in was not confirmed.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "grok-build", covers: ["conditions"] },
      { source: "xai-api", covers: ["retention", "training"] },
    ],
  },
  {
    id: "nous-portal-paid",
    match: { route: "nous-portal", accessKind: "subscription", tier: "paid" },
    hops: [
      {
        operator: "Nous Research",
        role: "relay",
        hostChosenAtCall: true,
        scope: "country per hosting provider; the global route publishes no single country",
      },
    ],
    retention: {
      kind: "per-setting",
      detail:
        "No numeric duration outside privacy mode is published. Privacy mode limits storage at Nous, with operational and security exceptions, and hosting providers keep their own.",
    },
    training: {
      kind: "configurable",
      detail: "Governed by the portal's privacy mode.",
    },
    conditions:
      "The setting acts at Nous. Team rules can filter hosting providers. A connected ChatGPT account adds its own route for the calls it serves.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "nous-privacy", covers: ["region", "retention", "training"] },
      { source: "nous-team", covers: ["conditions"] },
      { source: "nous-plans", covers: ["conditions"] },
      { source: "nous-chatgpt", covers: ["conditions"] },
    ],
  },
  {
    id: "nous-portal-free",
    match: { route: "nous-portal", accessKind: "subscription", tier: "free" },
    hops: [
      {
        operator: "Nous Research",
        role: "relay",
        hostChosenAtCall: true,
        scope: "country per hosting provider; the global route publishes no single country",
      },
    ],
    retention: {
      kind: "unknown",
      detail: "The free plan's own retention is not published in the pages read.",
    },
    training: {
      kind: "configurable",
      detail: "Governed by the portal's privacy mode at Nous.",
    },
    conditions:
      "The free plan announces a subset of models; the upstream training policy must be checked endpoint by endpoint.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [
      { source: "nous-privacy", covers: ["region", "training"] },
      { source: "nous-plans", covers: ["conditions"] },
    ],
  },
  {
    id: "opencode-go",
    match: { route: "opencode-go", accessKind: "subscription" },
    hops: [
      {
        operator: "OpenCode",
        role: "relay",
        hostChosenAtCall: true,
        inferenceRegion: "Europe and the United States by default, global per model and setting",
        inferenceRegions: ["eu", "us", "global"],
        scope: "LongCat 2.5 is announced in China",
      },
    ],
    retention: {
      kind: "per-setting",
      detail:
        "Per model: GLM, Kimi and MiniMax at 0 days, Haiku, GPT and Grok at 30 days, Gemini at 55 days.",
    },
    training: {
      kind: "configurable",
      detail:
        "Paying endpoints that train are blocked by default; the Go table and its exceptions, contributor models included, decide.",
    },
    conditions:
      "Read the per-model table before quoting a duration: the subscription does not impose one figure across models.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "go", covers: ["region", "retention", "training"] },
      { source: "opencode-privacy", covers: ["conditions"] },
    ],
  },
]
