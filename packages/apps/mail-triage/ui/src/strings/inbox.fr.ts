import type { inboxEn } from "./inbox.en.js"

export const inboxFr: Record<keyof typeof inboxEn, string> = {
  "page.inbox.title": "À répondre",
  "inbox.col.from": "De",
  "inbox.col.subject": "Objet",
  "inbox.col.reason": "Pourquoi il reste",
  "inbox.col.age": "Âge",
  "inbox.col.reply": "Réponse",
  "inbox.reply.none": "Rien",
  "inbox.age.today": "Aujourd'hui",
  "inbox.age.one": "1 jour",
  "inbox.age.many": "jours",
  "inbox.empty.title": "Personne n'attend de réponse",
  "inbox.empty.body": "Tous les mails de vraies personnes ont été traités.",
  "inbox.lastRun": "Dernier passage",
  "inbox.noRun": "Aucun passage n'a encore été enregistré.",
  "inbox.error.title": "La liste n'a pas pu être lue",
  "inbox.error.body": "Vérifiez que l'application tourne, puis réessayez.",
}
