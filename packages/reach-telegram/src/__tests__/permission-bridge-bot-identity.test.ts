import { expect, it } from "vitest"
import { createPermissionTelegramBridge } from "../permission-bridge.js"
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const P = (id: string) => ({ id, sessionId: "s", toolName: "mcp_imported_call", text: "?" })
function mk(o: { file: { c: any[] }; bot: { t: string }; inbox: any[]; edit?: () => Promise<boolean>; send?: number; sweep?: number }) {
  const sent: any[] = [], did: string[] = []; let n = 6
  const b = createPermissionTelegramBridge({ events: { onAny: () => () => {} } as any, registry: { listPendingPermissions: () => [...o.inbox], respondPermission: async (id: string) => { did.push(id); return { ok: true } } } as any,
    telegramCreds: { read: async () => ({ token: o.bot.t }) } as any, alias: "default", chatId: "100", allowedUserIds: ["42"], reconcileMs: o.sweep ?? 0, onError: () => {},
    cards: { load: async () => [...o.file.c], save: async (x: any) => { o.file.c = JSON.parse(JSON.stringify(x)) } },
    fetchImpl: (async (u: any, i: any) => { const m = String(u).split("/").pop(); if (m === "sendMessage") await wait(o.send ?? 0); if (m === "editMessageText" && o.edit && !(await o.edit())) throw new Error("fetch failed"); sent.push({ m, bot: String(u).split("/")[3], b: JSON.parse(i.body) }); return new Response(JSON.stringify({ ok: true, result: { message_id: ++n } })) }) as any })
  return { b, sent, did, edits: () => sent.filter(s => s.m === "editMessageText"), tok: () => sent.find(s => s.m === "sendMessage").b.reply_markup.inline_keyboard[0][0].callback_data.split(":")[1] }
}
it("V1 autre bot sous le meme alias, au redemarrage", async () => {
  const file = { c: [] as any[] }, one = mk({ file, bot: { t: "111:aaa" }, inbox: [P("a")] }); one.b.start(); await one.b.announce("a"); one.b.stop()
  const two = mk({ file, bot: { t: "222:bbb" }, inbox: [] }); two.b.start(); await wait(50); two.b.stop(); console.log("ZZ V1", two.edits().map(e => e.bot + " message " + e.b.message_id)); expect(two.edits()).toEqual([]) })
it("V2 autre bot sous le meme alias, daemon en marche", async () => {
  const bot = { t: "111:aaa" }, inbox = [P("a")], h = mk({ file: { c: [] }, bot, inbox }); h.b.start(); await h.b.announce("a"); bot.t = "222:bbb"; inbox.length = 0; await h.b.reconcile(); h.b.stop(); expect(h.edits()).toEqual([]) })
it("V3 jeton renouvele, meme bot : la carte est fermee", async () => {
  const file = { c: [] as any[] }, one = mk({ file, bot: { t: "111:aaa" }, inbox: [P("a")] }); one.b.start(); await one.b.announce("a"); one.b.stop()
  const two = mk({ file, bot: { t: "111:neuf" }, inbox: [] }); two.b.start(); await wait(50); two.b.stop(); expect(two.edits()).toHaveLength(1) })
it("V4 tap sur une carte en attente de fermeture : ne decide rien", async () => {
  const inbox = [P("a")], h = mk({ file: { c: [] }, bot: { t: "1:a" }, inbox, edit: async () => false }); h.b.start(); await h.b.announce("a"); inbox.length = 0; await h.b.reconcile()
  await h.b.handleUpdate({ callback_query: { id: "q", from: { id: 42 }, message: { message_id: 7, chat: { id: 100 } }, data: `perm:${h.tok()}:a` } }); h.b.stop(); expect(h.did).toEqual([]) })
it("V5 arret pendant une fermeture : la carte reste notee", async () => {
  const file = { c: [] as any[] }, inbox = [P("a"), P("b")], h = mk({ file, bot: { t: "1:a" }, inbox, edit: async () => { await wait(40); return false } }); h.b.start(); await h.b.announce("a"); await h.b.announce("b"); inbox.shift(); const r = h.b.reconcile(); await wait(10); h.b.stop(); await r; await wait(60); expect(file.c.map(c => c.permissionId).sort()).toEqual(["a", "b"]) })
it("V6 balayages qui se chevauchent : une seule modification", async () => {
  const inbox = [P("a")], h = mk({ file: { c: [] }, bot: { t: "1:a" }, inbox, edit: async () => { await wait(40); return true } }); h.b.start(); await h.b.announce("a"); inbox.length = 0; await Promise.all([h.b.reconcile(), h.b.reconcile(), h.b.reconcile()]); h.b.stop(); expect(h.edits()).toHaveLength(1) })
