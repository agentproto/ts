/**
 * Approval delivery routing (`approvals.routing`): the priority ladder, the
 * fail-closed default, the load-time validation (channels refused on a
 * bypass line), the absent-channel fallback, and the conversion of the
 * legacy telegram settings into route entry ids.
 */

import { describe, expect, it } from "vitest"

import type { AgentprotoConfig } from "../../config/config.js"
import {
  APPROVAL_ROUTING_DEFAULT_KEY,
  APPROVAL_ROUTING_CONFIG_KEY,
  ApprovalRoutingError,
  explainApprovalRouting,
  loadApprovalRouting,
  resolveApprovalRouting,
  type ApprovalRoutingConfig,
} from "../approval-routing.js"

const config = (value: Record<string, unknown>): AgentprotoConfig => value as unknown as AgentprotoConfig

describe("resolveApprovalRouting: priority ladder", () => {
  const table: ApprovalRoutingConfig = {
    owner: {
      "app:crm/send_mail": { channels: ["owner-tg"], urgency: "high", ttlMs: 60_000, onUndelivered: "deny" },
      "action:mail:send": { channels: ["action-tg"] },
      "app:crm/*": { channels: ["prefix-tg"] },
      "app:crm/send*": { channels: ["long-prefix-tg"] },
      default: { channels: ["default-tg"] },
    },
  }

  it("1) an exact tool line wins", () => {
    expect(resolveApprovalRouting(table, { target: "app:crm/send_mail" })).toEqual({
      channels: ["owner-tg"],
      channelsFixed: true,
      urgency: "high",
      ttlMs: 60_000,
      onUndelivered: "deny",
      source: "user-tool",
    })
  })

  it("2) the declared action's line answers when the tool has none", () => {
    expect(resolveApprovalRouting(table, { target: "app:crm/other", action: "mail:send" })).toEqual({
      channels: ["action-tg"],
      channelsFixed: true,
      onUndelivered: "wait",
      source: "user-action",
    })
  })

  it("3) the longest matching prefix wins", () => {
    expect(resolveApprovalRouting(table, { target: "app:crm/send_mail_2" })).toMatchObject({
      channels: ["long-prefix-tg"],
      source: "user-prefix",
    })
    expect(resolveApprovalRouting(table, { target: "app:crm/list" })).toMatchObject({
      channels: ["prefix-tg"],
      source: "user-prefix",
    })
  })

  it("an exact line beats the action and the prefixes", () => {
    const exactBeats: ApprovalRoutingConfig = {
      owner: {
        "app:crm/send_mail": { channels: ["exact-tg"] },
        "action:mail:send": { channels: ["action-tg"] },
        "app:crm/*": { channels: ["prefix-tg"] },
      },
    }
    expect(resolveApprovalRouting(exactBeats, { target: "app:crm/send_mail", action: "mail:send" })).toMatchObject({
      channels: ["exact-tg"],
      source: "user-tool",
    })
  })

  it("4) the app default answers when no line matches", () => {
    expect(resolveApprovalRouting(table, { target: "app:other/tool", appDefault: { channels: ["app-tg"], urgency: "low" } })).toEqual({
      channels: ["app-tg"],
      channelsFixed: true,
      urgency: "low",
      onUndelivered: "wait",
      source: "app-default",
    })
  })

  it("5) the owner's global default answers last", () => {
    expect(resolveApprovalRouting(table, { target: "agentproto/file_write" })).toEqual({
      channels: ["default-tg"],
      channelsFixed: true,
      onUndelivered: "wait",
      source: "user-default",
    })
  })

  it("a line that fixes no channels descends, and each field is fixed by the first line that writes it", () => {
    const table: ApprovalRoutingConfig = {
      owner: {
        "app:crm/send_mail": { urgency: "high" },
        "app:crm/*": { channels: ["prefix-tg"], onUndelivered: "deny" },
      },
    }
    expect(resolveApprovalRouting(table, { target: "app:crm/send_mail" })).toEqual({
      channels: ["prefix-tg"],
      channelsFixed: true,
      urgency: "high",
      onUndelivered: "deny",
      source: "user-tool",
    })
  })

  it("an explicit channels [] pins the session chat surface only, over a prefix that fixes channels", () => {
    const table: ApprovalRoutingConfig = {
      owner: {
        "app:crm/send_mail": { channels: [] },
        "app:crm/*": { channels: ["prefix-tg"] },
      },
    }
    expect(resolveApprovalRouting(table, { target: "app:crm/send_mail" })).toEqual({
      channels: [],
      channelsFixed: true,
      onUndelivered: "wait",
      source: "user-tool",
    })
  })

  it("a line that fixes no channels and nothing below it: no channel is fixed", () => {
    const table: ApprovalRoutingConfig = { owner: { "app:crm/send_mail": { urgency: "high" } } }
    expect(resolveApprovalRouting(table, { target: "app:crm/send_mail" })).toEqual({
      channels: [],
      urgency: "high",
      onUndelivered: "wait",
      source: "user-tool",
    })
  })

  it("a default line without channels and an app default with them: the app default fixes them", () => {
    const table: ApprovalRoutingConfig = { owner: { default: { urgency: "low" } } }
    expect(resolveApprovalRouting(table, { target: "app:other/tool", appDefault: { channels: ["app-tg"] } })).toEqual({
      channels: ["app-tg"],
      channelsFixed: true,
      urgency: "low",
      onUndelivered: "wait",
      source: "app-default",
    })
  })

  it("6) nothing resolves to the session chat surface, never to no control", () => {
    expect(resolveApprovalRouting(undefined, { target: "app:crm/send_mail" })).toEqual({
      channels: [],
      onUndelivered: "wait",
      source: "none",
    })
    expect(resolveApprovalRouting({ owner: {} }, { target: "app:crm/send_mail" })).toEqual({
      channels: [],
      onUndelivered: "wait",
      source: "none",
    })
  })

  it("resolves the owner block by default and another principal only when named", () => {
    const otherPrincipal: ApprovalRoutingConfig = { accountant: { "app:crm/send_mail": { channels: ["x"] } } }
    expect(resolveApprovalRouting(otherPrincipal, { target: "app:crm/send_mail" }).source).toBe("none")
    expect(resolveApprovalRouting(otherPrincipal, { target: "app:crm/send_mail", principal: "accountant" }).source).toBe("user-tool")
  })
})

