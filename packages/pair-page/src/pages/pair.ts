/**
 * `/pair` — first contact. Reads the offer from the fragment (what `agentproto
 * pair offer --qr` links to), runs the E2E handshake through the rendezvous,
 * asks the user to confirm the daemon's name and fingerprint, stores the
 * credential and opens the daemon's status page. With no offer, lists this
 * origin's pairing (one at most on a daemon origin).
 */

import {
  connect,
  inspectOffer,
  pairFromOffer,
  TunnelClientError,
  type PairCredential,
  type PendingPairingRecord,
} from "@agentproto/pairing"
import { daemonOrigin } from "../lib/host"
import { isOutdatedPairingError, statusPath } from "../lib/pair"
import { selectResumablePending } from "../lib/pending"
import { clearResume, forgetDaemonPairing, pageResumeStorage } from "../lib/resume"
import { pairingCompletePath, pairingFailed } from "../lib/status-target"
import {
  currentMode,
  forgetPairing,
  pairStore,
  pendingStore,
  postToWorker,
  recoveryStore,
  registerPairingWorker,
  serviceWorkersSupported,
} from "../lib/worker-client"
import { CredentialNotKeptError, ensurePersistence, putVerified, requestPersistence, STORAGE_WARNING, type PersistenceState } from "../lib/storage"
import { isTelegramWebview, stripTelegramParams } from "../lib/telegram"
import { otherWaysLink } from "../lib/status-text"
import { button, code, errorText, fingerprint, h, howToPair, linkButton, p, quietLink, render, row, shell } from "../ui/dom"
import { telegramEnv, telegramNotice } from "../ui/telegram"

const OFFER_PREFIX = "agentproto://pair?"

/**
 * Read the offer out of the fragment (`/pair#v=2&rv=…`) and wipe it from the
 * address bar and history right away, before anything else runs. The fragment
 * is the query string of an `agentproto://pair?…` offer; it never reached a
 * server.
 */
function takeOfferFromFragment(): string | null {
  // Telegram adds its own `tgWebApp*` parameters to the fragment: not part of the offer.
  const fragment = stripTelegramParams(window.location.hash)
  if (!fragment) return null
  window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search)
  return `${OFFER_PREFIX}${fragment}`
}

/** How this phone is listed on the daemon (`agentproto pair ls`). */
function deviceName(): string {
  const ua = navigator.userAgent
  const device = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Macintosh/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /Linux/.test(ua)
              ? "Linux"
              : null
  return device ? `${device} browser (${window.location.host})` : `browser@${window.location.host}`
}

function errorView(err: unknown): HTMLElement {
  const message = err instanceof Error ? err.message : String(err)
  if (err instanceof CredentialNotKeptError) {
    return shell(
      { eyebrow: "pairing not kept", title: "This browser did not keep the pairing", tone: "danger" },
      errorText(message),
      isTelegramWebview(telegramEnv())
        ? telegramNotice(window.location.origin + window.location.pathname)
        : p("Open the pairing link in Safari or Chrome instead of an in-app window."),
    )
  }
  if (isOutdatedPairingError(err)) {
    return shell(
      { eyebrow: "pairing failed", title: "This pairing link is from an older agentproto", tone: "danger" },
      errorText(message),
      p("Update agentproto on the computer, then get a new pairing link:"),
      ...howToPair(),
    )
  }
  let title = "Something went wrong"
  if (err instanceof TunnelClientError && err.code === "invalid_offer") title = "This pairing link is invalid or expired"
  if (err instanceof TunnelClientError && err.code === "pairing_failed") title = "Pairing failed"
  return shell(
    { eyebrow: "pairing failed", title, tone: "danger" },
    errorText(message),
    p("Pairing links are single-use and expire after a few minutes. Get a fresh one:"),
    ...howToPair(),
  )
}

/** The offer is for another daemon than this origin's (§5.8): refused before
 *  any network I/O, so the offer is still unspent on its own origin. */
function wrongAddressView(here: string, offered: string, offer: string): HTMLElement {
  const link = `${daemonOrigin(offered, window.location)}/pair#${offer.slice(OFFER_PREFIX.length)}`
  return shell(
    { eyebrow: "wrong address", title: "This pairing link is for a different daemon", tone: "danger" },
    p("This address pairs daemon ", code(here), " only. The QR you scanned is for daemon:"),
    fingerprint(offered),
    p("Nothing was saved. Open the pairing link on that daemon's own address:"),
    linkButton(`Open ${new URL(link).host}`, link),
  )
}

