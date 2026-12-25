import "./style.css"
import { applyKit, initialKit, renderShell, renderTopbar, renderTabbar, escapeHtml } from "@agentproto/app-shell"
import { connect, openLink } from "./bridge.js"
import { loadMailboxes, loadRules, loadSettingsModel, loadThread, loadWaiting, saveSettings, searchMail } from "./mail.js"
import { renderInbox, type InboxState } from "./pages/inbox.js"
import { renderRules, type RulesState } from "./pages/rules.js"
import { renderSearch, type SearchState } from "./pages/search.js"
import { renderSettings, type SettingsState } from "./pages/settings.js"
import { renderThread, type ThreadState } from "./pages/thread.js"
import { ROUTES, routeFromHash, routeParam } from "./routes.js"
import { pickLocale, setLocale, t } from "./strings/index.js"
import { renderBody, renderMailboxPicker, renderMailboxRights, type ScreenState } from "./view.js"

const KIT_KEY = "mail-triage-kit"
let root: HTMLElement

let state: ScreenState = { kind: "loading" }
let chosenMailbox: string | undefined
let settingsState: SettingsState = { kind: "loading" }
let inboxState: InboxState = { kind: "loading" }
let rulesState: RulesState = { kind: "loading" }
let threadState: ThreadState = { kind: "loading" }
let searchState: SearchState = { kind: "idle" }

/**
 * The global state comes first. A bridge failure replaces every page, so none
 * stays on a skeleton. A missing or silent mailbox replaces "To answer" (it
 * depends on the mailbox) and tops "Rules" as a banner (it reads the app's own
 * data). Settings is where a missing mailbox gets fixed, so it keeps its own
 * states. With a mailbox, "To answer" and "Rules" open on its rights.
 */
function renderPage(id: string): string {
  const broken = state.kind === "bridge-error"
  const mailboxProblem = state.kind === "no-mailbox" || state.kind === "unreachable"
  if (id === "more") return broken ? renderBody(id, state) : renderSettings(settingsState)
  if (broken) return renderBody(id, state)
  if (id === "inbox") return mailboxProblem ? renderBody(id, state) : `${renderMailboxRights(state)}${renderInbox(inboxState)}`
  if (id === "rules") return `${mailboxProblem ? renderBody(id, state) : renderMailboxRights(state)}${renderRules(rulesState)}`
  if (id === "thread" || id === "search") {
    if (state.kind !== "ready") return renderBody(id, state)
    return id === "thread" ? renderThread(threadState) : renderSearch(searchState)
  }
  return renderBody(id, state)
}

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
  view.innerHTML = `<div class="page-head"><h2>${escapeHtml(t(route.title))}</h2><a class="tiny" href="#/search" data-action="go-search">${escapeHtml(t("nav.search"))}</a></div>${renderPage(route.id)}`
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
  else await loadRoute()
}

async function loadRoute(): Promise<void> {
  const id = routeFromHash(window.location.hash).id
  if (id === "inbox") {
    inboxState = { kind: "loading" }
    paint()
    try {
      inboxState = { kind: "ready", waiting: await loadWaiting() }
    } catch {
      inboxState = { kind: "error" }
    }
    paint()
  } else if (id === "rules") {
    rulesState = { kind: "loading" }
    paint()
    try {
      rulesState = { kind: "ready", rules: await loadRules() }
    } catch {
      rulesState = { kind: "error" }
    }
    paint()
  } else if (id === "thread" && state.kind === "ready") {
    const threadId = routeParam(window.location.hash)
    const mailbox = state.current
    threadState = { kind: "loading" }
    paint()
    try {
      if (!threadId) throw new Error("no thread")
      threadState = { kind: "ready", thread: await loadThread(state, threadId), mailbox }
    } catch {
      threadState = { kind: "error" }
    }
    paint()
  }
}

async function runSearch(query: string): Promise<void> {
  if (state.kind !== "ready" || query.trim() === "") return
  searchState = { kind: "loading", query }
  paint()
  try {
    searchState = { kind: "ready", query, result: await searchMail(state, query) }
  } catch {
    searchState = { kind: "error", query }
  }
  paint()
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
  else void loadRoute()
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

  root.addEventListener("submit", event => {
    const form = event.target as HTMLFormElement
    if (!form.matches("[data-action=search]")) return
    event.preventDefault()
    void runSearch((form.elements.namedItem("q") as HTMLInputElement).value)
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
