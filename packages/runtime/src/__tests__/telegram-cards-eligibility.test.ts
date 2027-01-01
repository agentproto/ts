/**
 * Only a gateway whose approvals outlive it may post a Telegram card: a card
 * sits in a chat until something edits it, and the only thing that edits it is
 * the bridge of the process holding that request. A gateway that keeps nothing
 * stores its approvals in a throwaway directory, so a card it posted could
 * never be answered or closed once it is gone.
 */

import { describe, expect, it } from "vitest"

import { mayPostTelegramCards } from "../approvals/telegram-cards-eligibility.js"

describe("who may post a Telegram card", () => {
  it("a gateway whose approvals are on disk", () => {
    expect(mayPostTelegramCards(undefined)).toBe(true)
  })

  it("not a gateway whose approvals die with it", () => {
    expect(mayPostTelegramCards("/var/folders/x/T/agentproto-approvals-abc123")).toBe(false)
  })
})