describe("loadApprovalRouting: validation", () => {
  it("allows channels on an auto line (an auto call can still ask through the action gate)", () => {
    const cfg = config({
      approvals: { routing: { owner: { "app:crm/send_mail": { channels: ["tg"] } } } },
      tools: { modes: { "app:crm/send_mail": { mode: "auto" } } },
    })
    expect(loadApprovalRouting(cfg).routing.owner?.["app:crm/send_mail"]).toEqual({ channels: ["tg"] })
  })

  it("refuses channels on a bypass line", () => {
    const cfg = config({
      approvals: { routing: { owner: { "app:crm/send_mail": { channels: ["tg"] } } } },
      tools: { modes: { "app:crm/send_mail": { mode: "bypass" } } },
    })
    expect(() => loadApprovalRouting(cfg)).toThrow(/channels are refused on a bypass line/)
  })

  it("allows channels on an approve line", () => {
    const cfg = config({
      approvals: { routing: { owner: { "app:crm/send_mail": { channels: ["tg"] } } } },
      tools: { modes: { "app:crm/send_mail": { mode: "approve" } } },
    })
    expect(loadApprovalRouting(cfg).routing.owner?.["app:crm/send_mail"]).toEqual({ channels: ["tg"] })
  })

  it("refuses a line key that is not a target id, an action, a prefix or default", () => {
    expect(() => loadApprovalRouting(config({ approvals: { routing: { owner: { "app:crm": { channels: [] } } } } }))).toThrow(/not a target id/)
    expect(loadApprovalRouting(config({ approvals: { routing: { owner: { default: {}, "app:crm/*": {}, "action:mail:send": {} } } } })).routing.owner).toEqual({
      default: {},
      "app:crm/*": {},
      "action:mail:send": {},
    })
  })

  it("refuses a malformed table (bad urgency, ttlMs, onUndelivered)", () => {
    expect(() => loadApprovalRouting(config({ approvals: { routing: { owner: { "app:crm/x": { urgency: "now" } } } } }))).toThrow(ApprovalRoutingError)
    expect(() => loadApprovalRouting(config({ approvals: { routing: { owner: { "app:crm/x": { ttlMs: 0 } } } } }))).toThrow(ApprovalRoutingError)
    expect(() => loadApprovalRouting(config({ approvals: { routing: { owner: { "app:crm/x": { onUndelivered: "drop" } } } } }))).toThrow(ApprovalRoutingError)
  })

  it("warns for a channel absent from the route and falls back to the session chat surface", () => {
    const cfg = config({
      approvals: { routing: { owner: { "app:crm/send_mail": { channels: ["gone", "owner-tg"] } } } },
    })
    const loaded = loadApprovalRouting(cfg, { route: [{ id: "owner-tg", kind: "telegram" }] })
    expect(loaded.routing.owner?.["app:crm/send_mail"]).toEqual({ channels: ["owner-tg"] })
    expect(loaded.warnings.join("\n")).toMatch(/lists "gone" not present in reach\.routes\.owner/)

    const noneLeft = loadApprovalRouting(
      config({ approvals: { routing: { owner: { "app:crm/send_mail": { channels: ["gone"] } } } } }),
      { route: [{ id: "owner-tg", kind: "telegram" }] },
    )
    expect(noneLeft.routing.owner?.["app:crm/send_mail"]).toEqual({ channels: [] })
    expect(noneLeft.warnings.join("\n")).toMatch(/session chat surface only/)
  })

  it("does not check channels when no route is given", () => {
    const loaded = loadApprovalRouting(config({ approvals: { routing: { owner: { "app:crm/x": { channels: ["gone"] } } } } }))
    expect(loaded.warnings).toEqual([])
  })
})

