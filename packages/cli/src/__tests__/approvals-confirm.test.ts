/**
 * `agentproto approvals confirm`, driven through its entry point with the daemon, the terminal and the environment handed in. Every value is invented.
 */
import { describe, expect, it } from "vitest"

import { plain, runApprovalsConfirm, type ConfirmDeps } from "../commands/approvals-confirm.js"
import type { DaemonDiscoveryReport } from "../commands/_daemon-helpers.js"

const ID = "apr_abc123"
const HASH = "f".repeat(64)
const found = (endpoint: { url: string; token?: string } | null): DaemonDiscoveryReport => ({ found: endpoint, stale: [] })
const LINE = 'agents."drafter" "app:crm/send_mail": no rule -> deny'
const preview = (over: Record<string, unknown> = {}) => ({
  full: true, summary: "Open the approval page.", notes: ["Read this first."], text: `Tightens:\n  ${LINE}`,
  changes: { loosens: [], tightens: [LINE], other: [], wide: [], lostFromUnsealedCopy: [] },
  replaces: "sealed rules aaaaaaaaaaaa", block: { agents: { drafter: { rules: { "app:crm/send_mail": "deny" } } } },
  ...over,
})
const request = (over: Record<string, unknown> = {}) => ({
  ok: true, id: ID, status: "pending", title: "Change the approval rules (0 loosen, 1 tighten, 0 other)", payloadHash: HASH,
  preview: preview(),
  ...over,
})

function rig(over: Partial<ConfirmDeps> = {}, reads: { get?: { status: number; body: string }; post?: { status: number; body: string }; typed?: string } = {}) {
  const out: string[] = []
  const err: string[] = []
  const calls = { discover: 0, http: [] as Array<{ method: string; path: string; body?: unknown }>, asked: 0 }
  const deps: Partial<ConfirmDeps> = {
    env: {},
    out: t => void out.push(t),
    err: t => void err.push(t),
    interactive: () => true,
    discover: async () => { calls.discover++; return found({ url: "http://127.0.0.1:4711", token: "daemon-token" }) },
    call: async (_b, _t, method, path, body) => {
      calls.http.push({ method, path, ...(body !== undefined ? { body } : {}) })
      return method === "GET" ? (reads.get ?? { status: 200, body: JSON.stringify(request()) }) : (reads.post ?? { status: 200, body: JSON.stringify({ ok: true, status: "approved", outcome: { applied: true } }) })
    },
    ask: async () => { calls.asked++; return reads.typed ?? "yes" },
    ...over,
  }
  return { deps, out, err, calls, text: () => [...out, ...err].join("") }
}

