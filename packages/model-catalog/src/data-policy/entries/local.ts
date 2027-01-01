/**
 * On-device inference, and the endpoint of unknown provenance.
 *
 * The two belong together because they are the two ways a launch can look
 * local without being local: a model that really runs on this device, and a
 * loopback or self-hosted endpoint that may forward the call anywhere. Only an
 * attested on-device engine earns the local entry.
 */

import type { DataPolicyEntry } from "../schema.js"

export const LOCAL_ENTRIES: readonly DataPolicyEntry[] = [
  {
    id: "local-model",
    match: { route: "local", accessKind: "local" },
    hops: [
      {
        operator: "This device",
        role: "device",
        inferenceRegion: "the machine running the model",
        scope: "no inference provider is involved",
      },
    ],
    retention: {
      kind: "zero",
      detail:
        "No inference provider keeps anything. Local history follows the application's and the engine's own settings.",
    },
    training: {
      kind: "no",
      byDefault: "no",
      detail: "Nothing leaves the device, so no provider-side training applies.",
    },
    conditions:
      "Only for an engine attested on this device, on a path with no relay and no remote fallback. A loopback proxy or a LAN server does not prove that.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [
      { source: "ollama", covers: ["conditions", "retention"] },
      { source: "lm-studio", covers: ["conditions", "training"] },
      { source: "llama-cpp", covers: ["conditions", "region"] },
    ],
  },
  {
    id: "custom-endpoint",
    match: { route: "llm-endpoint", accessKind: "relay" },
    hops: [
      {
        operator: "Endpoint operator",
        role: "relay",
        hostChosenAtCall: true,
        scope: "named endpoint, proxy or self-hosted server; operator and relays to be established",
      },
    ],
    retention: {
      kind: "unknown",
      detail: "Not published: the operator of this endpoint is not identified by its URL.",
    },
    training: {
      kind: "unknown",
      detail: "Not published: the operator of this endpoint is not identified by its URL.",
    },
    conditions:
      "Establish who operates the endpoint and which relays it uses. An OpenAI-compatible URL does not select any OpenAI policy by itself.",
    volatility: "stable",
    verifiedAt: "2027-01-01",
    expiresAt: "2027-01-31",
    evidence: [{ source: "opencode-cli", covers: ["conditions"] }],
  },
]
