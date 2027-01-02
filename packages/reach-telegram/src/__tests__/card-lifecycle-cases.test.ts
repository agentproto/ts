import { expect, it, vi } from "vitest"
import { createPermissionTelegramBridge } from "../permission-bridge.js"
import { createApprovalTelegramBridge } from "../approval-bridge.js"

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
function make(o: { stored?: any[]; net?: () => boolean; sendDelay?: number; editDelay?: number; sweep?: number } = {}) {
  const inbox: any[] = [], sent: any[] = [], hs: any[] = [], launched: string[] = []
  let file = (o.stored ?? []).map((c: any) => ({ ...c, scope: JSON.stringify(["default", "100", "T"]) })), seq = 0
  const bridge = createPermissionTelegramBridge({
    events: { onAny: (h: any) => { hs.push(h); return () => {} } } as any,
    registry: { listPendingPermissions: () => [...inbox], respondPermission: async (id: string, i: any) => {
      const at = inbox.findIndex(p => p.id === id); if (at < 0) return { ok: false }
      inbox.splice(at, 1); if (i.decision === "approve") launched.push(id)
      hs.forEach(h => h({ type: "session:permission-resolved", sessionId: "s", permissionId: id, decision: i.decision, ts: "" })); return { ok: true } } } as any,
    telegramCreds: { read: async () => ({ token: "T" }) }, alias: "default", chatId: "100", allowedUserIds: ["42"], onError: () => {}, reconcileMs: o.sweep ?? 0,
    cards: { load: async () => [...file], save: async (n: any) => { file = [...n] } },
    fetchImpl: (async (u: any, i: any) => { const method = String(u).split("/").pop()!; const body = JSON.parse(i.body)
      if (method === "sendMessage") await wait(o.sendDelay ?? 0)
      if (method === "editMessageText") { await wait(o.editDelay ?? 0); if (o.net && !o.net()) { sent.push({ method: "edit-KO", body }); throw new Error("fetch failed") } }
      sent.push({ method, body }); return new Response(JSON.stringify({ ok: true, result: { message_id: ++seq } })) }) as any,
  })
  const respond = (id: string) => { const at = inbox.findIndex(p => p.id === id); inbox.splice(at, 1); launched.push(id); hs.forEach(h => h({ type: "session:permission-resolved", sessionId: "s", permissionId: id, decision: "approve", ts: "" })) }
  const edits = () => sent.filter(s => s.method === "editMessageText"), toasts = () => sent.filter(s => s.method === "answerCallbackQuery").map(s => s.body.text)
  const tok = () => sent.find(s => s.method === "sendMessage").body.reply_markup.inline_keyboard[0][0].callback_data.split(":")[1]
  return { bridge, inbox, sent, launched, edits, toasts, tok, respond, file: () => file, emit: (e: any) => hs.forEach(h => h(e)) }
}
const P = (id: string) => ({ id, sessionId: "s", toolName: "mcp_imported_call", text: "?" })
const tap = (t: string, m = 1) => ({ callback_query: { id: "q", from: { id: 42 }, message: { message_id: m, chat: { id: 100 } }, data: `perm:${t}:a` } })

