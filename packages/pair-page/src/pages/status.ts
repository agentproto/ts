/**
 * `/d/<id>` — the state page for one paired daemon: registers the pairing's
 * service worker, follows its tunnel state (the worker owns the one
 * connection; this page only asks it), and opens the Control Center as soon
 * as the tunnel is up. The worker sends the Control Center back here when the
 * daemon goes offline, revokes this device, or the pairing is outdated.
 *
 * Also catches `/d/<id>/…` loaded while no worker controls it (first visit in
 * a new tab, site data cleared): the worker is installed, then the same URL is
 * loaded again through it.
 */

import { daemonOrigin } from "../lib/host"
import { controlCenterUrl, isPairWorkerStatus, isPairingId, pairingScope, shouldAttemptRecovery, type PairState } from "../lib/pair"
import {
  currentMode,
  forgetPairing,
  pairStore,
  postToWorker,
  recoveryStore,
  registerPairingWorker,
  serviceWorkersSupported,
} from "../lib/worker-client"
import { describePersistence, ensurePersistence, type PersistenceState } from "../lib/storage"
import { handoffLooped } from "../lib/redirect-guard"
import { currentLang } from "../lib/lang"
import { statusText } from "../lib/status-text"
import { isTelegramWebview, telegramLanguage } from "../lib/telegram"
import { button, code, errorText, fingerprint, howToPair, linkButton, p, render, shell } from "../ui/dom"
import { telegramEnv, telegramNotice } from "../ui/telegram"

/** How often to ask the worker for its state. Each message also keeps a worker
 *  that would otherwise idle out alive while this page waits on it. */
const POLL_MS = 2_500

const WARNED_KEY = "agentproto-pair:storage-warned"

type View = { state: PairState | "loading" | "error" | "stuck"; error?: { code: string; message: string } }

/** Only ever send the user back inside this pairing's own scope. */
function resolveNext(id: string, fromQuery: string | null, here: string | null): string {
  for (const candidate of [fromQuery, here]) {
    if (candidate && candidate.startsWith(pairingScope(id)) && !candidate.includes("//")) return candidate
  }
  return controlCenterUrl(id)
}

function isPairState(s: string | null): s is PairState {
  return (
    s === "connecting" ||
    s === "open" ||
    s === "offline" ||
    s === "revoked" ||
    s === "not_paired" ||
    s === "outdated"
  )
}

function safeSessionStorage(): Storage | undefined {
  try {
    return window.sessionStorage
  } catch {
    return undefined
  }
}

