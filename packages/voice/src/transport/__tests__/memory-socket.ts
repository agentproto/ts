import type { ClientSocket } from "../client.js"
import type { WireSocket } from "../server.js"

/** An in-memory socket pair: the server end and the client end, delivering in a microtask. */
export function memorySocketPair() {
  const clientListeners: Record<string, Array<(ev: { data: unknown }) => void>> = {}
  const serverListeners: { message: Array<(d: Uint8Array, bin: boolean) => void>; close: Array<() => void>; error: Array<(e: Error) => void> } = { message: [], close: [], error: [] }
  const wire = { toServer: [] as Array<string | Uint8Array>, toClient: [] as Array<string | Uint8Array> }
  let open = true
  const fireClient = (type: string, data?: unknown) => clientListeners[type]?.forEach(cb => cb({ data }))
  const closeBoth = () => {
    if (!open) return
    open = false
    queueMicrotask(() => {
      serverListeners.close.forEach(cb => cb())
      fireClient("close")
    })
  }

  let silenced = false
  const silence = () => void (silenced = true)
  const server: WireSocket = {
    get readyState() {
      return open ? 1 : 3
    },
    send(data) {
      if (silenced) return
      wire.toClient.push(data)
      queueMicrotask(() => fireClient("message", typeof data === "string" ? data : data.slice().buffer))
    },
    close: () => void (!silenced && closeBoth()),
    on(event: string, cb: never) {
      if (event === "message") serverListeners.message.push(cb)
      else if (event === "error") serverListeners.error.push(cb)
      else serverListeners.close.push(cb)
    },
  }
  const client: ClientSocket = {
    binaryType: "blob",
    send(data) {
      const isText = typeof data === "string"
      const bytes = isText ? new TextEncoder().encode(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)) : new Uint8Array(data)
      wire.toServer.push(isText ? data : bytes)
      queueMicrotask(() => serverListeners.message.forEach(cb => cb(bytes, !isText)))
    },
    close: () => closeBoth(),
    addEventListener(type: string, cb: never) {
      ;(clientListeners[type] ??= []).push(cb)
    },
  }
  return { server, client, wire, silence, serverError: (e: Error) => serverListeners.error.forEach(cb => cb(e)) }
}
