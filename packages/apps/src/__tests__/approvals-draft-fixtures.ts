/** Bodies as the daemon's draft routes send them (`rules-draft/route.ts`, `panel.ts`). Every value is invented. */
export const REQ_ID = "apr_Ab12Cd34"

export function draftOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "drf_1", owner: "0".repeat(64), createdAt: 1_000, expiresAt: 601_000,
    gesture: { kind: "set", layer: { kind: "agent", name: "drafter" }, target: "app:crm/send_mail", verdict: "deny", preview: { agent: "drafter", target: "app:crm/send_mail" } },
    block: { agents: { drafter: { rules: { "app:crm/send_mail": "deny" } } } },
    hash: "h".repeat(64), baseHash: "b".repeat(64), copyHash: "c".repeat(64), changeHash: "x".repeat(64),
    diff: { loosens: [], tightens: ["drafter: app:crm/send_mail: no rule -> deny"], other: [], wide: [] },
    diffText: "tightens: drafter app:crm/send_mail",
    preview: {
      agent: "operator:drafter", target: "app:crm/send_mail", unchanged: false,
      before: { words: "lets the call through", decision: { kind: "pass", ruleIds: [] } },
      after: { words: "refuses it (rule_deny)", decision: { kind: "refuse", code: "rule_deny" } },
      because: "now the gate lets the call through; after the change it refuses it",
    },
    notJudged: ["the input of a call and its command are not judged here", "launchers of a real session"],
    ...over,
  }
}

export function requestOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: REQ_ID, status: "pending", expiresAt: "2026-12-24T12:00:00.000Z", phone: true, ...over }
}

export const stateBody = (draft?: Record<string, unknown>, request?: Record<string, unknown>): Record<string, unknown> => ({ ok: true, ...(draft ? { draft } : {}), ...(request ? { request } : {}) })
