/** Bodies as the daemon's rules routes send them (`rules/view.ts`, `rules-read/route.ts`). Every value is invented. */
export function rulesBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    provenance: { state: "sealed", author: "owner", channel: "web_click", sealedAt: "2026-12-20T10:00:00.000Z", hash: "abc", perRule: "unknown" },
    layers: [
      { name: "defaults", kind: "defaults", star: "ask" },
      { name: "drafter", kind: "agent", extends: "defaults", responders: [{ who: "owner", timeoutMs: 60000 }], exception: "none" },
    ],
    rules: [
      { id: "defaults:app:crm/*", layer: { name: "defaults", kind: "defaults" }, target: "app:crm/*", understood: true, verdict: "ask", author: "unknown", writtenAt: "unknown" },
      { id: "drafter:app:crm/send_mail", layer: { name: "drafter", kind: "agent", extends: "defaults" }, target: "app:crm/send_mail", understood: true, verdict: "deny", responders: [{ all: ["owner", "delegate"] }], exception: [{ who: "owner" }], timeoutMs: 30000, author: "unknown", writtenAt: "unknown" },
    ],
    handWritten: { state: "rules", rules: [{ id: "defaults:app:crm/x", layer: { name: "defaults", kind: "defaults" }, target: "app:crm/x", understood: true, verdict: "ask", effectKind: "ask", effect: "asks the owner for a call it names" }] },
    reports: [{ code: "unsealed_change", message: "the configuration differs from the sealed copy" }],
    state: { configuration: "readable", sealMissing: false, words: [] },
    ...over,
  }
}

export function previewBody(over: { decision?: Record<string, unknown>; preview?: Record<string, unknown>; top?: Record<string, unknown> } = {}): Record<string, unknown> {
  return {
    ok: true,
    target: "app:crm/send_mail",
    preview: {
      agent: "drafter",
      assumed: ["the agent is read as launched with its operator PROVED", "the agent is read as launched by nobody"],
      notForeseen: ["the launchers of a real session", "an approval already given for a call"],
      noOwnRule: false,
      decision: { kind: "ask", responders: ["owner"], fromDefaults: false, reason: "a rule asks" },
      reports: [],
      ...over.preview,
      ...(over.decision ? { decision: over.decision } : {}),
    },
    ...over.top,
  }
}
