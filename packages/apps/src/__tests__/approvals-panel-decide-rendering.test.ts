import { expect, it } from "vitest"
import { renderSingle } from "../approvals/ui/render.js"
const view = (approval: Record<string, unknown>) => ({ kind: "shown", entry: { source: "approval", id: "apr_1", state: "pending", approval: { id: "apr_1", title: "Envoyer", state: "pending", ...approval } } }) as never
const buttons = (a: Record<string, unknown>) => renderSingle(view(a), { kind: "ask" }).includes("data-decide-answer")
it("temoin : acte entier, boutons presents", () => expect(buttons({ preview: { summary: "Supprime le fichier a.txt" } })).toBe(true))
it("contenu retenu par une app isolee : pas de bouton", () => expect(buttons({ withheld: "app_isolated" })).toBe(false))
it("aucun texte lisible : pas de bouton", () => expect(buttons({})).toBe(false))
it("acte coupe : pas de bouton", () => expect(buttons({ preview: { summary: "x".repeat(60000) } })).toBe(false))
it("partie non montree : pas de bouton", () => expect(buttons({ preview: { summary: "ok", sections: [{ title: "a", text: "b" }, "casse"], autre: 1 } })).toBe(false))
it("titre coupe : pas de bouton", () => expect(buttons({ title: "y".repeat(400), preview: { summary: "ok" } })).toBe(false))