it("C1 coupure reseau sur l'evenement : la fermeture est retentee", async () => {
  let up = false; const h = make({ net: () => up, sweep: 20 }); h.bridge.start(); h.inbox.push(P("a")); await h.bridge.announce("a")
  h.inbox.length = 0; h.emit({ type: "session:permission-resolved", permissionId: "a", sessionId: "s", decision: "cancelled", ts: "" })
  await wait(80); up = true; await wait(120); h.bridge.stop(); expect(h.edits()).toHaveLength(1)
})
it("C2 coupure reseau au demarrage : la carte reste dans le fichier ou est retentee", async () => {
  let up = false; const h = make({ net: () => up, sweep: 20, stored: [{ permissionId: "a", token: "t", messageId: 1, text: "x" }] }); h.bridge.start()
  await wait(80); up = true; await wait(120); h.bridge.stop(); expect(h.edits()).toHaveLength(1)
})
it("F1 double tap sur Autoriser : on ne dit pas que rien n'a ete lance", async () => {
  const h = make(); h.bridge.start(); h.inbox.push(P("a")); await h.bridge.announce("a"); const t = h.tok()
  await Promise.all([h.bridge.handleUpdate(tap(t)), h.bridge.handleUpdate(tap(t))]); expect(h.launched).toEqual(["a"])
  expect(h.toasts().join("|")).not.toMatch(/nothing was launched/i)
})
it("F2 accord donne ailleurs pendant l'envoi de la carte : la carte ne dit pas que rien n'a ete lance", async () => {
  const h = make({ sendDelay: 40, sweep: 20 }); h.bridge.start(); h.inbox.push(P("a")); const a = h.bridge.announce("a"); await wait(5); h.respond("a"); await a; await wait(100); h.bridge.stop()
  expect(h.launched).toEqual(["a"]); expect(h.edits()).toHaveLength(1); expect(h.edits()[0].body.text).not.toMatch(/nothing was launched/i)
})
it("B1 demande arrivee pendant la reprise : les vieilles cartes restent fermees, la neuve vit", async () => {
  const h = make({ editDelay: 20, stored: [1, 2, 3].map(n => ({ permissionId: "v" + n, token: "t" + n, messageId: n, text: "x" })) }); h.bridge.start(); h.inbox.push(P("n")); await h.bridge.announce("n"); await wait(150)
  expect(h.edits()).toHaveLength(3); expect(h.file().map((c: any) => c.permissionId)).toEqual(["n"])
})
it("B2 arret pendant la reprise : les cartes non fermees restent notees", async () => {
  const h = make({ editDelay: 40, stored: [1, 2, 3].map(n => ({ permissionId: "v" + n, token: "t" + n, messageId: n, text: "x" })) }); h.bridge.start(); h.inbox.push(P("n")); await wait(5); await h.bridge.announce("n"); await wait(5)
  expect(h.file().map((c: any) => c.permissionId).sort()).toEqual(["n", "v1", "v2", "v3"]); await wait(200)
})
it("M1 tap venu d'un autre message que la carte", async () => {
  // The token is what routes a tap, not the message it came from: a tap arriving from another message still answers the
  // request the token names, and nothing else.
  const h = make(); h.bridge.start(); h.inbox.push(P("a")); await h.bridge.announce("a")
  await h.bridge.handleUpdate(tap(h.tok(), 999))
  expect(h.launched).toEqual(["a"])
  expect(h.sent.filter((x: any) => x.method === "sendMessage")).toHaveLength(1)
})
it("E1 le balayage ne ferme jamais une carte vivante", async () => {
  const h = make({ sweep: 5 }); h.bridge.start(); h.inbox.push(P("a")); await h.bridge.announce("a"); await wait(80); h.bridge.stop(); expect(h.edits()).toEqual([])
})
it("A1 carte d'accord, coupure reseau : la fermeture est retentee", async () => {
  let up = false; const rec: any = { id: "x", kind: "send", title: "T", preview: { summary: "s" }, status: "pending", channels: ["telegram"], requestedAt: "2027-01-01T00:00:00Z", expiresAt: "2027-01-01T01:00:00Z", requestedBy: { operator: true } }
  let edits = 0, st: any[] = []
  const b = createApprovalTelegramBridge({ events: { onAny: () => () => {} } as any, engine: { get: () => rec, decideByChannel: async () => rec, putAdapterState: (id: string, _a: string, state: any) => { st = [{ approvalId: id, state }] }, removeAdapterState: () => { st = [] }, getAdapterState: () => undefined, listAdapterStates: () => st } as any,
    telegramCreds: { read: async () => ({ token: "T" }) }, alias: "d", chatId: "100", allowedUserIds: ["42"], ownerUserIds: ["42"], announceOnRequested: false, onError: () => {}, reconcileMs: 20,
    fetchImpl: (async (u: any) => { if (String(u).endsWith("editMessageText")) { if (!up) throw new Error("fetch failed"); edits++ } return new Response('{"ok":true,"result":{"message_id":1}}') }) as any })
  await b.announce("x"); b.start(); rec.status = "expired"; await wait(80); up = true; await wait(120); b.stop(); expect(edits).toBe(1)
})
