import { describe, expect, it } from "vitest"

import { EMPTY_BODY_SHA256, keyOfSecret, sha256Hex, signOperatorProof, verifyOperatorProof, type ProofBinding } from "../proof.js"

const key = keyOfSecret("a-secret-a-secret-a-secret-a-secret-1234")
const binding: ProofBinding = { method: "POST", host: "127.0.0.1", port: 18790, target: "/mcp?surface=approval-cards", bodySha256: sha256Hex('{"a":1}') }
const NOW = 1_800_000_000_000

describe("operator proof", () => {
  const proof = signOperatorProof(key, binding, NOW)

  it("verifies for the request it was made for", () => {
    expect(verifyOperatorProof(key, proof, binding, NOW)).toBe(true)
    expect(verifyOperatorProof(key, proof, binding, NOW + 59_000)).toBe(true)
    expect(verifyOperatorProof(key, proof, binding, NOW - 59_000)).toBe(true)
  })

  it("refuses another port, host, path, query, method or body", () => {
    for (const other of [
      { port: 18791 },
      { host: "localhost" },
      { target: "/mcp" },
      { target: "/mcp?surface=approval-cards&x=1" },
      { method: "GET" },
      { bodySha256: sha256Hex('{"a":2}') },
      { bodySha256: EMPTY_BODY_SHA256 },
    ]) {
      expect(verifyOperatorProof(key, proof, { ...binding, ...other }, NOW)).toBe(false)
    }
  })

  it("refuses a stale or future time, a wrong key, and malformed values", () => {
    expect(verifyOperatorProof(key, proof, binding, NOW + 61_000)).toBe(false)
    expect(verifyOperatorProof(key, proof, binding, NOW - 61_000)).toBe(false)
    expect(verifyOperatorProof(keyOfSecret("another-secret-another-secret-123456"), proof, binding, NOW)).toBe(false)
    for (const bad of ["", "v1", "v2.1.aa", `v1.${Math.floor(NOW / 1000)}.zz`, proof + "0", proof.replace("v1.", "v1..")]) {
      expect(verifyOperatorProof(key, bad, binding, NOW)).toBe(false)
    }
  })

  it("a proof for one time cannot be moved to another", () => {
    const [v, , m] = proof.split(".")
    expect(verifyOperatorProof(key, `${v}.${Math.floor(NOW / 1000) + 5}.${m}`, binding, NOW)).toBe(false)
  })
})
