import { constants, createHash, createPublicKey, sign, type KeyObject } from "node:crypto"
import { SUDO_TICKET_MAX_AGE_SECONDS, type SudoIntent } from "./contract.js"

export function sudoKeyId(key: KeyObject): string {
  const publicKey = key.type === "public" ? key : createPublicKey(key)
  return createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex")
}

export function signSudoTicket(
  key: KeyObject, intent: SudoIntent, approval: string, decidedAt: string,
): { envelope: string; expires: number } {
  const issued = Math.floor(Date.parse(decidedAt) / 1000)
  const expires = issued + SUDO_TICKET_MAX_AGE_SECONDS
  if (!Number.isSafeInteger(issued) || issued * 1000 > Date.now() || expires * 1000 <= Date.now()) {
    throw new Error("sudo decision expired")
  }
  if (intent.keyId !== sudoKeyId(key)) throw new Error("sudo signing key rotated")
  const payload = Buffer.from(JSON.stringify({ v: 1, ...intent, approval, issued, expires }))
  const signature = sign("sha256", payload, { key, padding: constants.RSA_PKCS1_PADDING })
  return { envelope: `${payload.toString("base64")}.${signature.toString("base64")}`, expires }
}