describe("loadApprovalRouting: legacy conversion", () => {
  it("uses the id of the telegram route entry, not a channel kind", () => {
    const loaded = loadApprovalRouting(config({ approvals: { telegramApprovalCards: true } }), {
      route: [{ id: "tg-main", kind: "telegram" }],
    })
    expect(loaded.routing.owner?.[APPROVAL_ROUTING_DEFAULT_KEY]).toEqual({ channels: ["tg-main"] })
    expect(loaded.warnings.join("\n")).toMatch(/telegramApprovalCards -> default/)
  })

  it("keeps every channel of a mixed route in its order instead of silently narrowing it to telegram", () => {
    const webhookFirst = loadApprovalRouting(config({ approvals: { telegramApprovalCards: true } }), {
      route: [
        { id: "assistant-webhook", kind: "webhook" },
        { id: "tg-main", kind: "telegram" },
      ],
    })
    expect(webhookFirst.routing.owner?.[APPROVAL_ROUTING_DEFAULT_KEY]).toEqual({
      channels: ["assistant-webhook", "tg-main"],
    })
    expect(webhookFirst.warnings.join("\n")).toMatch(/whole route.*assistant-webhook.*tg-main/)
    expect(webhookFirst.warnings.join("\n")).toMatch(/non-telegram entries/)
    const telegramFirst = loadApprovalRouting(config({ approvals: { telegramApprovalCards: true } }), {
      route: [
        { id: "tg-main", kind: "telegram" },
        { id: "assistant-webhook", kind: "webhook" },
      ],
    })
    expect(telegramFirst.routing.owner?.[APPROVAL_ROUTING_DEFAULT_KEY]).toEqual({
      channels: ["tg-main", "assistant-webhook"],
    })
    expect(telegramFirst.warnings.join("\n")).toMatch(/whole route.*tg-main.*assistant-webhook/)
  })

  it("does not convert approvals.permissionTelegramTools (harness permissions path)", () => {
    const loaded = loadApprovalRouting(config({ approvals: { permissionTelegramTools: ["send_message"] } }), {
      route: [{ id: "tg-main", kind: "telegram" }],
    })
    expect(loaded.routing.owner?.["agentproto/send_message"]).toBeUndefined()
    expect(loaded.warnings).toEqual([])
  })

  it("falls back to the session chat surface when the route has no telegram entry", () => {
    const loaded = loadApprovalRouting(config({ approvals: { telegramApprovalCards: true } }), {
      route: [{ id: "owner-webhook", kind: "webhook" }],
    })
    expect(loaded.routing.owner?.[APPROVAL_ROUTING_DEFAULT_KEY]).toEqual({ channels: [] })
    expect(loaded.warnings.join("\n")).toMatch(/no telegram entry/)
    expect(loaded.warnings.join("\n")).toMatch(/session chat surface only/)
  })

  it("drops the channel of a legacy line whose target is pinned bypass, instead of failing the load", () => {
    const cfg = config({
      approvals: { telegramApprovalCards: true },
      tools: { modes: { default: { mode: "bypass" } } },
    })
    const loaded = loadApprovalRouting(cfg, { route: [{ id: "tg-main", kind: "telegram" }] })
    expect(loaded.routing.owner?.[APPROVAL_ROUTING_DEFAULT_KEY]).toEqual({ channels: [] })
    expect(loaded.warnings.join("\n")).toMatch(/legacy line owner\.default targets a call pinned bypass/)
  })

  it("does not overwrite an explicit routing line", () => {
    const loaded = loadApprovalRouting(
      config({
        approvals: {
          telegramApprovalCards: true,
          routing: { owner: { [APPROVAL_ROUTING_DEFAULT_KEY]: { channels: ["explicit"] } } },
        },
      }),
      { route: [{ id: "tg-main", kind: "telegram" }, { id: "explicit", kind: "webhook" }] },
    )
    expect(loaded.routing.owner?.[APPROVAL_ROUTING_DEFAULT_KEY]).toEqual({ channels: ["explicit"] })
  })
})

