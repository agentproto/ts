import type { searchEn } from "./search.en.js"

export const searchFr: Record<keyof typeof searchEn, string> = {
  "page.search.title": "Recherche",
  "nav.search": "Chercher dans la boîte",
  "search.label": "Chercher dans la boîte",
  "search.placeholder": "Des mots, ou from:nom",
  "search.submit": "Chercher",
  "search.empty": "Rien ne correspond à cette recherche.",
  "search.more": "Il y a plus de résultats que ceux affichés.",
  "search.error.title": "La recherche a échoué",
  "search.error.body": "Vérifiez la boîte, puis cherchez à nouveau.",
}
