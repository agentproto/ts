/**
 * OpenCode Console, Zen and Go, and their free model variants.
 *
 * OpenCode publishes its terms model by model, so the free variants are the
 * clearest counter-example to "a free model is a cheaper paid model": one is
 * at zero days with no training, the next uses the data to improve itself.
 * Each variant therefore carries its own entry, matched on the model id.
 */

import type { DataPolicyEntry, DataPolicyHop } from "../schema.js"

/** Typed, so the normalized region codes stay in the closed vocabulary instead
 *  of widening to `string[]` through the shared literal. */
const ZEN_FREE_HOPS: DataPolicyHop[] = [
  {
    operator: "OpenCode",
    role: "relay",
    hostChosenAtCall: true,
    inferenceRegion: "Europe and the United States under the general statement; exact country not published",
    inferenceRegions: ["eu", "us"],
    scope: "free variant served through the console's hosting providers",
  },
]

export const OPENCODE_ENTRIES: readonly DataPolicyEntry[] = [
  {
    id: "mimo-v2-6-flash-free",
    match: {
      route: "opencode",
      accessKind: "relay",
      tier: "free",
      modelRef: "opencode/mimo-v2.6-flash-free",
    },
    hops: ZEN_FREE_HOPS,
    retention: {
      kind: "unknown",
      detail: "The MiMo row publishes neither a duration nor whether prompts are kept.",
    },
    training: {
      kind: "unknown",
      detail:
        "OpenCode announces feedback collection for this model; the row does not state whether prompts feed training.",
    },
    conditions:
      "The free variant of a model whose paid cousin is separately documented; do not inherit the paid row's training rule.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [
      { source: "zen", covers: ["conditions", "region"] },
      { source: "opencode-privacy", covers: ["conditions"] },
    ],
  },
  {
    id: "deepseek-v4-1-flash-free",
    match: {
      route: "opencode",
      accessKind: "relay",
      tier: "free",
      modelRef: "opencode/deepseek-v4.1-flash-free",
    },
    hops: ZEN_FREE_HOPS,
    retention: {
      kind: "zero",
      detail: "Zero days announced at the hosting provider for this free variant.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "The row states no training at the hosting provider.",
    },
    conditions: "An explicit per-model rule, not the console's general policy.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [{ source: "zen", covers: ["conditions", "region", "retention", "training"] }],
  },
  {
    id: "hy4-flash-free",
    match: {
      route: "opencode",
      accessKind: "relay",
      tier: "free",
      modelRef: "opencode/hy4-flash-free",
    },
    hops: ZEN_FREE_HOPS,
    retention: {
      kind: "zero",
      detail: "Zero days announced at the hosting provider for this free variant.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "The row states no training at the hosting provider.",
    },
    conditions: "An explicit per-model rule, not the console's general policy.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [{ source: "zen", covers: ["conditions", "region", "retention", "training"] }],
  },
  {
    id: "muse-ember-1-1-free",
    match: {
      route: "opencode",
      accessKind: "relay",
      tier: "free",
      modelRef: "opencode/muse-ember-1.1-free",
    },
    hops: [
      {
        operator: "OpenCode",
        role: "relay",
        hostChosenAtCall: true,
        inferenceRegion: "limited regional availability; exact processing country not published",
        scope: "free variant served through the console's hosting providers",
      },
    ],
    retention: {
      kind: "days",
      days: 30,
      detail: "30 days at the hosting provider; the matching paid model is announced at the same duration.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "The row states no training at the hosting provider.",
    },
    conditions: "The paid counterpart carries the same 30-day duration.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [{ source: "zen", covers: ["conditions", "region", "retention", "training"] }],
  },
  {
    id: "big-pickle",
    match: {
      route: "opencode",
      accessKind: "relay",
      tier: "free",
      modelRef: "opencode/big-pickle",
    },
    hops: ZEN_FREE_HOPS,
    retention: {
      kind: "unknown",
      detail: "No duration is published for this variant in the passages read.",
    },
    training: {
      kind: "yes",
      byDefault: "yes",
      detail: "The collected data may be used to improve the model.",
    },
    conditions:
      "The strongest case in this registry where a free model uses the data: show the training fact, not only the price.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [
      { source: "zen", covers: ["conditions", "region", "training"] },
      { source: "opencode-privacy", covers: ["conditions"] },
    ],
  },
  {
    id: "flint-v1-1-free",
    match: {
      route: "opencode",
      accessKind: "relay",
      tier: "free",
      modelRef: "opencode/flint-v1.1-free",
    },
    hops: ZEN_FREE_HOPS,
    retention: {
      kind: "days",
      days: 30,
      detail: "30 days at the hosting provider.",
    },
    training: {
      kind: "yes",
      byDefault: "yes",
      detail: "The variant may be used to improve the model.",
    },
    conditions: "Retention and training both stated on the model's own row.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [{ source: "zen", covers: ["conditions", "region", "retention", "training"] }],
  },
  {
    id: "iceman-free",
    match: {
      route: "opencode",
      accessKind: "relay",
      tier: "free",
      modelRef: "opencode/iceman-free",
    },
    hops: ZEN_FREE_HOPS,
    retention: {
      kind: "unknown",
      detail: "No duration is published for this variant.",
    },
    training: {
      kind: "yes",
      byDefault: "yes",
      detail: "The data is kept and used to improve the model.",
    },
    conditions: "Retention unstated, training stated: show what is known and leave the duration unknown.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [{ source: "zen", covers: ["conditions", "region", "training"] }],
  },
  {
    id: "nemotron-3-5-lightning-free",
    match: {
      route: "opencode",
      accessKind: "relay",
      tier: "free",
      modelRef: "opencode/nemotron-3.5-lightning-free",
    },
    hops: ZEN_FREE_HOPS,
    retention: {
      kind: "unknown",
      detail: "No duration is published for this variant.",
    },
    training: {
      kind: "unknown",
      detail:
        "The hosting provider logs for security and product improvement; OpenCode's documentation states neither a duration nor whether the content feeds training.",
    },
    conditions: "The provider's logging purpose is not a training statement and must not be shown as one.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [{ source: "zen", covers: ["conditions", "region"] }],
  },
  {
    id: "nemotron-3-5-super-vl-free",
    match: {
      route: "opencode",
      accessKind: "relay",
      tier: "free",
      modelRef: "opencode/nemotron-3.5-super-vl-free",
    },
    hops: ZEN_FREE_HOPS,
    retention: {
      kind: "unknown",
      detail: "No duration is published for this variant.",
    },
    training: {
      kind: "unknown",
      detail:
        "The hosting provider logs for security and product improvement; OpenCode's documentation states neither a duration nor whether the content feeds training.",
    },
    conditions: "The provider's logging purpose is not a training statement and must not be shown as one.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [{ source: "zen", covers: ["conditions", "region"] }],
  },
  {
    id: "opencode-go-deepseek-flash",
    match: {
      route: "opencode-go",
      accessKind: "subscription",
      modelRef: "opencode-go/deepseek-v4.1-flash",
    },
    hops: [
      {
        operator: "OpenCode",
        role: "relay",
        hostChosenAtCall: true,
        inferenceRegion: "the endpoint requires the global region inside Go; exact country not published",
        inferenceRegions: ["global"],
        scope: "DeepSeek endpoint reached through the Go subscription",
      },
    ],
    retention: {
      kind: "zero",
      detail: "Zero days announced through 31 January 2027 for the current agreement.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "The Go agreement for this endpoint states no training.",
    },
    conditions:
      "The agreement is specific to these Go endpoints and renews monthly: do not carry the result over to another alias or to the free variant.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [{ source: "go", covers: ["conditions", "region", "retention", "training"] }],
  },
  {
    id: "opencode-go-deepseek-pro",
    match: {
      route: "opencode-go",
      accessKind: "subscription",
      modelRef: "opencode-go/deepseek-v4-pro",
    },
    hops: [
      {
        operator: "OpenCode",
        role: "relay",
        hostChosenAtCall: true,
        inferenceRegion: "the endpoint requires the global region inside Go; exact country not published",
        inferenceRegions: ["global"],
        scope: "DeepSeek endpoint reached through the Go subscription",
      },
    ],
    retention: {
      kind: "zero",
      detail: "Zero days announced through 31 January 2027 for the current agreement.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "The Go agreement for this endpoint states no training.",
    },
    conditions: "Same monthly agreement as the Flash endpoint; re-read it when it renews.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [{ source: "go", covers: ["conditions", "region", "retention", "training"] }],
  },
  {
    id: "opencode-go-beam-contributor",
    match: {
      route: "opencode-go",
      accessKind: "subscription",
      modelRef: "opencode-go/beam-contributor",
    },
    hops: [
      {
        operator: "Beam / Reflection",
        role: "host",
        scope: "contributor endpoint inside the Go subscription; exact country not published",
      },
    ],
    retention: {
      kind: "days",
      days: 30,
      detail: "30 days at Beam.",
    },
    training: {
      kind: "yes",
      byDefault: "yes",
      detail: "Beam publishes an improvement use for this endpoint.",
    },
    conditions:
      "Paying endpoints that train are blocked by default in Go; a contributor endpoint is the exception this entry documents.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [{ source: "go", covers: ["conditions", "retention", "training"] }],
  },
  {
    id: "opencode-go-iceman-contributor",
    match: {
      route: "opencode-go",
      accessKind: "subscription",
      modelRef: "opencode-go/iceman-contributor-free",
    },
    hops: [
      {
        operator: "Iceman",
        role: "host",
        scope: "contributor endpoint inside the Go subscription; exact country not published",
      },
    ],
    retention: {
      kind: "per-setting",
      detail: "The duration is not published for this endpoint and it is not covered by zero-data-retention.",
    },
    training: {
      kind: "yes",
      byDefault: "yes",
      detail: "Iceman publishes an improvement use for this endpoint.",
    },
    conditions: "A contributor endpoint: training use with no established duration.",
    volatility: "volatile",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-08",
    evidence: [{ source: "go", covers: ["conditions", "retention", "training"] }],
  },
]
