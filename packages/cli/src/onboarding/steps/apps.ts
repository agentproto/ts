import { DEFAULT_CATALOG_SOURCE_URL, DEFAULT_REMOTE_CATALOG_TIMEOUT_MS } from "@agentproto/runtime/app-catalog"
import type { OnboardingStep, StepCatalogEntry, StepCheck } from "../types.js"

const APP_STORE_ID = "@agentproto/app-store"
const CONTROL_CENTER_ID = "@agentproto/session-chat"
const LEGACY_CONTROL_CENTER_ID = "@agentik/session-chat"
/** Longest card text under an app's name: clack renders it beside the label. */
const FICHE_MAX = 110
/** Longest first sentence kept before the cost and needs parts are added. */
const FICHE_SUMMARY_MAX = 64

/** Position in the picker's preselected group, by explicit app id — never the
 *  catalog's `featured` flag. The old Control Center id is accepted so an
 *  older catalog (or an installed legacy entry) still preselects it. */
function preselectRank(appId: string): number | undefined {
  if (appId === APP_STORE_ID) return 0
  if (appId === CONTROL_CENTER_ID || appId === LEGACY_CONTROL_CENTER_ID) return 1
  return undefined
}

function replacesIds(entry: StepCatalogEntry): string[] {
  const replaces = entry.replaces
  return replaces === undefined ? [] : typeof replaces === "string" ? [replaces] : [...replaces]
}

function versionTag(version: string | undefined): string | undefined {
  if (version === undefined || version === "") return undefined
  return version.startsWith("v") ? version : `v${version}`
}

/** The listing's first sentence: the `description` is a paragraph, and the
 *  card is one line. */
function firstSentence(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat === "") return undefined
  const end = flat.search(/\.(\s|$)/)
  return end === -1 ? flat : flat.slice(0, end + 1)
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`
}

/** What installing the app grants: a browser, the filesystem, secrets. */
function needsSummary(requires: StepCatalogEntry["requires"]): string | undefined {
  if (requires === undefined) return undefined
  const needs: string[] = []
  if (requires.browser === true) needs.push("browser")
  if (requires.fs === true) needs.push("filesystem")
  if (requires.secrets !== undefined && requires.secrets.length > 0) {
    needs.push(`secrets ${requires.secrets.join(", ")}`)
  }
  return needs.length === 0 ? undefined : `needs ${needs.join(", ")}`
}

/** The app's card in the picker — what it does, what it costs, what it needs —
 *  built from the catalog listing alone. `undefined` when the entry carries
 *  none of it (a local app, or a catalog written before these fields). */
export function appFiche(entry: StepCatalogEntry): string | undefined {
  const tail = [entry.license?.kind, needsSummary(entry.requires)]
    .filter((part): part is string => part !== undefined)
    .join(" · ")
  const summary = firstSentence(entry.description)

  if (tail === "") return summary === undefined ? undefined : clip(summary, FICHE_SUMMARY_MAX)

  // What installing grants matters more than the blurb, so the tail is kept
  // whole and the summary takes what is left of the line — dropping out
  // entirely when the tail leaves no room.
  const budget = Math.min(FICHE_SUMMARY_MAX, FICHE_MAX - tail.length - " · ".length)
  const head = summary === undefined || budget <= 0 ? "" : clip(summary, budget)
  return clip(head === "" ? tail : `${head} · ${tail}`, FICHE_MAX)
}

export const appsStep: OnboardingStep = {
  id: "apps",
  title: "Apps",
  required: false,
  timeoutMs: DEFAULT_REMOTE_CATALOG_TIMEOUT_MS + 2_000,
  async detect(ctx) {
    // Use the daemon's view of the public catalog so the picker and installer
    // agree on the available sources and the apps already installed.
    const catalog = await ctx.sources.appCatalog().catch(() => null)
    if (!catalog) {
      return [{ id: "apps.catalog", title: "App catalog", status: "skipped", detail: "catalog unavailable" }]
    }

    const installedIds = new Set(catalog.filter(e => e.installed === true).map(e => e.appId))
    return catalog
      .filter(entry =>
        entry.catalogUrl === DEFAULT_CATALOG_SOURCE_URL &&
        (entry.source?.kind === "git" || entry.source?.kind === "agentapp"),
      )
      .map((entry): StepCheck => {
        const fiche = appFiche(entry)
        const installed = entry.installed === true
        const replacedId = replacesIds(entry).find(id => id !== entry.appId && installedIds.has(id))
        const availableVersion = versionTag(entry.version)
        const installedVersion = versionTag(
          entry.installedVersion ?? (installed && entry.updateAvailable !== true ? entry.version : undefined),
        )
        const parts: string[] = []
        if (installed) {
          parts.push(installedVersion === undefined ? "installed" : `installed ${installedVersion}`)
          if (entry.updateAvailable === true && availableVersion !== undefined) {
            parts.push(`update available ${availableVersion}`)
          }
        } else {
          parts.push(availableVersion === undefined ? "available to install" : `available ${availableVersion}`)
          if (replacedId !== undefined) parts.push(`replaces installed ${replacedId}`)
        }
        return {
          id: `apps.${entry.appId}`,
          title: entry.name ?? entry.appId,
          status: installed ? "ok" : "warn",
          detail: parts.join(" · "),
          data: {
            appId: entry.appId,
            featured: entry.featured === true,
            ...(entry.version === undefined ? {} : { version: entry.version }),
            ...(entry.installedVersion === undefined ? {} : { installedVersion: entry.installedVersion }),
            ...(entry.updateAvailable === true ? { updateAvailable: true } : {}),
            ...(replacedId === undefined ? {} : { replacementFor: replacedId }),
            ...(fiche === undefined ? {} : { fiche }),
          },
        }
      })
  },
  async plan(checks) {
    const choices = checks.flatMap(check => {
      const appId = check.data?.appId
      if (check.status !== "warn" || typeof appId !== "string") return []
      return [{
        value: appId,
        label: check.title,
        ...(typeof check.data?.fiche === "string" ? { hint: check.data.fiche } : {}),
        default: preselectRank(appId) !== undefined,
        featured: check.data?.featured === true,
      }]
    })
    if (choices.length === 0) return []

    const priority = (choice: typeof choices[number]) => preselectRank(choice.value) ?? (choice.featured ? 2 : 3)
    choices.sort((a, b) => priority(a) - priority(b))
    return [{
      id: "apps.choose",
      title: "Choose apps to install",
      default: true,
      choices: choices.map(({ value, label, hint, default: preselected }) => ({
        value,
        label,
        ...(hint === undefined ? {} : { hint }),
        default: preselected,
      })),
      async apply(io, selected = []) {
        const results: string[] = []
        let ok = true
        for (const { value, label } of choices) {
          if (!selected.includes(value)) continue
          try {
            const code = await io.verbs.appInstallFromCatalog(value)
            if (code === 0) {
              results.push(`${label}: installed`)
            } else {
              ok = false
              results.push(`${label}: install failed (exit ${code})`)
            }
          } catch (error) {
            ok = false
            results.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return { ok, detail: results.join(" · ") }
      },
    }]
  },
}
