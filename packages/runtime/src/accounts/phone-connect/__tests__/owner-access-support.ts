/** Test helpers for the owner access of the phone connection page: a Telegram signer, a movable clock and the search for planted values. */

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { newTestTelegramKeys, proofFields, signProof, type TestTelegramKeys } from "../../../__tests__/helpers/telegram-ed25519-fixture.js"
import { createPhoneConnectAccess, type PhoneConnectAccessDeps } from "../access.js"
import type { PhoneConnectSetting } from "../settings.js"

export { newTestTelegramKeys, proofFields, signProof }
export type { TestTelegramKeys }

export const BOT = "7000000001"
export const OWNER = "42"
export const NOW = 1_800_000_000_000
export const secondsAgo = (s: number, now = NOW): number => Math.floor(now / 1000) - s

export const ON: PhoneConnectSetting = { state: "on", telegramIds: [OWNER], telegramBotIds: [BOT] }

/** A page instance the way a page would make it. */
export const page = (n: number): string => `page-instance-${String(n).padStart(4, "0")}-abcdef`

export function newRig(over: Partial<PhoneConnectAccessDeps> & { setting?: PhoneConnectSetting } = {}) {
  const keys = newTestTelegramKeys()
  const clock = { now: NOW }
  const mono = { now: 1_000 }
  const state = { setting: over.setting ?? ON }
  const lines: string[] = []
  const access = createPhoneConnectAccess({
    readSetting: async () => state.setting,
    now: () => clock.now,
    monotonic: () => mono.now,
    telegramPublicKey: keys.publicKey,
    audit: { record: e => { lines.push(JSON.stringify(e)) } },
    ...over,
  })
  /** A proof signed by the test key, for a bot and an account, `age` seconds old at the clock's time; extra signed fields (chat_type…) go in `extra`. */
  let seq = 0
  const proof = (o: { botId?: string; userId?: number; age?: number; extra?: Record<string, string> } = {}): string =>
    signProof({ ...proofFields({ authDate: secondsAgo(o.age ?? 5, clock.now), userId: o.userId ?? Number(OWNER) }), query_id: `q${++seq}`, ...(o.extra ?? {}) }, o.botId ?? BOT, keys)
  return { access, keys, clock, mono, state, lines, proof }
}

/** Every file under `dir`, recursively, as text. */
export function readAllFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...readAllFiles(full))
    else out.push(readFileSync(full, "utf8"))
  }
  return out
}

/** The planted values found in `haystacks` (files, log lines, results serialised). Empty means none leaked. */
export function plantedValuesIn(haystacks: readonly string[], needles: readonly string[]): string[] {
  return needles.filter(n => n.length > 0 && haystacks.some(h => h.includes(n)))
}
