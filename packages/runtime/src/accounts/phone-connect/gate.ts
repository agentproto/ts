/**
 * The door, whole: a listener on a port of its own, the provisioned address in
 * front of it, and the trial page behind it. Opened by a gesture, closed by any
 * of the exits of {@link ./address.ts}. Closing the door closes the port too.
 *
 * Nothing here reads a request to decide what to open or where: the listener's
 * port is chosen by this machine, the page's links are prepared locally, and the
 * tunnel's target is fixed to that port on the loopback address.
 */

import { createGateAddress, type CloseReason, type GateAddress, type GateAddressOptions, type GateAddressState } from "./address.js"
import { startGateListener, type GateListener } from "./listener.js"
import { prepareTestRequest, renderTestPage, type PrepareTestRequestOptions } from "./test-page.js"

export interface PhoneConnectGateOptions extends Omit<GateAddressOptions, "onClosing"> {
  readonly page?: PrepareTestRequestOptions
  /** Load Telegram's client library on the page. Default true. */
  readonly telegramScript?: boolean
  readonly maxRequestsPerMinute?: number
}

export interface OpenedGate {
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

export function createPhoneConnectGate(opts: PhoneConnectGateOptions): PhoneConnectGate {
  let listener: GateListener | undefined
  let opening: { promise: Promise<OpenedGate>; generation: number } | undefined
  let opened: OpenedGate | undefined
  /** Bumped by every close: an opening that began before it must not go on. */
  let generation = 0
  let closingGate: Promise<void> | undefined
  const closings = new Set<Promise<void>>()
  const closeListener = (l: GateListener | undefined): void => {
    if (!l) return
    const c = l.close().finally(() => closings.delete(c))
    closings.add(c)
  }

  // The address closes first on every exit; its hook takes the port down with it.
  const address: GateAddress = createGateAddress({
    ...opts,
    onClosing: () => {
      generation++
      const l = listener
      listener = undefined
      opened = undefined
      closeListener(l)
    },
  })

  const gate: PhoneConnectGate = {
    open(): Promise<OpenedGate> {
      const myGeneration = generation
      // A gesture during a close waits for the close to finish: nothing of the old door is shared.
      if (closingGate) return closingGate.then(() => (generation === myGeneration ? gate.open() : Promise.reject(new Error("phone-connect: the door was closed while opening"))))
      if (opened && address.isCurrent(opened.operationId)) return Promise.resolve(opened)
      if (opening) {
        // An opening that began before a close is over: wait for it to unwind, then open anew, unless closed again since.
        if (opening.generation === generation) return opening.promise
        const again = (): Promise<OpenedGate> =>
          generation === myGeneration ? gate.open() : Promise.reject(new Error("phone-connect: the door was closed while opening"))
        return opening.promise.then(again, again)
      }
      const run = (async (): Promise<OpenedGate> => {
        const request = prepareTestRequest(opts.page)
        const telegramScript = opts.telegramScript !== false
        const l = await startGateListener({
          daemonPorts: opts.daemonPorts,
          renderPage: nonce => renderTestPage(request, { nonce, telegramScript }),
          telegramScript,
          ...(opts.maxRequestsPerMinute ? { maxRequestsPerMinute: opts.maxRequestsPerMinute } : {}),
        })
        // A close that landed while the port was being opened: do not go on.
        if (generation !== myGeneration) {
          await l.close()
          throw new Error("phone-connect: the door was closed while opening")
        }
        listener = l
        try {
          const a = await address.open({ host: "127.0.0.1", port: l.port })
          // Closed while the address was being made: do not serve.
          if (listener !== l) {
            await address.close("cancelled")
            throw new Error("phone-connect: the door was closed while opening")
          }
          l.setPublicHost(a.host)
          opened = { operationId: a.operationId, publicUrl: a.publicUrl, expiresAt: a.expiresAt, resumeMarker: request.resumeMarker }
          return opened
        } catch (err) {
          if (listener === l) listener = undefined
          await l.close()
          throw err
        }
      })().finally(() => {
        if (opening?.promise === run) opening = undefined
      })
      opening = { promise: run, generation: myGeneration }
      return run
    },
    close(reason) {
      generation++
      const run = doClose(reason).finally(() => {
        if (closingGate === run) closingGate = undefined
      })
      closingGate = run
      return run
    },
    state: () => address.state(),
  }

  async function doClose(reason: CloseReason): Promise<void> {
    await address.close(reason)
    const l = listener
    listener = undefined
    opened = undefined
    closeListener(l)
    // An opening still starting its port finishes by closing it; the door is closed once that is done.
    await opening?.promise.catch(() => {})
    await Promise.all([...closings])
  }
  return gate
}