describe("approvals.routing config key", () => {
  it("is read from the documented config path", () => {
    expect(APPROVAL_ROUTING_CONFIG_KEY).toBe("approvals.routing")
    expect(APPROVAL_ROUTING_DEFAULT_KEY).toBe("default")
  })
})

describe("explainApprovalRouting: per-field provenance", () => {
  it("reports, for each resolved field, the level that fixed it", () => {
    const cfg = config({
      approvals: {
        routing: {
          owner: {
            "app:crm/send_mail": { urgency: "high" },
            "app:crm/*": { channels: ["prefix-tg"], onUndelivered: "deny" },
          },
        },
      },
    })
    const explained = explainApprovalRouting(cfg, { target: "app:crm/send_mail" })
    expect(explained.source).toBe("user-tool")
    expect(explained.fields).toEqual({
      channels: { source: "user-prefix", matchedKey: "app:crm/*" },
      urgency: { source: "user-tool", matchedKey: "app:crm/send_mail" },
      onUndelivered: { source: "user-prefix", matchedKey: "app:crm/*" },
    })
  })

  it("a field left at its default reports no fixer", () => {
    const explained = explainApprovalRouting(config({ approvals: { routing: { owner: { default: { channels: ["d"] } } } } }), {
      target: "app:other/tool",
    })
    expect(explained.fields).toEqual({ channels: { source: "user-default", matchedKey: "default" } })
    expect(explained.resolved).toEqual({ channels: ["d"], channelsFixed: true, onUndelivered: "wait", source: "user-default" })
  })
})
