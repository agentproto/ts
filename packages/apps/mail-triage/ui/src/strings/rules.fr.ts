import type { rulesEn } from "./rules.en.js"

export const rulesFr: Record<keyof typeof rulesEn, string> = {
  "page.rules.title": "Règles",
  "rules.intro": "Ce sont les recherches exactes que chaque passage lance, dans cet ordre. Cette page ne fait que les lire.",
  "rules.family.label": "Étiquette",
  "rules.family.query": "Recherche",
  "rules.family.action": "Action",
  "rules.family.cap": "Plafond par passage",
  "rules.family.week": "Rangés sur 7 jours",
  "rules.family.off": "Désactivée",
  "rules.family.noLabel": "Aucune étiquette",
  "rules.never.title": "Jamais rangé",
  "rules.never.empty": "Rien n'est protégé par son nom.",
  "rules.guard.title": "Garde",
  "rules.guard.help": "Ajoutée à chaque recherche, pour que ces mails ne soient jamais ramassés.",
  "rules.error.title": "Les règles n'ont pas pu être lues",
  "rules.error.body": "Vérifiez que l'application tourne, puis réessayez.",
}
