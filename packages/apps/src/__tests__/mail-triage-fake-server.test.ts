import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const SERVER = fileURLToPath(
  new URL("../../test/fake-mail-server.mjs", import.meta.url),
)

type Json = Record<string, any>

class Client {
  private nextId = 1
  private pending = new Map<number, (msg: Json) => void>()
  readonly proc: ChildProcessWithoutNullStreams

  constructor() {
    this.proc = spawn(process.execPath, [SERVER], { stdio: "pipe" })
    createInterface({ input: this.proc.stdout }).on("line", line => {
      const msg = JSON.parse(line) as Json
      this.pending.get(msg.id)?.(msg)
      this.pending.delete(msg.id)
    })
  }

  request(method: string, params: Json = {}): Promise<Json> {
    const id = this.nextId++
    return new Promise(resolve => {
      this.pending.set(id, resolve)
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }

  /** Calls a tool and returns the parsed result, or the error text. */
  async call(name: string, args: Json = {}): Promise<{ ok: boolean; data: any; text: string }> {
    const res = await this.request("tools/call", { name, arguments: args })
    const text = res.result.content[0].text as string
    return res.result.isError
      ? { ok: false, data: undefined, text }
      : { ok: true, data: JSON.parse(text), text }
  }

  close(): void {
    this.proc.kill()
  }
}

describe("mail triage fake server", () => {
  let client: Client

  beforeEach(async () => {
    client = new Client()
    await client.request("initialize", { protocolVersion: "2025-06-18" })
  })
  afterEach(() => client.close())

  it("lists the tools and the mailbox with its capabilities", async () => {
    const tools = (await client.request("tools/list")).result.tools as Json[]
    const names = tools.map(t => t.name)
    for (const n of [
      "mailbox_list",
      "mailbox_search",
      "mailbox_get_thread",
      "mailbox_labels_list",
      "mailbox_label_create",
      "mailbox_triage_plan",
      "mailbox_triage_apply",
      "messaging_draft",
      "messaging_draft_update",
      "messaging_list",
      "messaging_approve",
    ]) {
      expect(names).toContain(n)
    }
    const { data } = await client.call("mailbox_list")
    expect(data.mailboxes).toHaveLength(1)
    expect(data.mailboxes[0].address).toMatch(/@example\.com$/)
    expect(data.mailboxes[0].capabilities).toMatchObject({ read: true, triage: true })
  })

  it("searches with the documented query subset", async () => {
    const search = async (query: string) =>
      (await client.call("mailbox_search", { mailbox: "demo", query, limit: 50 })).data.items as Json[]

    const unread = await search("is:unread in:inbox")
    expect(unread.length).toBeGreaterThan(5)
    expect(unread.every(m => m.labelIds.includes("UNREAD"))).toBe(true)
    expect(unread[0]).not.toHaveProperty("text")

    const promos = await search("category:promotions")
    expect(promos.length).toBeGreaterThan(0)
    expect(promos.every(m => m.labelIds.includes("CATEGORY_PROMOTIONS"))).toBe(true)

    const person = await search("from:maya.lindqvist is:important")
    expect(person.length).toBeGreaterThan(0)

    const withoutReceipts = await search("in:inbox -label:Receipts category:updates")
    expect(withoutReceipts.every(m => !m.labelIds.includes("Label_1"))).toBe(true)

    expect((await search("lunch")).length).toBeGreaterThan(0)
    expect(await search("is:starred")).toHaveLength(1)
  })

  it("reads a thread and lists labels", async () => {
    const { data } = await client.call("mailbox_get_thread", { mailbox: "me", thread_id: "t01" })
    expect(data.thread.messages).toHaveLength(3)
    expect(data.thread.messages[0].text).toContain("lunch")
    const labels = (await client.call("mailbox_labels_list", { mailbox: "demo" })).data.labels as Json[]
    expect(labels.map(l => l.name)).toContain("Receipts")
    const created = (await client.call("mailbox_label_create", { mailbox: "demo", name: "Clients/Acme" })).data
    expect(created.label.name).toBe("Clients/Acme")
    const again = (await client.call("mailbox_label_create", { mailbox: "demo", name: "Clients/Acme" })).data
    expect(again.label.id).toBe(created.label.id)
  })

  it("plans then applies once, and journals the mutation", async () => {
    const plan = (
      await client.call("mailbox_triage_plan", {
        mailbox: "demo",
        criteria: { query: "category:promotions is:unread" },
        action: { type: "archive" },
      })
    ).data
    expect(plan.count).toBeGreaterThan(0)
    expect(plan.sample.length).toBeLessThanOrEqual(5)
    expect(Date.parse(plan.expires_at) - Date.now()).toBeGreaterThan(14 * 60_000)

    const applied = await client.call("mailbox_triage_apply", { plan_id: plan.plan_id, confirm: true })
    expect(applied.data.modified_count).toBe(plan.count)
    expect(applied.data.status).toBe("applied")

    const second = await client.call("mailbox_triage_apply", { plan_id: plan.plan_id, confirm: true })
    expect(second.ok).toBe(false)

    const left = (await client.call("mailbox_search", { mailbox: "demo", query: "category:promotions is:unread in:inbox" }))
      .data.items
    expect(left).toHaveLength(0)

    const journal = (await client.call("fake_mutation_journal")).data.entries as Json[]
    expect(journal).toHaveLength(1)
    expect(journal[0]).toMatchObject({ action: "archive", plan_id: plan.plan_id })
  })

  it("plans from explicit message ids and resolves label names", async () => {
    const plan = (
      await client.call("mailbox_triage_plan", {
        mailbox: "demo",
        criteria: { messageIds: ["m02", "m03"] },
        action: { type: "label", addLabelIds: ["receipts"] },
      })
    ).data
    expect(plan.count).toBe(2)
    expect(plan.action.addLabelIds).toEqual(["Label_1"])

    const missing = (
      await client.call("mailbox_triage_plan", {
        mailbox: "demo",
        criteria: { messageIds: ["m02"] },
        action: { type: "label", addLabelIds: ["No such label"] },
      })
    ).data
    expect(missing.error).toBe("mailbox_label_not_found")
  })

  it("refuses apply without confirm", async () => {
    const plan = (
      await client.call("mailbox_triage_plan", {
        mailbox: "demo",
        criteria: { query: "from:deals.example.com" },
        action: { type: "trash" },
      })
    ).data
    const refused = await client.call("mailbox_triage_apply", { plan_id: plan.plan_id })
    expect(refused.ok).toBe(false)
    expect(refused.text).toContain("confirm")
    expect((await client.call("fake_mutation_journal")).data.entries).toHaveLength(0)
  })

  it("refuses an expired plan", async () => {
    const plan = (
      await client.call("mailbox_triage_plan", {
        mailbox: "demo",
        criteria: { query: "is:unread" },
        action: { type: "markRead" },
      })
    ).data
    await client.call("fake_clock_advance", { ms: 16 * 60_000 })
    const res = await client.call("mailbox_triage_apply", { plan_id: plan.plan_id, confirm: true })
    expect(res.ok).toBe(false)
    expect(res.text).toContain("expired")
  })

  it("drafts, updates and approves a reply", async () => {
    const draft = (
      await client.call("messaging_draft", {
        channel: "mail",
        to: "maya.lindqvist@example.org",
        subject: "Re: Lunch on Thursday?",
        body: "See you at noon.",
        reply_to_message_id: "m03",
      })
    ).data
    expect(draft.status).toBe("pending")

    const updated = (
      await client.call("messaging_draft_update", { draft_id: draft.draft_id, body: "See you at noon, thanks!" })
    ).data
    expect(updated.updated_fields).toEqual(["body"])

    const noop = await client.call("messaging_draft_update", { draft_id: draft.draft_id })
    expect(noop.ok).toBe(false)

    const unconfirmed = await client.call("messaging_approve", { draft_id: draft.draft_id })
    expect(unconfirmed.ok).toBe(false)

    const listed = (await client.call("messaging_list", { status: "pending" })).data
    expect(listed.count).toBe(1)
    expect(listed.drafts[0].body).toBe("See you at noon, thanks!")

    const sent = (await client.call("messaging_approve", { draft_id: draft.draft_id, confirm: true })).data
    expect(sent.status).toBe("sent")
    expect((await client.call("messaging_approve", { draft_id: draft.draft_id, confirm: true })).ok).toBe(false)
    expect((await client.call("messaging_list", { status: "sent" })).data.count).toBe(1)
    expect((await client.call("fake_mutation_journal")).data.entries[0]).toMatchObject({ action: "send" })
  })
})
