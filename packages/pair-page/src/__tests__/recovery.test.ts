import { describe, expect, it } from "vitest"
import type { RecoveryRecord } from "@agentproto/pairing"
import { createCookieRecoveryStore, recoveryCookieName } from "../lib/recovery"

const FP = "ae5be03faa146dd70123456789abcdef"
const record: RecoveryRecord = {
  v: 1,
  fingerprint: FP,
  name: "daemon",
  clientName: "phone",
  daemonX25519Pub: "x",
  daemonEd25519Pub: "e",
  rendezvousUrl: "wss://rdv.example/v1",
  secret: "s".repeat(43),
}

function fakeCookieStore() {
  const jar = new Map<string, { value: string; opts: Record<string, unknown> }>()
  return {
    jar,
    api: {
      async get({ name }: { name: string }) {
        const c = jar.get(name)
        return c ? { value: c.value } : null
      },
      async set(o: { name: string; value: string } & Record<string, unknown>) {
        jar.set(o.name, { value: o.value, opts: o })
      },
      async delete({ name }: { name: string }) {
        jar.delete(name)
      },
    },
  }
}

describe("cookie recovery store", () => {
  it("writes a Secure-prefixed, SameSite=Strict, host-only cookie scoped to the daemon path (cookieStore)", async () => {
    const { jar, api } = fakeCookieStore()
    const store = createCookieRecoveryStore({ cookieStore: api, document: null })
    await store.put(record)
    const c = jar.get(recoveryCookieName(FP))
    expect(c?.opts).toMatchObject({ path: `/d/${FP}`, sameSite: "strict", secure: true, domain: null })
    expect(recoveryCookieName(FP).startsWith("__Secure-")).toBe(true)
    expect(await store.get(FP)).toEqual(record)
    await store.delete(FP)
    expect(await store.get(FP)).toBeUndefined()
  })

  it("falls back to document.cookie with Secure, SameSite=Strict, Path and no Domain", async () => {
    let written = ""
    const doc = {
      get cookie() {
        return written.split(";")[0] ?? ""
      },
      set cookie(v: string) {
        written = v
      },
    }
    const store = createCookieRecoveryStore({ cookieStore: null, document: doc })
    await store.put(record)
    expect(written).toContain("; Secure")
    expect(written).toContain("; SameSite=Strict")
    expect(written).toContain(`; Path=/d/${FP}`)
    expect(written).not.toMatch(/Domain=/i)
    expect(await store.get(FP)).toEqual(record)
  })

  it("ignores a tampered or foreign cookie value and any non-fingerprint id", async () => {
    const { jar, api } = fakeCookieStore()
    const store = createCookieRecoveryStore({ cookieStore: api, document: null })
    jar.set(recoveryCookieName(FP), { value: "not-a-record", opts: {} })
    expect(await store.get(FP)).toBeUndefined()
    expect(await store.get("../etc")).toBeUndefined()
    await expect(store.put({ ...record, fingerprint: "nope" })).rejects.toThrow()
  })
})
