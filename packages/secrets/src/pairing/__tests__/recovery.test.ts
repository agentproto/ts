import { describe, expect, it } from "vitest"
import { generateIdentity } from "../../identity/core.js"
import { deriveOfferTokens, deriveRecoveryTokens, recoveryRegistration, recoveryVerifier } from "../derive.js"
import { respondToHandshake, startClientHandshake, decodePairingHello, encodePairingMessage } from "../handshake.js"

describe("recovery tokens", () => {
  it("are deterministic, route/auth split, and domain-separated from offer tokens", async () => {
    const a = await deriveRecoveryTokens("secret-one")
    expect(await deriveRecoveryTokens("secret-one")).toEqual(a)
    expect(a.route).not.toBe(a.auth)
    expect((await deriveRecoveryTokens("secret-two")).route).not.toBe(a.route)
    expect(await deriveOfferTokens("secret-one")).not.toEqual(a)
  })
  it("registers the route and a hash of the auth, not the auth", async () => {
    const reg = await recoveryRegistration("secret-one")
    const { route, auth } = await deriveRecoveryTokens("secret-one")
    expect(reg.route).toBe(route)
    expect(reg.verifier).toBe(await recoveryVerifier(auth))
    expect(reg.verifier).not.toBe(auth)
  })
})

describe("hello extras", () => {
  it("carry recovery + persisted to the daemon; absent for an older client", async () => {
    const identity = await generateIdentity()
    const run = async (extra: object) => {
      const started = await startClientHandshake({
        daemonX25519Pub: identity.x25519.pub,
        daemonEd25519Pub: identity.ed25519.pub,
        authToken: "tok",
        clientName: "c",
        ...extra,
      })
      const hello = decodePairingHello(encodePairingMessage(started.hello))
      return (await respondToHandshake(hello, { identity, verifyAuthToken: t => t === "tok" })).session
    }
    const reg = await recoveryRegistration("s")
    const full = await run({ recovery: reg, persisted: "no" })
    expect(full.recovery).toEqual(reg)
    expect(full.persisted).toBe("no")
    const plain = await run({})
    expect(plain.recovery).toBeUndefined()
    expect(plain.persisted).toBeUndefined()
  })
})