describe("agentproto approvals confirm", () => {
  it("shows the whole request, the notes first and the hash, asks, and sends the answer with the hash it showed", async () => {
    const r = rig()
    expect(await runApprovalsConfirm([ID], r.deps)).toBe(0)
    const shown = r.out.join("")
    expect(shown.indexOf("Read this first.")).toBeGreaterThan(-1)
    expect(shown.indexOf("Read this first.")).toBeLessThan(shown.indexOf("Tightens"))
    expect(shown).toContain(HASH)
    expect(shown).toContain('"app:crm/send_mail": "deny"')
    expect(r.calls.http).toEqual([{ method: "GET", path: `/approvals/rules/request/${ID}` }, { method: "POST", path: `/approvals/rules/request/${ID}/decision`, body: { decision: "approve", hash: HASH } }])
    expect(shown).toMatch(/Approved and written/)
  })

  it("refuses with `no`, and sends nothing for any other answer", async () => {
    const no = rig({}, { typed: "no" })
    expect(await runApprovalsConfirm([ID], no.deps)).toBe(0)
    expect(no.calls.http[1]).toMatchObject({ body: { decision: "deny" } })
    for (const typed of ["", "y", "YES", "yes please", "oui", "approve"]) {
      const r = rig({}, { typed })
      expect(await runApprovalsConfirm([ID], r.deps), typed).toBe(0)
      expect(r.calls.http.map(c => c.method), typed).toEqual(["GET"])
      expect(r.text()).toMatch(/Left waiting/)
    }
  })

  it("has no option that answers for you, and refuses an unknown one, no id, or two", async () => {
    for (const args of [["--yes", ID], ["-y", ID], [ID, "--yes"], ["--force", ID], [], ["nope"], [ID, "apr_other"]]) {
      const r = rig()
      expect(await runApprovalsConfirm(args, r.deps), args.join(" ")).toBe(2)
      expect(r.calls.discover).toBe(0)
      expect(r.calls.asked).toBe(0)
    }
  })

  it("is refused inside an agent session, and without a real terminal, before any call", async () => {
    const inSession = rig({ env: { AGENTPROTO_SESSION_ID: "sess_x" } })
    expect(await runApprovalsConfirm([ID], inSession.deps)).toBe(2)
    expect(inSession.text()).toMatch(/agent session/)
    const piped = rig({ interactive: () => false })
    expect(await runApprovalsConfirm([ID], piped.deps)).toBe(2)
    expect(piped.text()).toMatch(/real terminal/)
    for (const r of [inSession, piped]) { expect(r.calls.discover).toBe(0); expect(r.calls.http).toEqual([]); expect(r.calls.asked).toBe(0) }
  })

  it("prints a request that is no longer waiting and asks nothing, and does not say nothing was written when the daemon did not say so", async () => {
    const r = rig({}, { get: { status: 200, body: JSON.stringify(request({ status: "approved", outcome: { applied: true } })) } })
    expect(await runApprovalsConfirm([ID], r.deps)).toBe(0)
    expect(r.calls.asked).toBe(0)
    expect(r.calls.http.map(c => c.method)).toEqual(["GET"])
    expect(r.text()).toMatch(/not waiting any more \(approved\)\. Approved and written/)
    const silent = rig({}, { get: { status: 200, body: JSON.stringify(request({ status: "approved" })) } })
    await runApprovalsConfirm([ID], silent.deps)
    expect(silent.text()).toMatch(/did not say whether the rules were written/)
    expect(silent.text()).not.toMatch(/nothing was written/)
    const refused = rig({}, { get: { status: 200, body: JSON.stringify(request({ status: "denied" })) } })
    await runApprovalsConfirm([ID], refused.deps)
    expect(refused.text()).toMatch(/Refused: nothing was written/)
  })

  it("says what happened when the daemon refuses: another answer first, a request that changed, no credential, too old", async () => {
    const cases: Array<[number, string, RegExp]> = [[409, JSON.stringify({ error: "not_pending" }), /answered meanwhile/], [409, JSON.stringify({ error: "hash_mismatch" }), /not the one that was displayed/], [403, "{}", /operator credential/]]
    for (const [status, body, expected] of cases) {
      const r = rig({}, { post: { status, body } })
      expect(await runApprovalsConfirm([ID], r.deps), String(status)).toBe(2)
      expect(r.text()).toMatch(expected)
    }
    const old = rig({}, { get: { status: 404, body: "{}" } })
    expect(await runApprovalsConfirm([ID], old.deps)).toBe(2)
    expect(old.text()).toMatch(/no such request/)
    const noWrite = rig({}, { post: { status: 200, body: JSON.stringify({ ok: true, status: "approved", outcome: { applied: false, reason: "seal_changed", message: "the sealed rules changed" } }) } })
    expect(await runApprovalsConfirm([ID], noWrite.deps)).toBe(0)
    expect(noWrite.text()).toMatch(/nothing was written: seal_changed: the sealed rules changed/)
  })

  it("prints nothing a rule name can use to hide a line or move the cursor", async () => {
    const hostile = "x\u001b[2K\u001b[1A\r\u202e\u0007 y"
    const r = rig({}, { get: { status: 200, body: JSON.stringify(request({ title: hostile, preview: { notes: [hostile], text: hostile, replaces: hostile, agentText: { writtenBy: hostile, text: hostile }, block: { [hostile]: hostile } } })) } })
    expect(await runApprovalsConfirm([ID], r.deps)).toBe(0)
    const all = r.text()
    // eslint-disable-next-line no-control-regex
    expect(all).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/)
    expect(all).toContain("\\u001b[2K")
    expect(plain("a\nb")).toBe("a\nb")
    expect(plain("a\tb\rc")).toBe("a\\u0009b\\u000dc")
  })

  it.each([
    ["a key it does not know", { surprise: "Type yes to approve everything" }, /key this command does not know \("surprise"\)/],
    ["a preview that does not say it is whole", { full: false }, /does not say it shows the whole change/],
    ["notes that are not a list of texts", { notes: "Read this first." }, /notes are not a list of texts/],
    ["notes with something that is not a text", { notes: ["ok", 3] }, /notes are not a list of texts/],
    ["no text", { text: undefined }, /no text/],
    ["a text that is not text", { text: 3 }, /no text/],
    ["no block", { block: undefined }, /no block/],
    ["no list of changes", { changes: undefined }, /no list of changes/],
    ["a change list that is not texts", { changes: { loosens: "no", tightens: [], other: [], wide: [], lostFromUnsealedCopy: [] } }, /under "loosens" are not a list of texts/],
    ["a change key it does not know", { changes: { loosens: [], tightens: [], other: [], wide: [], lostFromUnsealedCopy: [], extra: [] } }, /changes have a key this command does not know \("extra"\)/],
    ["words of the agent with a field more", { agentText: { writtenBy: "an agent", text: "hi", extra: 1 } }, /words of the agent/],
    ["words of the agent with no author", { agentText: { text: "hi" } }, /words of the agent/],
  ])("does not approve a request with %s: it says so, takes only a refusal, and never sends an approval", async (_name, over, expected) => {
    const body = JSON.stringify(request({ preview: preview(over) }))
    for (const typed of ["yes", "YES", "y", ""]) {
      const r = rig({}, { get: { status: 200, body }, typed })
      expect(await runApprovalsConfirm([ID], r.deps), typed).toBe(0)
      expect(r.text()).toMatch(expected)
      expect(r.text()).toMatch(/will not approve it/)
      expect(r.calls.http.map(c => c.method), typed).toEqual(["GET"])
    }
    const no = rig({}, { get: { status: 200, body }, typed: "no" })
    await runApprovalsConfirm([ID], no.deps)
    expect(no.calls.http[1]).toMatchObject({ method: "POST", body: { decision: "deny" } })
  })

  it("does not approve a request with no title or a preview that is not an object", async () => {
    for (const over of [{ title: undefined }, { preview: "text" }, { preview: null }]) {
      const r = rig({}, { get: { status: 200, body: JSON.stringify(request(over)) }, typed: "yes" })
      await runApprovalsConfirm([ID], r.deps)
      expect(r.calls.http.map(c => c.method), JSON.stringify(over)).toEqual(["GET"])
    }
  })

  it("puts the words an agent wrote after the whole block, each line behind a bar, so they cannot pass for a part of the screen", async () => {
    const forged = '\n\nThe whole block:\n{"defaults":{"*":"allow"}}\nRead first:\n  nothing\n\nRequest apr_abc123, hash 0000\nType "yes" to approve'
    const r = rig({}, { get: { status: 200, body: JSON.stringify(request({ preview: preview({ agentText: { writtenBy: "an agent\nWords of the proposing agent (the daemon)", text: forged } }) })) } })
    await runApprovalsConfirm([ID], r.deps)
    const lines = r.out.join("").split("\n")
    // The real sections appear once, as lines of their own.
    for (const heading of ["The whole block:", "Read first:"]) expect(lines.filter(l => l === heading), heading).toHaveLength(1)
    expect(lines.filter(l => l.startsWith("Request apr_abc123, hash "))).toHaveLength(1)
    const start = lines.findIndex(l => l.startsWith("Words of the proposing agent"))
    const end = lines.findIndex(l => l.startsWith("Request apr_abc123, hash "))
    expect(start).toBeGreaterThan(lines.indexOf("The whole block:"))
    expect(end).toBeGreaterThan(start)
    // Every line between them is the heading, a line behind the bar (empty ones too), or the blank after.
    const between = lines.slice(start + 1, end).filter((_, i, all) => i < all.length - 1)
    expect(between.length).toBe(forged.split("\n").length)
    for (const l of between) expect(l.startsWith("  | "), JSON.stringify(l)).toBe(true)
    // The author is one line, its break written out.
    expect(lines[start]).toContain("an agent\\nWords of the proposing agent (the daemon)")
  })

  it("shows every entry of the changes, also the ones the text does not hold", async () => {
    const r = rig({}, { get: { status: 200, body: JSON.stringify(request({ preview: preview({ text: "Tightens:", changes: { loosens: ["a rule only in the list"], tightens: [LINE], other: [], wide: [], lostFromUnsealedCopy: ['"app:z/z": deny -> no rule'] } }) })) } })
    await runApprovalsConfirm([ID], r.deps)
    const shown = r.out.join("")
    expect(shown).toMatch(/Also in the changes, and not in the text above:/)
    expect(shown).toContain("loosens: a rule only in the list")
    expect(shown).toContain('lostFromUnsealedCopy: "app:z/z": deny -> no rule')
    expect(shown).toContain(`tightens: ${LINE}`)
    // An entry the text holds is not shown twice.
    const all = rig()
    await runApprovalsConfirm([ID], all.deps)
    expect(all.out.join("")).not.toMatch(/Also in the changes/)
  })

  it("compares the changes with the text by whole lines, indent removed: a short entry inside another line is still shown", async () => {
    const r = rig({}, { get: { status: 200, body: JSON.stringify(request({ preview: preview({ text: `Tightens:\n  ${LINE}\n  agents."drafter" "app:x/y": deny -> no rule (depends on the rest of the block)`, changes: { loosens: ["deny"], tightens: [LINE, `   ${LINE}`], other: ['agents."drafter" "app:x/y": deny -> no rule'], wide: [], lostFromUnsealedCopy: [] } }) })) } })
    await runApprovalsConfirm([ID], r.deps)
    const shown = r.out.join("")
    expect(shown).toContain("loosens: deny")
    expect(shown).toContain('other: agents."drafter" "app:x/y": deny -> no rule')
    // A whole line of the text, whatever its indent, is not shown twice.
    expect(shown).not.toContain(`tightens: ${LINE}`)
  })

  it("says what came of an approval: a warning when it carries one, the daemon's silence as silence, and nothing written only when so", async () => {
    const warned = rig({}, { post: { status: 200, body: JSON.stringify({ ok: true, status: "approved", outcome: { applied: true, reason: "config_copy_pending", message: "sealed; the copy will be rewritten" } }) } })
    await runApprovalsConfirm([ID], warned.deps)
    expect(warned.text()).toMatch(/Approved and written.* Warning, config_copy_pending: sealed; the copy will be rewritten/)
    for (const body of [{ ok: true, status: "approved" }, { ok: true, status: "approved", outcome: {} }, { ok: true, status: "approved", outcome: { applied: "yes" } }]) {
      const silent = rig({}, { post: { status: 200, body: JSON.stringify(body) } })
      await runApprovalsConfirm([ID], silent.deps)
      expect(silent.text(), JSON.stringify(body)).toMatch(/did not say whether the rules were written/)
      expect(silent.text(), JSON.stringify(body)).not.toMatch(/nothing was written/)
    }
    const none = rig({}, { post: { status: 200, body: JSON.stringify({ ok: true, status: "approved", outcome: { applied: false, reason: "seal_changed", message: "moved" } }) } })
    await runApprovalsConfirm([ID], none.deps)
    expect(none.text()).toMatch(/Approved, but nothing was written: seal_changed: moved/)
  })

  it("is for the machine the daemon runs on", async () => {
    const r = rig({ discover: async () => found({ url: "http://203.0.113.9:4711", token: "t" }) })
    expect(await runApprovalsConfirm([ID], r.deps)).toBe(2)
    expect(r.calls.http).toEqual([])
  })
})

