import type { requestEn } from "./request.en.js"

export const requestFr: Record<keyof typeof requestEn, string> = {
  "request.button": "Demander une modification",
  "request.title": "Demander une modification",
  "request.to": "Part à l'agent principal de l'app.",
  "request.mail": "Mail",
  "request.rule": "Règle",
  "request.label": "Ce qui doit changer",
  "request.placeholder": "Par exemple : les mails de cet expéditeur doivent rester dans la boîte",
  "request.send": "Envoyer",
  "request.cancel": "Annuler",
  "request.sending": "Envoi",
  "request.sent": "Envoyée à l'agent principal.",
  "request.session": "Session",
  "request.failed.title": "La demande n'est pas partie",
  "request.failed.body": "Vérifiez que l'app est installée, puis réessayez.",
}
