import "./style.css"
import { applyKit, initialKit, renderShell, renderTopbar, renderTabbar, escapeHtml } from "@agentproto/app-shell"
import { connect, openLink } from "./bridge.js"
import { loadMailboxes, loadSettingsModel, saveSettings } from "./mail.js"
import { renderSettings, type SettingsState } from "./pages/settings.js"
import { ROUTES, routeFromHash } from "./routes.js"
import { pickLocale, setLocale, t } from "./strings/index.js"
import { renderBody, renderMailboxPicker, type ScreenState } from "./view.js"

const KIT_KEY = "mail-triage-kit"
let root: HTMLElement

let state: ScreenState = { kind: "loading" }
let chosenMailbox: string | undefined
let settingsState: SettingsState = { kind: "loading" }

function paint(): void {
  const route = routeFromHash(window.location.hash)
  const navItems = ROUTES.map(r => ({ route: r.id, label: t(r.nav) }))
  const tabs = ROUTES.map(r => ({ route: r.id, label: t(r.nav), icon: r.icon }))
  root.innerHTML = `${renderShell(route.id, undefined, {
    brand: t("app.title"),
    logo: "MT",
    home: ROUTES[0]!.id,
    navItems,
    navLabel: t("nav.label"),
  })}${renderTabbar(route.id, undefined, { items: tabs, label: t("nav.label") })}`
  const topbar = root.querySelector("#topbar") as HTMLElement
  topbar.innerHTML = renderTopbar({
    title: t(route.title),
    actor: renderMailboxPicker(state),
  })
  const kit = topbar.querySelector<HTMLSelectElement>(".kit-switch")
  if (kit) kit.value = initialKit(window.location.search, KIT_KEY)
  const view = root.querySelector("#view") as HTMLElement
  view.innerHTML = `<div class="page-head"><h2>${escapeHtml(t(route.title))}</h2></div>${route.id === "more" ? renderSettings(settingsState) : renderBody(route.id, state)}`
}

async function refresh(saveFailed = false): Promise<void> {
  state = { kind: "loading" }
  paint()
  try {
    state = await loadMailboxes(chosenMailbox)
  } catch {
    state = { kind: "bridge-error" }
  }
  paint()
  if (routeFromHash(window.location.hash).id === "more") await refreshSettings(saveFailed)
}

async function refreshSettings(saveFailed = false): Promise<void> {
  try {
    settingsState = { kind: "ready", model: await loadSettingsModel(), ...(saveFailed ? { saveFailed } : {}) }
  } catch {
    settingsState = { kind: "error" }
  }
  paint()
}

async function save(patch: { connection?: string | null; mailbox?: string | null }): Promise<void> {
  if (settingsState.kind === "ready") settingsState = { ...settingsState, saving: true }
  paint()
  let failed = false
  try {
    await saveSettings(patch)
  } catch {
    failed = true
  }
  chosenMailbox = undefined
  await refresh(failed)
}

function onRoute(): void {
  paint()
  if (routeFromHash(window.location.hash).id === "more") void refreshSettings()
}

function bind(): void {
  root.addEventListener("change", event => {
    const target = event.target as HTMLSelectElement
    if (target.matches(".kit-switch")) applyKit(target.value, KIT_KEY)
    if (target.matches("[data-action=mailbox]")) {
      chosenMailbox = target.value
      void refresh()
    }
    if (target.matches("[data-action=connection]")) void save({ connection: target.value || null, mailbox: null })
    if (target.matches("[data-action=settings-mailbox]")) void save({ mailbox: target.value || null })
  })

  root.addEventListener("click", event => {
    const el = (event.target as HTMLElement).closest<HTMLElement>("[data-action]")
    if (!el) return
    if (el.dataset.action === "retry") void refresh()
    if (el.dataset.action === "go-sort") window.location.hash = "#/inbox"
    if (el.dataset.action === "open-connections" || el.dataset.action === "open-mailbox") {
      event.preventDefault()
      const href = el.getAttribute("href")
      if (href) openLink(href)
    }
  })

  window.addEventListener("hashchange", onRoute)
}

function start(): void {
  root = document.getElementById("root") as HTMLElement
  bind()
  boot()
}

function boot(): void {
  const locale = pickLocale(navigator.language)
  setLocale(locale)
  document.documentElement.lang = locale
  applyKit(initialKit(window.location.search, KIT_KEY), KIT_KEY)
  paint()
  connect()
    .then(() => refresh())
    .catch(() => {
      state = { kind: "bridge-error" }
      paint()
    })
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start)
else start()
