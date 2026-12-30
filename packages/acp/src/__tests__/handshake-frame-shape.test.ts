import { describe, expect, it } from "vitest"
import { connect } from "./e2e-harness.js"
import {
  E2eError,
  clientHandshakeOverSink,
  daemonHandshakeOverSink,
  type E2eKeys,
} from "../tunnel/e2e.js"
import { acceptSinkE2E, connectSinkE2E } from "../tunnel/tunnel-e2e.js"
import type { TunnelFrame } from "../tunnel/frames.js"

const KEYS: E2eKeys = { sendKey: new Uint8Array(32), recvKey: new Uint8Array(32) }

const BAD_FRAMES: Array<[string, Record<string, unknown>]> = [
  ["missing d", { t: "e2e_handshake" }],
  ["number d", { t: "e2e_handshake", d: 42 }],
  ["null d", { t: "e2e_handshake", d: null }],
  ["object d", { t: "e2e_handshake", d: { a: 1 } }],
  ["array d", { t: "e2e_handshake", d: [1, 2, 3] }],
  ["non-base64 string d", { t: "e2e_handshake", d: "not base64!!!" }],
  ["non-string t", { t: 42, d: "AAAA" }],
]

function frame(value: Record<string, unknown>): TunnelFrame {
  return value as unknown as TunnelFrame
}

async function withUncaught<T>(run: () => Promise<T>): Promise<{ value: T; uncaught: unknown[] }> {
  const uncaught: unknown[] = []
  const onUncaught = (err: unknown): void => {
    uncaught.push(err)
  }
  process.on("uncaughtException", onUncaught)
  try {
    const value = await run()
    await Promise.resolve()
    await Promise.resolve()
    return { value, uncaught }
  } finally {
    process.off("uncaughtException", onUncaught)
  }
}

describe("malformed handshake frames fail normally", () => {
  it("clientHandshakeOverSink rejects with a typed decode error and closes", async () => {
    for (const [label, bad] of BAD_FRAMES) {
      const { a, b } = connect()
      const { value: err, uncaught } = await withUncaught(async () => {
        let derived = false
        const pending = clientHandshakeOverSink(
          a,
          new Uint8Array([1]),
          () => {
            derived = true
            return KEYS
          },
          { timeoutMs: 200 },
        ).catch((e: unknown) => e)
        b.send(frame(bad))
        const result = await pending
        expect(derived, label).toBe(false)
        return result
      })
      expect(err, label).toBeInstanceOf(E2eError)
      expect((err as E2eError).code, label).toBe("decode")
      expect(uncaught, label).toEqual([])
      expect(a.isOpen, label).toBe(false)
      expect(b.isOpen, label).toBe(false)
    }
  })

  it("daemonHandshakeOverSink rejects with a typed decode error and closes", async () => {
    for (const [label, bad] of BAD_FRAMES) {
      const { a, b } = connect()
      const { value: err, uncaught } = await withUncaught(async () => {
        let responded = false
        const pending = daemonHandshakeOverSink(
          b,
          () => {
            responded = true
            return { reply: new Uint8Array([2]), keys: KEYS }
          },
          { timeoutMs: 200 },
        ).catch((e: unknown) => e)
        a.send(frame(bad))
        const result = await pending
        expect(responded, label).toBe(false)
        return result
      })
      expect(err, label).toBeInstanceOf(E2eError)
      expect((err as E2eError).code, label).toBe("decode")
      expect(uncaught, label).toEqual([])
      expect(a.isOpen, label).toBe(false)
      expect(b.isOpen, label).toBe(false)
    }
  })

  it("connectSinkE2E rejects with a typed decode error and closes", async () => {
    for (const [label, bad] of BAD_FRAMES) {
      const { a, b } = connect()
      const { value: err, uncaught } = await withUncaught(async () => {
        let derived = false
        const pending = connectSinkE2E(
          a,
          new Uint8Array([1]),
          async () => {
            derived = true
            return KEYS
          },
          { timeoutMs: 200 },
        ).catch((e: unknown) => e)
        b.send(frame(bad))
        const result = await pending
        expect(derived, label).toBe(false)
        return result
      })
      expect(err, label).toBeInstanceOf(E2eError)
      expect((err as E2eError).code, label).toBe("decode")
      expect(uncaught, label).toEqual([])
      expect(a.isOpen, label).toBe(false)
      expect(b.isOpen, label).toBe(false)
    }
  })

  it("acceptSinkE2E rejects with a typed decode error and closes", async () => {
    for (const [label, bad] of BAD_FRAMES) {
      const { a, b } = connect()
      const { value: err, uncaught } = await withUncaught(async () => {
        let responded = false
        const pending = acceptSinkE2E(
          a,
          async () => {
            responded = true
            return { reply: new Uint8Array([2]), keys: KEYS }
          },
          { timeoutMs: 200 },
        ).catch((e: unknown) => e)
        b.send(frame(bad))
        const result = await pending
        expect(responded, label).toBe(false)
        return result
      })
      expect(err, label).toBeInstanceOf(E2eError)
      expect((err as E2eError).code, label).toBe("decode")
      expect(uncaught, label).toEqual([])
      expect(a.isOpen, label).toBe(false)
      expect(b.isOpen, label).toBe(false)
    }
  })
})
