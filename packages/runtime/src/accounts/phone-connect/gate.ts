/**
 * The door, whole: a listener on a port of its own, the provisioned address in
 * front of it, and the trial page behind it. Opened by a gesture, closed by any
 * of the exits of {@link ./address.ts}. Closing the door closes the port too.
 *
 * Nothing here reads a request to decide what to open or where: the listener's
 * port is chosen by this machine and the page's links are prepared locally. The
 * tunnel's target is asked of the service, which has the last word on it: so the
 * door is only open once its public address has given an answer that nothing but
 * this listener knows.
 */

import { randomBytes } from "node:crypto"

import { createGateAddress, type CloseReason, type GateAddress, type GateAddressOptions, type GateAddressState } from "./address.js"
import { startGateListener, type GateChallenge, type GateListener } from "./listener.js"
import { prepareTestRequest, renderTestPage, type PrepareTestRequestOptions } from "./test-page.js"

export interface PhoneConnectGateOptions extends Omit<GateAddressOptions, "onClosing" | "challenge"> {
  readonly page?: PrepareTestRequestOptions
  /** Load Telegram's client library on the page. Default true. */
  readonly telegramScript?: boolean
  readonly maxRequestsPerMinute?: number
}

export interface OpenedGate {
  /** For the private link only: never in the public page or a log. */
  readonly operationId: string
  readonly publicUrl: string
  readonly expiresAt: number
  /** The reference the page shows. */
  readonly resumeMarker: string
}

export interface PhoneConnectGate {
  open(): Promise<OpenedGate>
  close(reason: CloseReason): Promise<void>
  state(): GateAddressState
}

/** One gesture. It owns its port, from the moment it is asked for. */
interface Opening {
  readonly listener: Promise<GateListener>
  /** The listener, once its port is open. */
  up?: GateListener
  promise?: Promise<OpenedGate>
  opened?: OpenedGate
  /** Set as soon as the opening is over: resolved when its port is closed. */
  portClosed?: Promise<void>
}

export function createPhoneConnectGate(opts: PhoneConnectGateOptions): PhoneConnectGate {
  let current: Opening | undefined

  /** The opening is over and its port goes, whether it is open or still being opened. */
  const takeDown = (o: Opening): Promise<void> => (o.portClosed ??= o.listener.then(l => l.close()).catch(() => {}))

  // The port goes with the address on every exit. An address operation only exists for the current opening.
  const address: GateAddress = createGateAddress({
    ...opts,
    onClosing: () => {
      if (current) void takeDown(current)
    },
    challenge: host => {
      const c: GateChallenge = { path: `/${randomBytes(24).toString("base64url")}`, answer: randomBytes(32).toString("base64url") }
      current?.up?.setPublicHost(host)
      current?.up?.setChallenge(c)
      return c
    },
  })

  const close = async (reason: CloseReason): Promise<void> => {
    const port = current && takeDown(current)
    await Promise.all([address.close(reason), port])
  }

  const run = async (o: Opening, resumeMarker: string): Promise<OpenedGate> => {
    try {
      const l = (o.up = await o.listener)
      if (o.portClosed) throw new Error("phone-connect: the door was closed while opening")
      const a = await address.open({ host: "127.0.0.1", port: l.port })
      // Closed while the address was being made: do not serve.
      if (o.portClosed || !address.isCurrent(a.operationId)) throw new Error("phone-connect: the door was closed while opening")
      l.setChallenge(null)
      return (o.opened = { operationId: a.operationId, publicUrl: a.publicUrl, expiresAt: a.expiresAt, resumeMarker })
    } catch (err) {
      if (!o.portClosed) await address.close("start_failed")
      await takeDown(o)
      throw err
    }
  }

  return {
    async open() {
      if (current?.promise && !current.portClosed) {
        if (!current.opened || address.isCurrent(current.opened.operationId)) return current.promise
        // over, and its timers have not run yet
        void close("lease_expired")
      }
      const request = prepareTestRequest(opts.page)
      const telegramScript = opts.telegramScript !== false
      const o: Opening = {
        listener: startGateListener({
          daemonPorts: opts.daemonPorts,
          renderPage: nonce => renderTestPage(request, { nonce, telegramScript }),
          telegramScript,
          isLive: () => o.opened !== undefined && !o.portClosed && address.isCurrent(o.opened.operationId),
          ...(opts.maxRequestsPerMinute ? { maxRequestsPerMinute: opts.maxRequestsPerMinute } : {}),
        }),
      }
      current = o
      return (o.promise = run(o, request.resumeMarker))
    },
    close,
    state: () => address.state(),
  }
}
