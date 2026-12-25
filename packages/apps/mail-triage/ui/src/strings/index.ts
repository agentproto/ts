import { shellEn } from "./shell.en.js"
import { shellFr } from "./shell.fr.js"
import { inboxEn } from "./inbox.en.js"
import { inboxFr } from "./inbox.fr.js"
import { historyEn } from "./history.en.js"
import { historyFr } from "./history.fr.js"
import { runEn } from "./run.en.js"
import { runFr } from "./run.fr.js"
import { rulesEn } from "./rules.en.js"
import { rulesFr } from "./rules.fr.js"
import { moreEn } from "./more.en.js"
import { moreFr } from "./more.fr.js"
import { settingsEn } from "./settings.en.js"
import { settingsFr } from "./settings.fr.js"
import { threadEn } from "./thread.en.js"
import { threadFr } from "./thread.fr.js"
import { searchEn } from "./search.en.js"
import { searchFr } from "./search.fr.js"
import { agentsEn } from "./agents.en.js"
import { agentsFr } from "./agents.fr.js"
import { workflowsEn } from "./workflows.en.js"
import { workflowsFr } from "./workflows.fr.js"
import { requestEn } from "./request.en.js"
import { requestFr } from "./request.fr.js"

// One table pair per page; adding a page adds a pair here and nothing else.
export const en = { ...shellEn, ...inboxEn, ...historyEn, ...runEn, ...rulesEn, ...moreEn, ...settingsEn, ...threadEn, ...searchEn, ...agentsEn, ...workflowsEn, ...requestEn }
export type StringKey = keyof typeof en
export const fr: Record<StringKey, string> = { ...shellFr, ...inboxFr, ...historyFr, ...runFr, ...rulesFr, ...moreFr, ...settingsFr, ...threadFr, ...searchFr, ...agentsFr, ...workflowsFr, ...requestFr }

export type Locale = "en" | "fr"

/** English by default; French when the browser language is French. */
export function pickLocale(language: string | undefined): Locale {
  return (language ?? "").toLowerCase().startsWith("fr") ? "fr" : "en"
}

let current: Locale = "en"

export function setLocale(locale: Locale): void {
  current = locale
}

export function t(key: StringKey): string {
  return (current === "fr" ? fr[key] : en[key]) ?? en[key]
}