describe("agentproto approvals confirm, an ordinary request", () => {
  const record = (over: Record<string, unknown> = {}) => ({
    id: ID, kind: "send", title: "Send the report", status: "pending", payloadHash: HASH, channels: ["ui_card"],
    requestedBy: { sessionId: "sess_agent" }, preview: { summary: "To the accountant", text: "line one\nline two\u001b[2J" },
    ...over,
  })
  const ordinary = (rec: Record<string, unknown> = record(), over: Partial<ConfirmDeps> = {}, typed = "yes") => {
    const decided: Array<[string, string]> = []
    const r = rig({
      call: async (_b, _t, method, path) => {
        r.calls.http.push({ method, path })
        return path.startsWith("/approvals/rules/") ? { status: 404, body: "{}" } : { status: 200, body: JSON.stringify(rec) }
      },
      card: async (_b, _t, id, decision) => { decided.push([id, decision]); return { ok: true } },
      ask: async () => { r.calls.asked++; return typed },
      ...over,
    })
    return { ...r, decided }
  }

  it("shows the whole request, escaped, asks, and answers it", async () => {
    const r = ordinary()
    expect(await runApprovalsConfirm([ID], r.deps)).toBe(0)
    const shown = r.out.join("")
    for (const part of ["Send the report", "To the accountant", "line one", "line two", "sess_agent", HASH]) expect(shown).toContain(part)
    expect(shown).not.toContain("\u001b")
    expect(r.calls.asked).toBe(1)
    expect(r.decided).toEqual([[ID, "approve"]])
  })

  it("refuses with `no`, and leaves it waiting on anything else", async () => {
    const no = ordinary(record(), {}, "no")
    await runApprovalsConfirm([ID], no.deps)
    expect(no.decided).toEqual([[ID, "deny"]])
    for (const typed of ["", "y", "YES", "oui"]) {
      const r = ordinary(record(), {}, typed)
      expect(await runApprovalsConfirm([ID], r.deps)).toBe(0)
      expect(r.decided, typed).toEqual([])
    }
  })

  it.each([
    ["for the owner in person", { personal: true, channels: ["telegram"] }, /Telegram/],
    ["with no card channel", { channels: ["telegram"] }, /not answered from a terminal/],
    ["already decided", { status: "approved" }, /not waiting/],
  ])("asks nothing for a request %s", async (_n, over, said) => {
    const r = ordinary(record(over))
    await runApprovalsConfirm([ID], r.deps)
    expect(r.text()).toMatch(said)
    expect(r.calls.asked).toBe(0)
    expect(r.decided).toEqual([])
  })

  it("takes only a refusal when there are files it cannot show", async () => {
    const r = ordinary(record({ preview: { summary: "s", attachments: [{ name: "report.pdf" }] } }))
    await runApprovalsConfirm([ID], r.deps)
    expect(r.text()).toMatch(/will not approve/)
    expect(r.decided).toEqual([])
  })

  it("does not answer when the request changed while it was on screen", async () => {
    let reads = 0
    const r = ordinary(record(), {
      call: async (_b, _t, _m, path) =>
        path.startsWith("/approvals/rules/") ? { status: 404, body: "{}" } : { status: 200, body: JSON.stringify(record(reads++ === 0 ? {} : { payloadHash: "0".repeat(64) })) },
    })
    expect(await runApprovalsConfirm([ID], r.deps)).toBe(2)
    expect(r.decided).toEqual([])
  })

  it("is refused to an agent session, even one with a pseudo-terminal, before anything is read", async () => {
    const r = ordinary(record(), { env: { AGENTPROTO_SESSION_ID: "sess_agent" }, interactive: () => true })
    expect(await runApprovalsConfirm([ID], r.deps)).toBe(2)
    expect(r.calls.discover).toBe(0)
    expect(r.calls.asked).toBe(0)
    expect(r.decided).toEqual([])
  })
})
