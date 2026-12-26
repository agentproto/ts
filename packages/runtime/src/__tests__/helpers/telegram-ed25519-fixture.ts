/** Test-only signer for the Ed25519 `initData` of Telegram's third-party validation, with a throwaway key pair (never Telegram's). */

import { generateKeyPairSync, sign, type KeyObject } from "node:crypto"

export interface TestTelegramKeys {
  publicKey: KeyObject
  privateKey: KeyObject
}

export const newTestTelegramKeys = (): TestTelegramKeys => generateKeyPairSync("ed25519")

export function proofFields(over: { authDate?: number; userId?: number } = {}): Record<string, string> {
  return {
    auth_date: String(over.authDate ?? Math.floor(Date.now() / 1000)),
    query_id: "AAHdF6IQAAAAAN0XohDhrOrc",
    user: JSON.stringify({ id: over.userId ?? 42, first_name: "Test" }),
  }
}

/** The `initData` string: the fields, a `hash` (not used here) and the `signature` over `<botId>:WebAppData\n<sorted lines>`. */
export function signProof(fields: Record<string, string>, botId: string, keys: TestTelegramKeys, extra: Record<string, string> = {}): string {
  const text = `${botId}:WebAppData\n${Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join("\n")}`
  const signature = sign(null, Buffer.from(text, "utf8"), keys.privateKey).toString("base64url")
  return new URLSearchParams({ ...fields, hash: "0".repeat(64), signature, ...extra }).toString()
}
