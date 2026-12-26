/**
 * A triage pass leaves a record. The triager opens a pass and records it through the app's own tools; this runs the
 * real `run-open.mjs` and `run-record.mjs` scripts on a temporary data folder and checks what lands on disk.
 * The triager's wiring (tool names, instructions) is checked on the real AGENT.md.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mail-triage-pass-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const script = (name: string, ...args: string[]) =>
  JSON.parse(execFileSync("node", [join(APP_DIR, "scripts", name), ...args], { env: { ...process.env, AGENTPROTO_APP_DATA_DIR: dir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))
const json = (...path: string[]) => JSON.parse(readFileSync(join(dir, ...path), "utf8"))

describe("a triage pass opened then recorded through the real scripts", () => {
  it("shows up in its file, in the index and in the waiting list", () => {
    const opened = script("run-open.mjs")
    expect(opened.status).toBe("started")
    expect(json("runs", `${opened.id}.json`).status).toBe("started")
    script(
      "run-record.mjs",
      opened.id,
      JSON.stringify({
        status: "succeeded",
        reached_mailbox: true,
        families: [{ id: "promotions", action: "label", candidates: 4, filed: 3, remaining: 1, held_by_guard: 0, truncated: false, filed_mails: [{ id: "m1", from: "news@example.com", subject: "Digest" }] }],
        waiting: [{ from: "person@example.com", subject: "Question", reason: "needs a reply" }],
      }),
    )
    expect(json("runs", `${opened.id}.json`)).toMatchObject({ status: "succeeded", reached_mailbox: true, families: [{ id: "promotions", filed: 3 }] })
    expect(json("runs", "index.json").runs[0]).toMatchObject({ id: opened.id, status: "succeeded", counters: { filed: 3 } })
    expect(json("waiting.json")).toMatchObject({ run_id: opened.id, items: [{ subject: "Question", reason: "needs a reply" }] })
  })

  it("records an unreached mailbox as failed with null counts, not 0", () => {
    const opened = script("run-open.mjs")
    script(
      "run-record.mjs",
      opened.id,
      JSON.stringify({ status: "failed", reached_mailbox: false, families: [{ id: "promotions", action: "label", filed: 0, candidates: 0 }], errors: [{ message: "mailbox did not answer" }] }),
    )
    const saved = json("runs", `${opened.id}.json`)
    expect(saved).toMatchObject({ status: "failed", reached_mailbox: false, errors: [{ message: "mailbox did not answer" }] })
    expect(saved.families[0]).toMatchObject({ filed: null, candidates: null })
    expect(json("runs", "index.json").runs[0]).toMatchObject({ status: "failed", counters: { filed: null, marked_read: null, trashed: null } })
    expect(existsSync(join(dir, "waiting.json"))).toBe(false)
  })
})

describe("the triager keeps its record with the app's tools", () => {
  const read = (...p: string[]) => readFileSync(join(APP_DIR, ".agentproto", ...p), "utf8")
  const agent = read("agents", "triager", "AGENT.md")
  const [, front = "", body = ""] = agent.split(/^---\n/m)
  const tools = [...(/^tools:\n((?:  - .+\n)+)/m.exec(front)?.[1] ?? "").matchAll(/^  - (.+)$/gm)].map(m => m[1]!)
  // The daemon names an exposed tool `<prefix>_<mcpName>` (the same rule as the existing mailtriage_rules_get).
  const app = read("APP.md")
  const prefix = /^  prefix: (.+)$/m.exec(app)![1]!
  const exposed = (id: string) => `${prefix}_${new RegExp(`- id: ${id.replace(/\./g, "\\.")}\\n\\s+mcpName: (\\S+)`).exec(app)![1]!}`

  it("may call the open and record tools by the names the app exposes", () => {
    expect(tools).toEqual(["mailtriage_rules_get", exposed("mailtriage.run.open"), exposed("mailtriage.run.record")])
    expect(tools).toContain("mailtriage_run_open")
    expect(tools).toContain("mailtriage_run_record")
  })

  it("is told one order: open, read the rules, do the pass, record once; a failed rules read is recorded as failed", () => {
    const at = (needle: string) => body.indexOf(needle)
    const open = at("`mailtriage_run_open`")
    const rules = at("`mailtriage_rules_get`")
    const record = at("`mailtriage_run_record`")
    expect(open).toBeGreaterThan(-1)
    expect(open).toBeLessThan(rules)
    expect(rules).toBeLessThan(record)
    expect(body).not.toMatch(/Call `mailtriage_rules_get` first/)
    expect(body).toMatch(/Before anything else call `mailtriage_run_open`/)
    expect(body).toMatch(/If it\s+fails, go to step 4 with `status: "failed"`/)
    expect(body).toMatch(/exactly once/)
    expect(body).toContain('status: "failed"')
    expect(body).toContain("reached_mailbox: false")
    expect(body).toMatch(/nothing is zero/)
    expect(body).toMatch(/Never write a journal or report file/)
  })

  it("names exactly the six mailbox tools filing needs, and no tool that drafts, sends or approves", () => {
    const named = [...new Set(agent.match(/`mailbox_[a-z_]+`/g) ?? [])].map(n => n.slice(1, -1)).sort()
    expect(named).toEqual(["mailbox_label_create", "mailbox_labels_list", "mailbox_list", "mailbox_search", "mailbox_triage_apply", "mailbox_triage_plan"])
    expect(named.filter(n => /draft|send|approv|reply/.test(n))).toEqual([])
    expect(body).toMatch(/never use a tool that drafts, sends or approves/)
  })

  it("never files billing, payment, account or key alerts, in the boundaries and in the pass step", () => {
    for (const text of [front, body]) {
      expect(text.replace(/\s+/g, " ")).toMatch(/Never file an alert about billing, a failed payment, a suspended or closed account, a paused subscription, or a created or deleted API or secret key, even when a rule matches/)
    }
    expect(body).toMatch(/add it to `waiting`/)
    expect(body.replace(/\s+/g, " ")).toMatch(/more mails than its sample shows, look at the others before applying/)
  })
})
