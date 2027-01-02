/**
 * Routers and relays — accesses where the operator named in the launch facts
 * is not necessarily the operator that hosts the model.
 *
 * The shape that matters here is `hostChosenAtCall`: a router may pick the
 * serving provider for THIS request, so the last hop is only known once the
 * call is made. The preview shows the relay and says the host depends on the
 * call, instead of naming a provider it cannot know.
 */

import type { DataPolicyEntry } from "../schema.js"

export const ROUTER_ENTRIES: readonly DataPolicyEntry[] = [
  {
    id: "openrouter-paid",
    match: { route: "openrouter", accessKind: "relay", tier: "paid" },
    hops: [
      {
        operator: "OpenRouter",
        role: "relay",
        hostChosenAtCall: true,
        scope: "country of the global route not published",
      },
      {
        operator: "Hosting provider (selected per call)",
        role: "host",
        scope: "no routine content storage at the relay outside documented options and exceptions",
      },
    ],
    retention: {
      kind: "per-setting",
      detail:
        "OpenRouter does not routinely store the content outside documented options and exceptions; the hosting provider's duration applies per endpoint.",
    },
    training: {
      kind: "configurable",
      detail:
        "OpenRouter's own settings are separate from the provider eligibility filter.",
    },
    conditions:
      "Read the policy of the endpoint actually reached: caching and safety retention are distinct from the training setting.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "openrouter-collection", covers: ["retention"] },
      { source: "openrouter-logging", covers: ["conditions", "training"] },
      { source: "openrouter-zdr", covers: ["retention"] },
    ],
  },
  {
    id: "openrouter-free",
    match: { route: "openrouter", accessKind: "relay", tier: "free" },
    hops: [
      {
        operator: "OpenRouter",
        role: "relay",
        hostChosenAtCall: true,
        scope: "country not published before the selection",
      },
      {
        operator: "Hosting provider (selected per call)",
        role: "host",
        scope: "the relay's documented policy applies, with the provider's terms downstream",
      },
    ],
    retention: {
      kind: "per-setting",
      detail:
        "The same published OpenRouter policy applies; at the hosting provider, the duration is set endpoint by endpoint.",
    },
    training: {
      kind: "configurable",
      detail: "The free models have their own setting, distinct from the paid models'.",
    },
    conditions:
      "The `:free` suffix names a price, not a policy: the terms are read from the provider and endpoint registry.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [
      { source: "openrouter-collection", covers: ["retention"] },
      { source: "openrouter-logging", covers: ["conditions", "training"] },
      { source: "openrouter-zdr", covers: ["retention"] },
    ],
  },
  {
    id: "openrouter-regional",
    match: { route: "openrouter", accessKind: "relay", region: "eu" },
    hops: [
      {
        operator: "OpenRouter",
        role: "relay",
        inferenceRegion: "Europe (EEA, United Kingdom, Switzerland) or the United States, per domain",
        inferenceRegions: ["eu", "uk", "ch", "us"],
        storageRegion: "Europe (EEA, United Kingdom, Switzerland) or the United States, per domain",
        storageRegions: ["eu", "uk", "ch", "us"],
        scope: "shared regional endpoints; BYOK follows the deployment",
      },
    ],
    retention: {
      kind: "per-setting",
      detail: "Depends on the endpoint and on the OpenRouter settings.",
    },
    training: {
      kind: "configurable",
      detail: "The regional scope does not change the training setting by itself.",
    },
    conditions:
      "The scope covers eligible prompts and responses only, and is distinct from account and billing data. Activation was not verified.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "openrouter-region", covers: ["region", "conditions"] },
      { source: "openrouter-collection", covers: ["retention"] },
      { source: "openrouter-logging", covers: ["training"] },
    ],
  },
  {
    id: "requesty-paid",
    match: { route: "requesty", accessKind: "relay", tier: "paid" },
    hops: [
      {
        operator: "Requesty",
        role: "relay",
        hostChosenAtCall: true,
        inferenceRegion: "gateway in Frankfurt, Germany",
        inferenceRegions: ["eu"],
        storageRegion: "Frankfurt, Germany",
        storageRegions: ["eu"],
        scope: "content Requesty keeps; the model's inference region follows the deployment",
      },
    ],
    retention: {
      kind: "per-setting",
      detail:
        "The content log is off by default and lasts 30 days when enabled for the key; the downstream duration is per model and deployment.",
    },
    training: {
      kind: "configurable",
      detail:
        "Requesty does not train on a paid offering, but the provider of a model marked Training Permitted may train even for a paying customer.",
    },
    conditions:
      "Check the model's Training Permitted label before relying on the paid offering's no-training statement.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "requesty", covers: ["conditions", "training"] },
      { source: "requesty-dpa", covers: ["retention"] },
      { source: "requesty-region", covers: ["region"] },
    ],
  },
  {
    id: "requesty-free",
    match: { route: "requesty", accessKind: "relay", tier: "free" },
    hops: [
      {
        operator: "Requesty",
        role: "relay",
        hostChosenAtCall: true,
        inferenceRegion: "gateway in Frankfurt, Germany",
        inferenceRegions: ["eu"],
        storageRegion: "Frankfurt, Germany",
        storageRegions: ["eu"],
        scope: "content Requesty keeps; the model's inference region follows the deployment",
      },
    ],
    retention: {
      kind: "per-setting",
      detail:
        "Depends on the model and on logging; the duration of content used for training is not published in the passages read.",
    },
    training: {
      kind: "configurable",
      detail:
        "For a Training Permitted model on a free account, both Requesty and the hosting provider may train.",
    },
    conditions: "Other models follow their own entry.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [
      { source: "requesty", covers: ["conditions", "training"] },
      { source: "requesty-dpa", covers: ["retention"] },
      { source: "requesty-region", covers: ["region"] },
    ],
  },
  {
    id: "hf-router",
    match: { route: "huggingface", accessKind: "relay" },
    hops: [
      {
        operator: "Hugging Face",
        role: "relay",
        hostChosenAtCall: true,
        scope: "forwards language models to OpenRouter, which selects the hosting provider; country per endpoint",
      },
      { operator: "OpenRouter", role: "relay", hostChosenAtCall: true },
    ],
    retention: {
      kind: "per-setting",
      detail:
        "Hugging Face does not store requests or responses and keeps debugging logs without their content for up to 30 days; downstream applies per endpoint.",
    },
    training: {
      kind: "configurable",
      detail:
        "Hugging Face states it does not keep the data for training; the duration is set by the endpoint downstream.",
    },
    conditions:
      "No distinct policy for the included credit was published in the pages read: consult OpenRouter and the hosting provider.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "hf", covers: ["conditions", "retention", "training"] },
      { source: "hf-chain", covers: ["conditions"] },
      { source: "openrouter-collection", covers: ["retention"] },
      { source: "openrouter-logging", covers: ["training"] },
    ],
  },
  {
    id: "opencode-direct",
    match: { route: "opencode", accessKind: "relay" },
    hops: [
      {
        operator: "Configured provider",
        role: "host",
        scope: "the CLI can use an external provider directly; the endpoint decides",
      },
    ],
    retention: {
      kind: "unknown",
      detail: "Follows the resolved endpoint, not the OpenCode name.",
    },
    training: {
      kind: "unknown",
      detail: "Follows the resolved endpoint, not the OpenCode name.",
    },
    conditions:
      "The CLI can talk to external providers with a key or a direct connection; naming OpenCode does not confer the Console, Zen or Go policy.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [{ source: "opencode-cli", covers: ["conditions"] }],
  },
  {
    id: "opencode-zen",
    match: { route: "opencode", accessKind: "relay", tier: "paid" },
    hops: [
      {
        operator: "OpenCode",
        role: "relay",
        hostChosenAtCall: true,
        inferenceRegion: "Europe and the United States announced for the catalog, except stated exceptions",
        inferenceRegions: ["eu", "us"],
        scope: "exact country per endpoint",
      },
    ],
    retention: {
      kind: "per-setting",
      detail:
        "Hosting providers are generally at 0 days; OpenAI, Anthropic and xAI at 30 days, Google up to 55 days, Mistral per its API. Per-model exceptions apply.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "The announced general rule for the catalog's hosting providers is no training.",
    },
    conditions:
      "Check the model and endpoint, the visible exceptions and Console's own rules before quoting an end-to-end duration.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "zen", covers: ["conditions", "region", "retention"] },
      { source: "opencode-privacy", covers: ["training"] },
    ],
  },
]
