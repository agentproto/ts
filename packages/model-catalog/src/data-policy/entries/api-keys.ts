/**
 * Direct API-key accesses — a key billed to an account or a project, where the
 * provider's published API terms govern instead of a consumer plan setting.
 *
 * A key is not a lesser account: several entries here state harder guarantees
 * than the subscription equivalent of the same model (no training by default,
 * a fixed retention), which is exactly what a launch preview has to show.
 */

import type { DataPolicyEntry } from "../schema.js"

export const API_KEY_ENTRIES: readonly DataPolicyEntry[] = [
  {
    id: "anthropic-direct",
    match: { route: "anthropic", accessKind: "api-key" },
    hops: [
      {
        operator: "Anthropic",
        role: "host",
        inferenceRegion: "global or United States, depending on the request and the workspace",
        inferenceRegions: ["global", "us"],
        scope: "per workspace geography setting",
      },
    ],
    retention: {
      kind: "days",
      days: 30,
      detail:
        "30 days for inputs and outputs under the standard rule. Zero-data-retention is available on agreement and within an eligible scope.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "No training by default outside explicit sharing and feedback you send.",
    },
    conditions:
      "Persistent features and covered models, including Opus 5.6, carry their own retention rules.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "claude-commercial", covers: ["retention"] },
      { source: "claude-training", covers: ["training"] },
      { source: "claude-geo", covers: ["region"] },
      { source: "claude-covered", covers: ["conditions", "retention"] },
    ],
  },
  {
    id: "openai-direct",
    match: { route: "openai", accessKind: "api-key" },
    hops: [
      {
        operator: "OpenAI",
        role: "host",
        inferenceRegion:
          "per project and endpoint, including the United States and Europe (EEA and Switzerland) on supported models",
        inferenceRegions: ["us", "eu", "ch"],
        scope: "regional processing options; the local route's region was not verified",
      },
    ],
    retention: {
      kind: "days",
      days: 30,
      detail:
        "Up to 30 days for abuse-monitoring logs by default; application state depends on the endpoint, and stored Responses are kept at least 30 days by default.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "No training by default; explicit sharing is possible.",
    },
    conditions:
      "Zero-data-retention or modified monitoring is available on approval, depending on endpoint and model.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "openai-api", covers: ["conditions", "retention", "training"] },
      { source: "openai-api-region", covers: ["region"] },
    ],
  },
  {
    id: "google-api-paid",
    match: { route: "google", accessKind: "api-key", tier: "paid" },
    hops: [
      {
        operator: "Google",
        role: "host",
        inferenceRegion:
          "no inference region guaranteed by the terms; caches and monitoring data sit where Google or its agents operate",
        inferenceRegions: ["global"],
        scope: "paid services terms",
      },
    ],
    retention: {
      kind: "days",
      days: 55,
      detail: "55 days for abuse monitoring.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "No product improvement on inputs and outputs under the paid services terms.",
    },
    conditions: "Voluntary sharing is a separate setting and must be checked on its own.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "google-api", covers: ["conditions", "region", "training"] },
      { source: "google-logs", covers: ["retention"] },
    ],
  },
  {
    id: "google-api-free",
    match: { route: "google", accessKind: "api-key", tier: "free" },
    hops: [
      {
        operator: "Google",
        role: "host",
        scope: "unpaid quota; inference region not published",
      },
    ],
    retention: {
      kind: "days",
      days: 55,
      detail:
        "55 days for abuse monitoring; the time data is kept for improvement is not published.",
    },
    training: {
      kind: "yes",
      byDefault: "yes",
      detail:
        "Google may use the content to improve its products, with human review possible. In the EEA, the United Kingdom and Switzerland the paid services rules apply instead.",
    },
    conditions:
      "The free quota is a distinct regime, not a discount: show this entry only when the key really bills the unpaid quota.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [
      { source: "google-api", covers: ["conditions", "region", "training"] },
      { source: "google-logs", covers: ["retention"] },
    ],
  },
  {
    id: "google-api-free-eee",
    match: { route: "google", accessKind: "api-key", tier: "free", region: "eee" },
    hops: [
      {
        operator: "Google",
        role: "host",
        inferenceRegion:
          "no inference region guaranteed; caches and monitoring data sit where Google or its agents operate",
        inferenceRegions: ["global"],
        scope: "territorial exception to the unpaid quota terms",
      },
    ],
    retention: {
      kind: "days",
      days: 55,
      detail: "55 days for abuse monitoring.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "The territorial exception applies the paid services rules for data processing.",
    },
    conditions:
      "Confirm the route's and the service's eligibility before showing this variant; it is a region-scoped exception.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [
      { source: "google-api", covers: ["conditions", "region", "training"] },
      { source: "google-logs", covers: ["retention"] },
    ],
  },
  {
    id: "mistral-api",
    match: { route: "mistral", accessKind: "api-key", tier: "paid" },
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
        "30 rolling days on the standard API. Zero-data-retention can be enabled for eligible stateless calls.",
    },
    training: {
      kind: "configurable",
      detail:
        "The API preference is distinct from the Vibe setting and is not a refusal by default.",
    },
    conditions:
      "Labs and Preview models are covered by commercial terms that allow training despite the other products' preferences and their zero-data-retention.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "mistral-vibe", covers: ["conditions"] },
      { source: "mistral-hosting", covers: ["region"] },
      { source: "mistral-privacy", covers: ["retention"] },
      { source: "mistral-opt", covers: ["training"] },
      { source: "mistral-zdr", covers: ["retention"] },
      { source: "mistral-terms", covers: ["conditions", "training"] },
    ],
  },
  {
    id: "mistral-api-free",
    match: { route: "mistral", accessKind: "api-key", tier: "free" },
    hops: [
      {
        operator: "Mistral AI",
        role: "host",
        inferenceRegion: "European Union by default",
        inferenceRegions: ["eu"],
        storageRegion: "European Union by default",
        storageRegions: ["eu"],
        scope: "default hosting, with feature-specific transfers",
      },
    ],
    retention: {
      kind: "days",
      days: 30,
      detail:
        "30 days for standard APIs under the general policy; the free quota's own duration is not published.",
    },
    training: {
      kind: "configurable",
      detail:
        "The API preference applies, but the free quota's own default is not published in the current help pages.",
    },
    conditions:
      "The paid zero-data-retention option cannot be assumed for this quota; treat the duration and the training default as unverified.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [
      { source: "mistral-plans", covers: ["conditions"] },
      { source: "mistral-hosting", covers: ["region"] },
      { source: "mistral-privacy", covers: ["retention"] },
      { source: "mistral-opt", covers: ["training"] },
      { source: "mistral-zdr", covers: ["retention"] },
    ],
  },
  {
    id: "nebius-direct",
    match: { route: "nebius", accessKind: "api-key" },
    hops: [
      {
        operator: "Nebius",
        role: "host",
        inferenceRegion: "European Union or United States depending on the deployment",
        inferenceRegions: ["eu", "us"],
        scope: "the current key's region was not verified",
      },
    ],
    retention: {
      kind: "per-setting",
      detail:
        "0 days in the documented zero-retention mode; the duration outside that mode is not published in the passages read.",
    },
    training: {
      kind: "unknown",
      detail:
        "Outside zero-retention mode, neither processing nor base training is published in the passages read.",
    },
    conditions:
      "Data Lab can turn logs into training data on request, which the zero-retention mode does not cover.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "nebius", covers: ["conditions", "region"] },
      { source: "nebius-regions", covers: ["retention"] },
      { source: "nebius-logs", covers: ["conditions", "training"] },
    ],
  },
  {
    id: "xai-api",
    match: { route: "xai", accessKind: "api-key" },
    hops: [
      {
        operator: "xAI",
        role: "host",
        scope: "inference country of the configured route not published",
      },
    ],
    retention: {
      kind: "days",
      days: 30,
      detail: "30 days by default; zero-data-retention depends on the offering and the feature.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "No training without explicit permission.",
    },
    conditions: "The API's rules differ from the consumer product's, which is a separate access.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [{ source: "xai-api", covers: ["conditions", "retention", "training"] }],
  },
  {
    id: "kimi-api",
    match: { route: "moonshot", accessKind: "api-key" },
    hops: [
      {
        operator: "Moonshot AI",
        role: "host",
        scope: "international transfers possible; inference country not published",
      },
    ],
    retention: {
      kind: "unknown",
      detail: "No numeric duration was published in the passages read.",
    },
    training: {
      kind: "configurable",
      detail:
        "The policy provides for training use, with an opt-out request to Moonshot.",
    },
    conditions:
      "Identify the real OpenPlatform endpoint before applying this entry; Kimi CLI and a gateway route can differ.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "moonshot", covers: ["retention", "training"] },
      { source: "moonshot-terms", covers: ["conditions"] },
    ],
  },
  {
    id: "groq-api",
    match: { route: "groq", accessKind: "api-key" },
    hops: [
      {
        operator: "Groq",
        role: "host",
        storageRegion: "United States",
        storageRegions: ["us"],
        scope: "exact inference location not published",
      },
    ],
    retention: {
      kind: "per-setting",
      detail:
        "0 days in normal operation; reliability and abuse logs may be kept up to 30 days, batch jobs for 30 days, and a zero-data-retention option exists.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "No training without permission or explicit instruction.",
    },
    conditions:
      "Abuse logs are separate from any on-demand training choice, and the model's availability on the account was not confirmed.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "groq", covers: ["region", "retention"] },
      { source: "groq-current", covers: ["conditions", "training"] },
    ],
  },
  {
    id: "minimax-api",
    match: { route: "minimax", accessKind: "api-key" },
    hops: [{ operator: "MiniMax", role: "host", scope: "inference country not published" }],
    retention: {
      kind: "unknown",
      detail: "No numeric duration was published in the fragments reached.",
    },
    training: {
      kind: "unknown",
      detail:
        "The policy fragments on profiling do not establish whether every request is used for training.",
    },
    conditions:
      "Only fragments of the policy were reachable, so no duration or training rule is claimed. For MiniMax served through OpenCode Go, read the Go entry instead.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "minimax", covers: ["conditions"] },
      { source: "minimax-terms", covers: ["conditions"] },
    ],
  },
  {
    id: "command-code-paid",
    match: { route: "command-code", accessKind: "relay", tier: "paid" },
    hops: [
      {
        operator: "Command Code",
        role: "relay",
        hostChosenAtCall: true,
        scope: "transfers possible; inference country depends on the provider",
      },
    ],
    retention: {
      kind: "days",
      days: 30,
      detail: "Up to 30 days at Command Code; 0 days with zero-data-retention, which is imposed upstream too.",
    },
    training: {
      kind: "configurable",
      detail:
        "The policy states they turn on the no-training setting wherever providers offer it; exceptions follow the route and the model.",
    },
    conditions:
      "The harness is ready and a key is configured, but no model was reported usable at the inventory.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "command-code", covers: ["retention"] },
      { source: "command-zdr", covers: ["conditions", "retention", "training"] },
    ],
  },
  {
    id: "command-code-free",
    match: { route: "command-code", accessKind: "relay", tier: "free" },
    hops: [
      {
        operator: "Command Code",
        role: "relay",
        hostChosenAtCall: true,
        scope: "transfers possible; inference country depends on the provider",
      },
    ],
    retention: {
      kind: "days",
      days: 30,
      detail: "Up to 30 days at Command Code; the hosting provider's own duration applies per model.",
    },
    training: {
      kind: "yes",
      byDefault: "yes",
      detail: "Session data from free models may be used to improve the models.",
    },
    conditions: "No local execution of this offering was confirmed at the inventory.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [
      { source: "command-code", covers: ["retention", "training"] },
      { source: "command-zdr", covers: ["conditions"] },
    ],
  },
]
