/**
 * The Telegram channel adapter of the access model: it checks the proof the channel presents and says which identity that proof yields. It
 * knows no person, role, permission or app: what an identity may do is decided from the access records (`access/decide.ts`).
 */

import { verifyTelegramProof, type TelegramProofError, type TelegramProofOptions } from "./telegram-init-data-ed25519.js"

export const TELEGRAM_PROVIDER = "telegram"

export type TelegramChannelProof =
  | {
      ok: true
      /** The subject is the account id, as digits. */
      identity: { provider: typeof TELEGRAM_PROVIDER; subject: string }
      /** The bot the proof was signed for, and what a single use of the proof needs: its expiry and its hash. */
      botId: string
      expiresAtMs: number
      proofHash: string
    }
  | { ok: false; error: TelegramProofError }

export interface TelegramChannelAdapter {
  readonly provider: typeof TELEGRAM_PROVIDER
  /** An account is reached through a phone number, which the carrier may give to someone else: an identity left idle is not known to be the same person. */
  readonly subjectsCanChangeHands: boolean
  verify(proof: string, options: TelegramProofOptions): TelegramChannelProof
}

/** `verifyProof` is a test seam: only code can set it. */
export function telegramChannelAdapter(verifyProof: typeof verifyTelegramProof = verifyTelegramProof): TelegramChannelAdapter {
  return {
    provider: TELEGRAM_PROVIDER,
    subjectsCanChangeHands: true,
    verify(proof, options) {
      const out = verifyProof(proof, options)
      if (!out.ok) return out
      return {
        ok: true,
        identity: { provider: TELEGRAM_PROVIDER, subject: out.userId },
        botId: out.botId,
        expiresAtMs: out.expiresAtMs,
        proofHash: out.proofHash,
      }
    },
  }
}