export function startPairPage(root: HTMLElement): void {
  const mode = currentMode()
  const show = (view: HTMLElement): void => render(root, view)

  // An offer link opened while this page is already showing is only a
  // fragment change (no load): start over so it is read like a fresh scan.
  window.addEventListener("hashchange", () => {
    if (stripTelegramParams(window.location.hash)) window.location.reload()
  })

  const inTelegram = isTelegramWebview(telegramEnv())
  const offer = takeOfferFromFragment()
  // Where to reopen this very page outside Telegram (the offer included, as
  // it was wiped from the address bar above).
  const externalUrl =
    window.location.origin + window.location.pathname + window.location.search + (offer ? `#${offer.slice(OFFER_PREFIX.length)}` : "")
  if (!serviceWorkersSupported()) {
    show(
      shell(
        { eyebrow: "agentproto pair", title: "This browser can't host the Control Center", tone: "danger" },
        p(
          "Pairing needs service workers, which this browser (or this private window) doesn't offer. Open the pairing link in Safari or Chrome.",
        ),
      ),
    )
    return
  }

  /** Delete every stale pending record reported by the selector. */
  const dropExpired = async (records: PendingPairingRecord[]): Promise<void> => {
    for (const record of records) await pendingStore().delete(record.id).catch(() => {})
  }

  /** The pending pairing to resume after a reload, if any (see selectResumablePending). */
  const resumablePending = async (): Promise<PendingPairingRecord | undefined> => {
    const records = await pendingStore().list().catch(() => [])
    const { resume, expired } = selectResumablePending(records, mode, Date.now())
    await dropExpired(expired)
    return resume
  }

  const loadHome = async (): Promise<void> => {
    // A handshake that was waiting for confirmation when this page was
    // reloaded/closed: resume it instead of showing "not paired". The
    // credential was persisted as a pending record, so nothing is lost.
    const pending = await resumablePending()
    if (pending) {
      show(waitingView(pending))
      await waitForApproval(pending)
      return
    }
    const pairings = await pairStore().list()
    persistence = await ensurePersistence(navigator.storage)
    if (persistence === "best-effort" && pairings.length > 0) {
      const storage = pageResumeStorage()
      for (const c of pairings) clearResume(storage, c.id)
    }
    const launch = new URLSearchParams(window.location.search).get("launch") === "1"
    // Home-screen launch with a single daemon: straight to it.
    if (launch && pairings.length === 1) {
      window.location.replace(statusPath(pairings[0]!.id))
      return
    }
    show(homeView(pairings))
  }

  let persistence: PersistenceState = "unknown"

  const homeView = (pairings: PairCredential[]): HTMLElement => {
    if (pairings.length === 0) {
      const title =
        mode.kind === "daemon"
          ? `Pair this phone with daemon ${mode.fingerprint}`
          : "Pair this phone with your agentproto daemon"
      return shell(
        { eyebrow: "not paired", title },
        inTelegram ? telegramNotice(externalUrl) : null,
        ...howToPair(),
      )
    }
    return shell(
      { eyebrow: "paired daemons", title: "Open the Control Center", tone: "ok" },
      persistence === "best-effort" ? errorText(STORAGE_WARNING) : null,
      h(
        "ul",
        { class: "list" },
        ...pairings.map(c =>
          h(
            "li",
            {},
            h("div", { class: "name" }, c.name),
            h("div", { class: "fp" }, c.fingerprint),
            row(
              button("Open", () => window.location.assign(statusPath(c.id))),
              button(
                "Forget",
                () => {
                  void forgetDaemonPairing(c.id, pageResumeStorage(), forgetPairing).then(loadHome)
                },
                { variant: "secondary" },
              ),
            ),
          ),
        ),
      ),
    )
  }

  const waitingView = (record: PendingPairingRecord): HTMLElement => {
    const daemon = record.credential
    return shell(
      { eyebrow: "waiting for confirmation", title: `Approve this phone on ${daemon.name}`, tone: "warn" },
      p("On the computer, compare this code with the one shown in agentproto config:"),
      h("div", { class: "fingerprint" }, code(record.code)),
      p("Daemon:"),
      fingerprint(daemon.fingerprint),
      p(
        "Then confirm it in the Remote tab of agentproto config. Nothing is saved on this phone until then. This page can be reloaded or reopened; it will keep waiting.",
      ),
      quietLink(otherWaysLink("en")),
    )
  }

  const waitForApproval = async (record: PendingPairingRecord): Promise<void> => {
    const credential = record.credential
    const expiresAt = new Date(record.expiresAt)
    const client = connect(credential, {
      handshakeTimeoutMs: 5_000,
      reconnectMinMs: 500,
      reconnectMaxMs: 3_000,
      requestWaitMs: 15_000,
    })
    try {
      for (;;) {
        if (Date.now() >= expiresAt.getTime()) {
          throw new TunnelClientError(
            "pairing_failed",
            "this pairing request expired before it was confirmed; get a fresh QR from the computer",
          )
        }
        try {
          await client.ready()
          break
        } catch (err) {
          const terminal =
            err instanceof TunnelClientError &&
            (err.code === "revoked" || err.code === "protocol_outdated" || err.code === "closed")
          if (terminal) throw err
          // Still pending on the daemon: retry until the offer expires.
          await new Promise(resolve => setTimeout(resolve, 1_000))
        }
      }
      // The daemon opened a reconnect channel: the pairing is confirmed. Only
      // now is it promoted from the pending store to a real credential.
      await putVerified(pairStore(), credential)
      // The recovery secret, in its redundant homes (cookie + IndexedDB). A
      // failure here only costs the QR-less recovery, never the pairing.
      if (record.recovery) await recoveryStore().put(record.recovery).catch(() => {})
      client.close()
      await pendingStore().delete(credential.id).catch(() => {})
      const reg = await registerPairingWorker(credential.id)
      // A worker already running for this daemon (a re-pair after a revoke
      // or an outdated pairing) still holds the old credential's client.
      postToWorker(reg, { type: "agentproto-pair:reset" })
      // Always go through the status page: it shows the storage warning when
      // needed and then opens the remembered app (if any).
      window.location.replace(pairingCompletePath(credential.id, pageResumeStorage(), Date.now()))
    } catch (err) {
      client.close()
      // The attempt is dead (expired, revoked, declined, outdated, or the
      // credential was not kept): drop its pending record and the remembered
      // app path so nothing is left behind.
      await pendingStore().delete(credential.id).catch(() => {})
      pairingFailed(pageResumeStorage(), credential.id)
      show(errorView(err))
    }
  }


  if (!offer) {
    show(shell({ eyebrow: "agentproto pair", title: "Loading…" }))
    void loadHome().catch(err => show(errorView(err)))
    return
  }

  let started = false
  const runPairing = (offer: string): void => {
    if (started) return
    started = true
    let offerId: string | undefined
    void (async () => {
    try {
      // Ask the browser to keep this origin's data before anything is stored.
      // Not awaited: some browsers prompt for it, and the offer is ticking.
      void requestPersistence(navigator.storage)
      // No network: parse and validate what the QR says.
      const info = await inspectOffer(offer)
      offerId = info.fingerprint
      if (mode.kind === "daemon" && info.fingerprint !== mode.fingerprint) {
        show(wrongAddressView(mode.fingerprint, info.fingerprint, offer))
        return
      }
      show(
        shell(
          { eyebrow: "pairing", title: "Reaching the daemon…", tone: "warn" },
          p("The link names this daemon:"),
          fingerprint(info.fingerprint),
          p("Running the end-to-end handshake through the rendezvous."),
        ),
      )
      const pending = await pairFromOffer(offer, { store: pairStore(), recoveryStore: recoveryStore(), clientName: deviceName() })
      // The handshake verified the daemon against the offer's key; checked
      // again anyway so nothing foreign can reach the store.
      if (mode.kind === "daemon" && pending.daemon.fingerprint !== mode.fingerprint) {
        pending.cancel()
        show(wrongAddressView(mode.fingerprint, pending.daemon.fingerprint, offer))
        return
      }
      // Build the credential NOW (the pair root is what the handshake derived)
      // and persist it as a pending record BEFORE waiting, so a reload, a
      // discarded tab or a killed webview during the confirmation window can
      // resume instead of losing the half-made pairing. This grants nothing:
      // the daemon refuses every request on it until it is confirmed.
      const credential = await pending.credential()
      const record: PendingPairingRecord = {
        id: credential.id,
        credential,
        expiresAt: info.expiresAt.toISOString(),
        code: pending.code,
        clientFingerprint: pending.clientFingerprint,
        ...(pending.recovery ? { recovery: pending.recovery } : {}),
        createdAt: new Date().toISOString(),
      }
      // Best-effort: failing to persist only costs the reload resume, never
      // the pairing while this page stays open.
      await pendingStore().put(record).catch(() => {})
      show(waitingView(record))
      await waitForApproval(record)
    } catch (err) {
      if (offerId) pairingFailed(pageResumeStorage(), offerId)
      show(errorView(err))
    }
  })()
  }

  // In a Telegram webview the pairing would not outlive the window, and the
  // offer is single-use: say so first, and only spend it here on request.
  if (inTelegram) {
    show(
      shell(
        { eyebrow: "pairing", title: "Open this link in your browser", tone: "warn" },
        telegramNotice(externalUrl, [
          button("Continue in this window anyway", () => runPairing(offer), { variant: "secondary" }),
        ]),
      ),
    )
    return
  }
  runPairing(offer)
}
