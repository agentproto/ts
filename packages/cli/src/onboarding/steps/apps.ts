import { DEFAULT_CATALOG_SOURCE_URL, DEFAULT_REMOTE_CATALOG_TIMEOUT_MS } from "@agentproto/runtime/app-catalog"
import type { OnboardingStep, StepCheck } from "../types.js"

const APP_STORE_ID = "@agentproto/app-store"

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

    return catalog
      .filter(entry =>
        entry.catalogUrl === DEFAULT_CATALOG_SOURCE_URL &&
        (entry.source?.kind === "git" || entry.source?.kind === "agentapp"),
      )
      .map((entry): StepCheck => ({
        id: `apps.${entry.appId}`,
        title: entry.name ?? entry.appId,
        status: entry.installed ? "ok" : "warn",
        detail: entry.installed ? "installed" : "available to install",
        data: { appId: entry.appId, featured: entry.featured === true },
      }))
  },
  async plan(checks) {
    const choices = checks.flatMap(check => {
      const appId = check.data?.appId
      if (check.status !== "warn" || typeof appId !== "string") return []
      return [{
        value: appId,
        label: check.title,
        default: appId === APP_STORE_ID,
        featured: check.data?.featured === true,
      }]
    })
    if (choices.length === 0) return []

    const priority = (choice: typeof choices[number]) => choice.default ? 0 : choice.featured ? 1 : 2
    choices.sort((a, b) => priority(a) - priority(b))
    return [{
      id: "apps.choose",
      title: "Choose apps to install",
      default: true,
      choices: choices.map(({ value, label, default: preselected }) => ({ value, label, default: preselected })),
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
