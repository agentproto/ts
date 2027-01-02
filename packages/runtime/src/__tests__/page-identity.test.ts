/**
 * Who may open the page for one card: the human the card was sent to, if the owner still counts them.
 *
 * The regression this pins: an identity that merely resembles the right one — the opener's own id, the receipt of another
 * card, a receipt that was never written — must never be enough, and a human the owner has since removed must lose the page
 * even though a receipt still names them.
 */

import { describe, expect, it } from "vitest"

import { pageIdentityRefusal } from "../approvals/page-identity.js"

const OWNER = ["42", "77"]

describe("pageIdentityRefusal", () => {
  it("lets the human the card was sent to open it, while the owner still lists them", () => {
    expect(pageIdentityRefusal({ verifiedTelegramUserId: "42", receipt: { telegramUserId: "42" }, ownerIds: OWNER })).toBeUndefined()
  })

  it("refuses an opener who proved no identity", () => {
    for (const proven of [undefined, "", "  "]) {
      expect(pageIdentityRefusal({ verifiedTelegramUserId: proven, receipt: { telegramUserId: "42" }, ownerIds: OWNER })).toBe(
        "no_verified_identity",
      )
    }
  })

  it("refuses a card whose send left no receipt", () => {
    expect(pageIdentityRefusal({ verifiedTelegramUserId: "42", receipt: undefined, ownerIds: OWNER })).toBe("no_receipt")
    expect(pageIdentityRefusal({ verifiedTelegramUserId: "42", receipt: {}, ownerIds: OWNER })).toBe("no_receipt")
    expect(pageIdentityRefusal({ verifiedTelegramUserId: "42", receipt: { telegramUserId: " " }, ownerIds: OWNER })).toBe("no_receipt")
  })

  it("refuses a proven identity that is not the one the card went to", () => {
    expect(pageIdentityRefusal({ verifiedTelegramUserId: "77", receipt: { telegramUserId: "42" }, ownerIds: OWNER })).toBe(
      "not_the_receipt_holder",
    )
  })

  it("refuses the receipt's human once the owner no longer lists them", () => {
    expect(pageIdentityRefusal({ verifiedTelegramUserId: "42", receipt: { telegramUserId: "42" }, ownerIds: ["77"] })).toBe("not_owner")
    expect(pageIdentityRefusal({ verifiedTelegramUserId: "42", receipt: { telegramUserId: "42" }, ownerIds: [] })).toBe("not_owner")
  })

  it("does not treat a chat-only receipt, or another card's receipt, as this card's", () => {
    // A receipt naming no human is not a receipt of a human, whatever else it carries.
    expect(pageIdentityRefusal({ verifiedTelegramUserId: "42", receipt: { chatId: "100" } as never, ownerIds: OWNER })).toBe("no_receipt")
  })
})