export function startStatusPage(root: HTMLElement, id: string, deep: boolean): void {
  const lang = currentLang(telegramLanguage(telegramEnv()))
  const text = statusText(lang)
  if (typeof document !== "undefined") document.documentElement.lang = lang
  let name: string | null = null
  let fp: string | null = null
  let reg: ServiceWorkerRegistration | null = null
  let storageNote: string | null = null
  let persistence: PersistenceState = "unknown"
  let nextUrl = controlCenterUrl(id)

  const forget = async (): Promise<void> => {
    await forgetPairing(id)
    window.location.replace("/pair")
  }

  // The worker answers every POLL_MS with the same state most of the time.
  // Rebuilding the view on each answer would swap the buttons out from under
  // a tap, so draw only when what's shown changes.
  let shown = ""
  const draw = (view: View): void => {
    const key = JSON.stringify([view.state, view.error?.message ?? "", name, fp, storageNote, persistence])
    if (key === shown) return
    shown = key
    const daemon = name ?? text.daemonFallback
    const warn = persistence === "best-effort" ? errorText(text.storageWarning) : null
    const inTelegram = isTelegramWebview(telegramEnv())
    switch (view.state) {
      case "loading":
      case "connecting":
      case "closed":
        render(
          root,
          shell(
            { eyebrow: text.connecting.eyebrow, title: text.connecting.title(daemon), tone: "warn" },
            fp ? fingerprint(fp) : null,
            p(text.connecting.body),
            warn,
          ),
        )
        return
      case "open":
        render(
          root,
          shell(
            { eyebrow: text.open.eyebrow, title: text.open.title(daemon), tone: "ok" },
            warn ?? p(text.open.opening),
            warn ? linkButton(text.open.openControlCenter, nextUrl) : null,
          ),
        )
        return
      case "stuck":
        // The tunnel is open but the navigation to the page did not leave this
        // status page (an embedded webview that does not route it through the
        // worker). Say so, instead of repeating "Opening…" for good.
        render(
          root,
          shell(
            { eyebrow: text.stuck.eyebrow, title: text.stuck.title(daemon), tone: "warn" },
            p(text.stuck.body),
            warn,
            inTelegram ? telegramNotice(location.origin + nextUrl, [], lang) : linkButton(text.stuck.openPage, nextUrl),
          ),
        )
        return
      case "offline":
        render(
          root,
          shell(
            { eyebrow: text.offline.eyebrow, title: text.offline.title(daemon), tone: "danger" },
            p(text.offline.bodyBefore, code("agentproto serve"), text.offline.bodyAfter),
            view.error ? errorText(view.error.message) : null,
            warn,
            button(text.offline.retryNow, () => reg && postToWorker(reg, { type: "agentproto-pair:reconnect" }), {
              variant: "secondary",
            }),
          ),
        )
        return
      case "revoked":
        render(
          root,
          shell(
            { eyebrow: text.revoked.eyebrow, title: text.revoked.title(daemon), tone: "danger" },
            p(text.revoked.body),
            ...howToPair(lang),
            button(text.revoked.forgetDaemon, () => void forget(), { variant: "danger" }),
          ),
        )
        return
      case "outdated":
        render(
          root,
          shell(
            { eyebrow: text.outdated.eyebrow, title: text.outdated.title, tone: "danger" },
            p(text.outdated.body(daemon)),
            ...howToPair(lang),
            button(text.outdated.forgetOldPairing, () => void forget(), { variant: "danger" }),
          ),
        )
        return
      case "not_paired":
        render(
          root,
          shell(
            { eyebrow: text.notPaired.eyebrow, title: text.notPaired.title },
            inTelegram ? telegramNotice(window.location.href, [], lang) : null,
            p(text.notPaired.body),
            warn,
            storageNote ? p(code(storageNote)) : null,
            ...howToPair(lang),
            button(text.notPaired.pairAgain, () => window.location.assign("/pair")),
            button(text.notPaired.seePairedDaemons, () => window.location.assign("/pair"), { variant: "secondary" }),
          ),
        )
        return
      case "error":
        render(
          root,
          shell(
            { eyebrow: text.error.eyebrow, title: text.error.title, tone: "danger" },
            errorText(view.error?.message ?? text.error.unknownError),
          ),
        )
        return
    }
  }

  if (!isPairingId(id)) {
    draw({ state: "not_paired" })
    return
  }
  const mode = currentMode()
  if (mode.kind === "daemon" && mode.fingerprint !== id) {
    // §5.8: this origin never holds or uses another daemon's credential.
    const link = `${daemonOrigin(id, window.location)}/d/${id}`
    render(
      root,
      shell(
        { eyebrow: text.wrongAddress.eyebrow, title: text.wrongAddress.title, tone: "danger" },
        p(
          text.wrongAddress.bodyBefore,
          code(mode.fingerprint),
          text.wrongAddress.bodyBetween,
          code(id),
          text.wrongAddress.bodyAfter,
        ),
        linkButton(text.wrongAddress.openHost(new URL(link).host), link),
      ),
    )
    return
  }
  if (!serviceWorkersSupported()) {
    draw({ state: "error", error: { code: "unsupported", message: text.error.noServiceWorkers } })
    return
  }

  const search = new URLSearchParams(window.location.search)
  const hinted = search.get("state")
  draw({ state: isPairState(hinted) ? hinted : "loading" })
  const next = resolveNext(id, search.get("next"), deep ? window.location.pathname + window.location.search : null)

  nextUrl = next
  let stopped = false
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    const status = event.data
    if (stopped || !isPairWorkerStatus(status) || status.id !== id) return
    if (status.daemonName) name = status.daemonName
    draw(status.error ? { state: status.state, error: status.error } : { state: status.state })
    if (status.state === "not_paired" && storageNote === null) {
      // Recovery was attempted (see the open path) and there is nothing left to
      // reattach: keep the diagnostic the "not paired" screen shows.
      void describePersistence(navigator.storage).then(note => {
        storageNote = note
        if (!stopped) draw({ state: "not_paired" })
      })
    }
    if (status.state === "open") {
      stopped = true
      // A browser that may erase the pairing: show the warning once per tab
      // session instead of passing straight through it.
      const ss = safeSessionStorage()
      if (persistence === "best-effort" && ss && !ss.getItem(WARNED_KEY)) {
        ss.setItem(WARNED_KEY, "1")
        draw({ state: "open" })
        return
      }
      if (handoffLooped(safeSessionStorage(), id, next)) draw({ state: "stuck" })
      else window.location.replace(next)
    }
  })
  window.addEventListener("online", () => {
    if (reg) postToWorker(reg, { type: "agentproto-pair:reconnect" })
  })

  void (async () => {
    // Every open: ask the browser to keep this origin's data, and keep the answer.
    persistence = await ensurePersistence(navigator.storage)
    const credential = await pairStore().get(id)
    if (stopped) return
    if (!credential) {
      storageNote = await describePersistence(navigator.storage)
      // A missing credential is not decisive: the browser may have lost its
      // IndexedDB entry while keeping the recovery secret, and the worker can
      // reattach QR-lessly. Only "neither" means the phone must pair again.
      const hasRecovery = (await recoveryStore().get(id).catch(() => undefined)) !== undefined
      if (!shouldAttemptRecovery(false, hasRecovery)) {
        draw({ state: "not_paired" })
        return
      }
      // Let the worker try the recovery path; it reports not_paired if the
      // daemon has no live pairing to reattach (revoked/expired).
      draw({ state: "connecting" })
    } else {
      name = credential.name
      fp = credential.fingerprint
    }
    reg = await registerPairingWorker(id)
    if (stopped) return
    const poll = (): void => {
      if (reg) postToWorker(reg, { type: "agentproto-pair:status" })
    }
    poll()
    setInterval(poll, POLL_MS)
  })().catch(err => {
    if (!stopped) draw({ state: "error", error: { code: "error", message: err instanceof Error ? err.message : String(err) } })
  })
}
