import { expect, it, vi } from "vitest"
import { createPermissionTelegramBridge } from "../permission-bridge.js"
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const P = (id: string) => ({ id, sessionId: "s", toolName: "mcp_imported_call", text: "SECRET-" + id })
function mk(file: { c: any[] }, bot: { t: string | null }, inbox: any[], o: { edit?: () => boolean } = {}) {
  const sent: any[] = [], did: string[] = []; let n = 6
  const b = createPermissionTelegramBridge({ events: { onAny: () => () => {} } as any, registry: { listPendingPermissions: () => [...inbox], respondPermission: async (id: string) => { did.push(id); return { ok: true } } } as any,
    telegramCreds: { read: async () => { if (bot.t === null) throw new Error("trousseau"); return { token: bot.t } } } as any, alias: "default", chatId: "100", allowedUserIds: ["42"], reconcileMs: 0, onError: () => {},
    cards: { load: async () => structuredClone(file.c), save: async (x: any) => { file.c = structuredClone(x) } },
    fetchImpl: (async (u: any, i: any) => { const m = String(u).split("/").pop(); if (m === "editMessageText" && o.edit && !o.edit()) throw new Error("fetch failed"); sent.push({ m, b: JSON.parse(i.body) }); return new Response(JSON.stringify({ ok: true, result: { message_id: ++n } })) }) as any })
  return { b, sent, did, edits: () => sent.filter(s => s.m === "editMessageText") }
}
const ids = (f: { c: any[] }) => f.c.map(c => c.permissionId)
const old = (n: number) => Array.from({ length: n }, (_, i) => ({ permissionId: "vieux" + i, token: "v" + i, messageId: 1000 + i, text: "x", scope: '["default","100","999"]' }))
it("B1 borne : la carte la plus recente de l'autre bot n'est pas la premiere perdue", async () => {
  const f = { c: old(50) as any[] }; const a = mk(f, { t: "111:a" }, [P("recente")]); a.b.start(); await wait(10); await a.b.announce("recente"); a.b.stop()
  const b = mk(f, { t: "222:b" }, [P("b")]); b.b.start(); await wait(10); await b.b.announce("b"); b.b.stop(); console.log("ZZ B1", f.c.length, ids(f).includes("recente"), ids(f).includes("vieux0")); expect(ids(f)).toContain("recente")
  const a2 = mk(f, { t: "111:a" }, []); a2.b.start(); await wait(20); a2.b.stop(); expect(a2.edits()).toHaveLength(1) })
it("B2 la borne ne touche jamais ses propres cartes en attente", async () => {
  const f = { c: old(60) as any[] }, box = Array.from({ length: 70 }, (_, i) => P("m" + i)); const a = mk(f, { t: "111:a" }, box); a.b.start(); await wait(10); for (const p of box) await a.b.announce(p.id); a.b.stop(); expect(ids(f).filter(i => i.startsWith("m"))).toHaveLength(70) })
it("D1 deux daemons, deux bots, un fichier : la carte ouverte par l'autre apres mon demarrage survit", async () => {
  const f = { c: [] as any[] }; const a = mk(f, { t: "111:a" }, [P("a")]), b = mk(f, { t: "222:b" }, [P("b")]); a.b.start(); b.b.start(); await wait(10); await b.b.announce("b"); await a.b.announce("a"); console.log("ZZ D1", ids(f)); expect(ids(f).sort()).toEqual(["a", "b"]) })
it("D2 deux daemons : une carte fermee par l'autre ne revient pas", async () => {
  const f = { c: [] as any[] }; const box = [P("b")], b = mk(f, { t: "222:b" }, box); b.b.start(); await wait(5); await b.b.announce("b"); const a = mk(f, { t: "111:a" }, [P("a")]); a.b.start(); await wait(10); box.length = 0; await b.b.reconcile(); await a.b.announce("a"); console.log("ZZ D2", ids(f)); expect(ids(f)).toEqual(["a"]) })
it("K1 jeton illisible au demarrage puis lisible : rien n'est efface", async () => {
  const f = { c: [{ permissionId: "mienne", token: "m", messageId: 5, text: "x", scope: '["default","100","111"]' }, ...old(1)] as any[] }, bot = { t: null as string | null }; const a = mk(f, bot, [P("a")]); a.b.start(); await wait(10); bot.t = "111:a"; await a.b.announce("a"); console.log("ZZ K1", ids(f)); await a.b.reconcile(); await a.b.reconcile(); a.b.stop()
  expect(ids(f)).toContain("vieux0"); expect(ids(f).includes("mienne") || a.edits().some(e => e.b.message_id === 5)).toBe(true) })
it("K2 bot change en marche : la carte de l'ancien bot reste notee", async () => {
  const f = { c: [] as any[] }, bot = { t: "111:a" as string | null }, box = [P("a")]; const a = mk(f, bot, box); a.b.start(); await wait(5); await a.b.announce("a"); bot.t = "222:b"; box.length = 0; await a.b.reconcile(); a.b.stop(); expect(a.edits()).toEqual([]); expect(ids(f)).toEqual(["a"]) })
it("G1 abandon : une ligne, rien de la carte, aucune decision", async () => {
  const w = vi.spyOn(console, "warn").mockImplementation(() => {}); const f = { c: [] as any[] }, box = [P("a")]; const a = mk(f, { t: "111:JETON" }, box, { edit: () => false }); a.b.start(); await wait(5); await a.b.announce("a"); const tok = f.c[0].token; box.length = 0; for (let i = 0; i < 130; i++) await a.b.reconcile(); a.b.stop()
  const l = w.mock.calls.flat().map(String); w.mockRestore(); console.log("ZZ G1", l); expect(l).toHaveLength(1); for (const s of ["SECRET", "mcp_imported", tok, "JETON", "111", "100"]) expect(l[0]!.replace("120", "")).not.toContain(s); expect(a.did).toEqual([]) })
it("R1 restauration lente pendant deux balayages : une seule fermeture", async () => {
  const f = { c: [{ permissionId: "x", token: "x", messageId: 5, text: "x", scope: '["default","100","111"]' }] as any[] }; const a = mk(f, { t: "111:a" }, []); a.b.start(); await Promise.all([a.b.reconcile(), a.b.reconcile()]); await wait(20); a.b.stop(); expect(a.edits()).toHaveLength(1); expect(f.c).toEqual([]) })
