/**
 * A page session is minted for one request and the act it displayed, or not at all.
 *
 * The gap this pins: the exchange proves who opened the page and the link names a request, but nothing tied the token to the
 * act the page rendered. A request that moved between the display and the answer (a retry, another argv, a replaced request
 * under the same id) would have been decided from a page showing something else.
 */

import { describe, expect, it } from "vitest"

import { pageSessionBinding } from "../approvals/page-session-binding.js"

const REQUEST = { id: "apr_1", payloadHash: "act-shown" }

describe("pageSessionBinding", () => {
  it("binds a session to the request its link names and the act it displayed", () => {
    expect(
      pageSessionBinding({
        claimedApprovalId: "apr_1",
        askedApprovalId: "apr_1",
        viewedPayloadHash: "act-shown",
        approval: REQUEST,
      }),
    ).toEqual({ ok: true, claims: { approvalId: "apr_1", viewedPayloadHash: "act-shown" } })
  })

  it("accepts a page that names no request, since its link already names one", () => {
    expect(
      pageSessionBinding({ claimedApprovalId: "apr_1", askedApprovalId: undefined, viewedPayloadHash: "act-shown", approval: REQUEST }),
    ).toEqual({ ok: true, claims: { approvalId: "apr_1", viewedPayloadHash: "act-shown" } })
  })

  it("refuses a link that names no request at all", () => {
    for (const claimed of [undefined, "", "   "]) {
      expect(
        pageSessionBinding({ claimedApprovalId: claimed, askedApprovalId: "apr_1", viewedPayloadHash: "act-shown", approval: REQUEST }),
      ).toEqual({ ok: false, reason: "no_request" })
    }
  })

  it("refuses a page asking for a request its link does not name", () => {
    expect(
      pageSessionBinding({
        claimedApprovalId: "apr_1",
        askedApprovalId: "apr_2",
        viewedPayloadHash: "act-shown",
        approval: { id: "apr_2", payloadHash: "act-shown" },
      }),
    ).toEqual({ ok: false, reason: "another_request" })
  })

  it("refuses a request the daemon does not hold, or holds without an act", () => {
    expect(
      pageSessionBinding({ claimedApprovalId: "apr_1", askedApprovalId: "apr_1", viewedPayloadHash: "act-shown", approval: undefined }),
    ).toEqual({ ok: false, reason: "act_unknown" })
    expect(
      pageSessionBinding({ claimedApprovalId: "apr_1", askedApprovalId: "apr_1", viewedPayloadHash: "act-shown", approval: { id: "apr_1" } }),
    ).toEqual({ ok: false, reason: "act_unknown" })
    // A record under another id is not the one the link names, whatever its content.
    expect(
      pageSessionBinding({
        claimedApprovalId: "apr_1",
        askedApprovalId: "apr_1",
        viewedPayloadHash: "act-shown",
        approval: { id: "apr_9", payloadHash: "act-shown" },
      }),
    ).toEqual({ ok: false, reason: "act_unknown" })
  })

  it("refuses a page that displayed no act, or another one", () => {
    for (const shown of [undefined, "", "another-act"]) {
      expect(
        pageSessionBinding({ claimedApprovalId: "apr_1", askedApprovalId: "apr_1", viewedPayloadHash: shown, approval: REQUEST }),
      ).toEqual({ ok: false, reason: "act_not_shown" })
    }
  })

  it("trims what it is given rather than trusting the spelling", () => {
    expect(
      pageSessionBinding({
        claimedApprovalId: " apr_1 ",
        askedApprovalId: "apr_1",
        viewedPayloadHash: " act-shown ",
        approval: { id: "apr_1", payloadHash: "act-shown" },
      }),
    ).toEqual({ ok: true, claims: { approvalId: "apr_1", viewedPayloadHash: "act-shown" } })
  })
})
