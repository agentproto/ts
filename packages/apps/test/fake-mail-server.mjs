#!/usr/bin/env node
// Fake mail server for tests: a minimal MCP server over stdio (newline-delimited
// JSON-RPC 2.0, no dependency) that mimics the mailbox connector contract
// (`mailbox_*` and `messaging_*` tools) on invented data from a fixture file.
//
// State is in memory only. Two test-only tools, `fake_mutation_journal` and
// `fake_clock_advance`, expose the mutation log and move the clock forward.
//
// Search query subset: label:, -label:, category:, from:, is:unread,
// is:important, is:starred, in:inbox, and free words. Terms are ANDed.

import { readFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"

const here = dirname(fileURLToPath(import.meta.url))
const fixturePath = process.env.FAKE_MAIL_FIXTURE
  ? resolve(process.env.FAKE_MAIL_FIXTURE)
  : resolve(here, "fixtures", "mailbox.json")
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"))

const PLAN_TTL_MS = 15 * 60 * 1000
const SAMPLE_SIZE = 5

// ── state ────────────────────────────────────────────────────────────────
const mailbox = fixture.mailbox
const labels = structuredClone(fixture.labels)
const messages = structuredClone(fixture.messages)
const plans = new Map()
const drafts = new Map()
const journal = []
let clockOffsetMs = 0
let counter = 0

const nowMs = () => Date.now() + clockOffsetMs
const nextId = prefix => `${prefix}-${String(++counter).padStart(4, "0")}`
const summary = () => ({
  id: mailbox.id,
  label: mailbox.label,
  address: mailbox.address,
  driver: mailbox.driver,
  capabilities: mailbox.capabilities,
})

class ToolError extends Error {}
const fail = msg => {
  throw new ToolError(msg)
}

const requireConfirm = input => {
  if (input.confirm !== true) fail("confirm must be true")
}

function pendingDraft(id, verb) {
  const draft = drafts.get(id)
  if (!draft) fail(`no draft found for id "${id}"`)
  if (draft.status !== "pending") fail(`draft ${draft.id} is "${draft.status}" — only pending drafts can be ${verb}`)
  return draft
}

function resolveMailbox(selector) {
  if (typeof selector !== "string" || selector === "") fail("mailbox is required")
  const s = selector.toLowerCase()
  const handle = mailbox.address.split("@")[0].toLowerCase()
  const known = [mailbox.id, mailbox.alias, mailbox.label, mailbox.address, handle]
  if (!known.some(k => typeof k === "string" && k.toLowerCase() === s)) {
    fail(`no mailbox matches "${selector}"`)
  }
  return summary()
}

// ── search ───────────────────────────────────────────────────────────────
function tokenize(query) {
  const out = []
  const re = /(-?[a-z]+:)?(?:"([^"]*)"|(\S+))/gi
  let m
  while ((m = re.exec(query ?? ""))) out.push({ op: m[1] ?? "", value: m[2] ?? m[3] })
  return out
}

function labelIdFor(ref) {
  const r = ref.toLowerCase()
  const hit = labels.find(l => l.id.toLowerCase() === r || l.name.toLowerCase() === r)
  return hit?.id
}

function matches(msg, term) {
  const value = term.value.toLowerCase()
  const has = id => msg.labelIds.includes(id)
  switch (term.op.toLowerCase()) {
    case "label:":
      return has(labelIdFor(term.value) ?? "\0")
    case "-label:":
      return !has(labelIdFor(term.value) ?? "\0")
    case "category:":
      return has(`CATEGORY_${term.value.toUpperCase()}`)
    case "from:":
      return msg.from.toLowerCase().includes(value)
    case "is:":
      if (value === "unread") return has("UNREAD")
      if (value === "important") return has("IMPORTANT")
      if (value === "starred") return has("STARRED")
      return fail(`unsupported query term "is:${term.value}"`)
    case "in:":
      if (value === "inbox") return has("INBOX")
      return fail(`unsupported query term "in:${term.value}"`)
    case "":
      return [msg.subject, msg.text, msg.from].some(f => f.toLowerCase().includes(value))
    default:
      return fail(`unsupported query term "${term.op}${term.value}"`)
  }
}

const byNewest = (a, b) => b.timestamp.localeCompare(a.timestamp)

function runSearch({ query, label_ids }) {
  const terms = tokenize(query)
  return messages
    .filter(m => terms.every(t => matches(m, t)))
    .filter(m => (label_ids ?? []).every(id => m.labelIds.includes(id)))
    .sort(byNewest)
}

const stripBody = ({ text: _text, ...rest }) => rest

// ── mailbox tools ────────────────────────────────────────────────────────
const mailboxProp = { type: "string", description: "Mailbox id, alias, address, label or handle." }

function mailboxList() {
  return { mailboxes: [summary()] }
}

function mailboxSearch(input) {
  const mb = resolveMailbox(input.mailbox)
  const hits = runSearch(input)
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
  const start = input.page_token ? Number.parseInt(input.page_token, 10) || 0 : 0
  const page = hits.slice(start, start + limit)
  const next = start + limit < hits.length ? String(start + limit) : undefined
  return {
    mailbox: mb,
    items: input.include_body ? page : page.map(stripBody),
    ...(next && { nextPageToken: next }),
    truncated: next !== undefined,
    ordering: "newest-first",
  }
}

function mailboxGetThread(input) {
  const mb = resolveMailbox(input.mailbox)
  const thread = messages
    .filter(m => m.threadId === input.thread_id)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
  if (thread.length === 0) fail(`thread "${input.thread_id}" not found`)
  return {
    mailbox: mb,
    thread: { id: input.thread_id, messages: thread },
    shaping: {
      quoted_removed: !input.include_quoted,
      quoted_trimmed_messages: 0,
      quoted_trimmed_chars: 0,
      bodies_omitted: 0,
      truncated: false,
    },
  }
}

function mailboxLabelsList(input) {
  return { mailbox: resolveMailbox(input.mailbox), labels }
}

function requireTriage(input) {
  const mb = resolveMailbox(input.mailbox)
  if (!mb.capabilities.triage) fail("mailbox_scope_missing: triage is not granted")
  return mb
}

function mailboxLabelCreate(input) {
  const mb = requireTriage(input)
  if (typeof input.name !== "string" || input.name === "") fail("name is required")
  const parts = input.name.split("/")
  let label
  for (let i = 1; i <= parts.length; i++) {
    const name = parts.slice(0, i).join("/")
    label = labels.find(l => l.name.toLowerCase() === name.toLowerCase())
    if (!label) {
      label = { id: nextId("Label"), name, type: "user" }
      labels.push(label)
      journal.push({ at: nowMs(), action: "label_create", name })
    }
  }
  return { mailbox: mb, label }
}

function resolveRefs(refs) {
  const resolved = []
  const unresolved = []
  for (const ref of refs ?? []) {
    const id = labelIdFor(ref)
    if (id) resolved.push(id)
    else unresolved.push(ref)
  }
  return { resolved, unresolved }
}

function mailboxTriagePlan(input) {
  const mb = requireTriage(input)
  const c = input.criteria ?? {}
  const a = input.action ?? {}
  const explicit = c.messageIds || c.threadIds
  if (!explicit && c.query === undefined && !c.labelIds) {
    fail("criteria needs a query, labelIds, messageIds or threadIds")
  }
  if (explicit && (c.query || c.labelIds)) {
    fail("criteria.messageIds/threadIds are mutually exclusive with criteria.query/labelIds")
  }
  if (!["markRead", "markUnread", "archive", "trash", "label"].includes(a.type)) {
    fail(`unknown action.type "${a.type}"`)
  }
  let action = { type: a.type }
  if (a.type === "label") {
    if (!a.addLabelIds?.length && !a.removeLabelIds?.length) {
      fail("action.type 'label' requires addLabelIds and/or removeLabelIds")
    }
    const add = resolveRefs(a.addLabelIds)
    const remove = resolveRefs(a.removeLabelIds)
    const unresolved = [...add.unresolved, ...remove.unresolved]
    if (unresolved.length > 0) {
      return { error: "mailbox_label_not_found", mailbox: input.mailbox, unresolved }
    }
    action = { type: "label", addLabelIds: add.resolved, removeLabelIds: remove.resolved }
  }

  let ids
  if (explicit) {
    const set = new Set(c.messageIds ?? [])
    for (const t of c.threadIds ?? []) {
      const thread = messages.filter(m => m.threadId === t)
      if (thread.length === 0) fail(`thread "${t}" not found`)
      for (const m of thread) set.add(m.id)
    }
    ids = [...set]
  } else {
    ids = runSearch({ query: c.query, label_ids: c.labelIds }).map(m => m.id)
  }
  const maxIds = input.max_ids ?? 1000
  const truncated = ids.length > maxIds
  ids = ids.slice(0, maxIds)

  const sample = ids
    .slice(0, SAMPLE_SIZE)
    .map(id => messages.find(m => m.id === id))
    .filter(Boolean)
    .map(m => ({ id: m.id, from: m.from, subject: m.subject, timestamp: m.timestamp }))

  const plan = {
    id: nextId("plan"),
    status: "pending",
    mailbox: mb.id,
    action,
    messageIds: ids,
    expiresAt: nowMs() + PLAN_TTL_MS,
  }
  plans.set(plan.id, plan)
  return {
    plan_id: plan.id,
    mailbox: mb,
    action,
    count: ids.length,
    sample,
    truncated,
    expires_at: new Date(plan.expiresAt).toISOString(),
  }
}

function applyAction(msg, action) {
  const set = new Set(msg.labelIds)
  switch (action.type) {
    case "markRead":
      set.delete("UNREAD")
      break
    case "markUnread":
      set.add("UNREAD")
      break
    case "archive":
      set.delete("INBOX")
      break
    case "trash":
      set.add("TRASH")
      set.delete("INBOX")
      break
    case "label":
      for (const id of action.addLabelIds ?? []) set.add(id)
      for (const id of action.removeLabelIds ?? []) set.delete(id)
      break
  }
  msg.labelIds = [...set]
}

function mailboxTriageApply(input) {
  requireConfirm(input)
  const plan = plans.get(input.plan_id)
  if (!plan || plan.expiresAt <= nowMs()) {
    fail(`no plan found for id "${input.plan_id}" (unknown or expired)`)
  }
  if (plan.status !== "pending") {
    fail(`plan ${plan.id} is in status "${plan.status}" — can only apply "pending" plans`)
  }
  let modified = 0
  for (const id of plan.messageIds) {
    const msg = messages.find(m => m.id === id)
    if (!msg) continue
    applyAction(msg, plan.action)
    modified++
  }
  plan.status = "applied"
  journal.push({
    at: nowMs(),
    action: plan.action.type,
    plan_id: plan.id,
    message_ids: plan.messageIds,
    modified_count: modified,
  })
  return {
    plan_id: plan.id,
    status: plan.status,
    modified_count: modified,
    batches: Math.ceil(plan.messageIds.length / 1000),
  }
}

// ── messaging tools ──────────────────────────────────────────────────────
function recipients(value, field) {
  if (value === undefined) return undefined
  const list = (Array.isArray(value) ? value : String(value).split(","))
    .map(s => String(s).trim())
    .filter(Boolean)
  for (const addr of list) {
    if (!/^[^\s@]+@[^\s@]+$/.test(addr)) fail(`${field}: invalid address "${addr}"`)
  }
  return list
}

function messagingDraft(input) {
  if (input.channel !== "mail") fail(`channel "${input.channel}" is not supported by the fake server`)
  const to = recipients(input.to, "to")
  if (!to?.length) fail("to is required")
  if (typeof input.body !== "string") fail("body is required")
  const draft = {
    id: nextId("draft"),
    channel: "mail",
    provider: "fake-mail",
    status: "pending",
    to,
    cc: recipients(input.cc, "cc"),
    bcc: recipients(input.bcc, "bcc"),
    subject: input.subject,
    body: input.body,
    replyToMessageId: input.reply_to_message_id,
    createdAt: new Date(nowMs()).toISOString(),
    providerDraftId: nextId("provider-draft"),
  }
  drafts.set(draft.id, draft)
  return {
    draft_id: draft.id,
    channel: draft.channel,
    provider: draft.provider,
    status: draft.status,
    preview: draft.body.slice(0, 200),
    mailbox_draft: { created: true, provider_draft_id: draft.providerDraftId, visible_in: "mailbox" },
  }
}

function messagingDraftUpdate(input) {
  const draft = pendingDraft(input.draft_id, "revised")
  const patch = {
    to: recipients(input.to, "to"),
    cc: recipients(input.cc, "cc"),
    bcc: recipients(input.bcc, "bcc"),
    subject: input.subject,
    body: input.body,
  }
  const changed = Object.keys(patch).filter(k => patch[k] !== undefined)
  if (changed.length === 0) {
    fail("nothing to change — pass at least one of to, cc, bcc, subject, body")
  }
  for (const k of changed) draft[k] = patch[k]
  draft.updatedAt = new Date(nowMs()).toISOString()
  return {
    draft_id: draft.id,
    channel: draft.channel,
    provider: draft.provider,
    status: draft.status,
    updated_fields: changed,
    updated_at: draft.updatedAt,
    mailbox_draft: { updated: true, provider_draft_id: draft.providerDraftId, visible_in: "mailbox" },
  }
}

function messagingList(input) {
  const list = [...drafts.values()].filter(
    d => (!input.channel || d.channel === input.channel) && (!input.status || d.status === input.status),
  )
  return {
    count: list.length,
    drafts: list.map(d => ({
      draft_id: d.id,
      channel: d.channel,
      provider: d.provider,
      status: d.status,
      to: d.to,
      ...(d.cc !== undefined && { cc: d.cc }),
      ...(d.bcc !== undefined && { bcc: d.bcc }),
      preview: d.body.slice(0, 200),
      subject: d.subject ?? null,
      body: d.body,
      reply_to_message_id: d.replyToMessageId ?? null,
      createdAt: d.createdAt,
      sentMessageId: d.sentMessageId,
    })),
  }
}

function messagingApprove(input) {
  requireConfirm(input)
  const draft = pendingDraft(input.draft_id, "approved")
  const sent = {
    id: nextId("msg-sent"),
    threadId: nextId("thread-sent"),
    from: mailbox.address,
    to: draft.to.join(", "),
    ...(draft.cc && { cc: draft.cc.join(", ") }),
    subject: draft.subject ?? "",
    text: draft.body,
    snippet: draft.body.slice(0, 80),
    labelIds: ["SENT"],
    timestamp: new Date(nowMs()).toISOString(),
    attachments: [],
  }
  messages.push(sent)
  draft.status = "sent"
  draft.sentMessageId = sent.id
  journal.push({ at: nowMs(), action: "send", draft_id: draft.id, message_id: sent.id, to: draft.to })
  return { draft_id: draft.id, status: draft.status, message_id: sent.id }
}

// ── test-only tools ──────────────────────────────────────────────────────
const fakeMutationJournal = () => ({ entries: journal })
function fakeClockAdvance(input) {
  if (!Number.isFinite(input.ms) || input.ms < 0) fail("ms must be a non-negative number")
  clockOffsetMs += input.ms
  return { now: new Date(nowMs()).toISOString() }
}

// ── registry ─────────────────────────────────────────────────────────────
const obj = (properties, required = []) => ({ type: "object", properties, required })
const str = description => ({ type: "string", description })
const recip = description => ({
  oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
  description,
})
const actionSchema = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["markRead", "markUnread", "archive", "trash", "label"] },
    addLabelIds: { type: "array", items: { type: "string" } },
    removeLabelIds: { type: "array", items: { type: "string" } },
  },
  required: ["type"],
}

const searchProps = {
  mailbox: mailboxProp,
  query: str("Query subset: label:, -label:, category:, from:, is:unread|important|starred, in:inbox, free words."),
  page_token: str("Cursor returned by a previous search."),
  limit: { type: "integer", minimum: 1, maximum: 50 },
  label_ids: { type: "array", items: { type: "string" } },
  include_body: { type: "boolean" },
}

const tools = [
  ["mailbox_list", "List the fake mailbox, with its capabilities.", obj({}), mailboxList],
  ["mailbox_search", "Search messages in the fake mailbox.", obj(searchProps, ["mailbox"]), mailboxSearch],
  [
    "mailbox_get_thread",
    "Read one thread.",
    obj({ mailbox: mailboxProp, thread_id: str("Thread id."), include_quoted: { type: "boolean" } }, ["mailbox", "thread_id"]),
    mailboxGetThread,
  ],
  ["mailbox_labels_list", "List labels.", obj({ mailbox: mailboxProp }, ["mailbox"]), mailboxLabelsList],
  [
    "mailbox_label_create",
    "Create a label (idempotent; nested names create their parents).",
    obj({ mailbox: mailboxProp, name: str("Label name.") }, ["mailbox", "name"]),
    mailboxLabelCreate,
  ],
  [
    "mailbox_triage_plan",
    "Build a preview plan for a bulk action. Mutates nothing. The plan expires after 15 minutes.",
    obj(
      {
        mailbox: mailboxProp,
        criteria: obj({
          query: { type: "string" },
          labelIds: { type: "array", items: { type: "string" } },
          messageIds: { type: "array", items: { type: "string" } },
          threadIds: { type: "array", items: { type: "string" } },
        }),
        action: actionSchema,
        max_ids: { type: "integer", minimum: 1 },
      },
      ["mailbox", "criteria", "action"],
    ),
    mailboxTriagePlan,
  ],
  [
    "mailbox_triage_apply",
    "Execute a pending plan, once. Requires confirm: true.",
    obj({ plan_id: str("Plan id."), confirm: { type: "boolean", const: true } }, ["plan_id", "confirm"]),
    mailboxTriageApply,
  ],
  [
    "messaging_draft",
    "Create a pending mail draft.",
    obj(
      {
        channel: { type: "string", enum: ["mail"] },
        to: recip("Recipients."),
        cc: recip("Carbon copy."),
        bcc: recip("Blind carbon copy."),
        subject: { type: "string" },
        body: { type: "string" },
        reply_to_message_id: { type: "string" },
      },
      ["channel", "to", "body"],
    ),
    messagingDraft,
  ],
  [
    "messaging_draft_update",
    "Revise a pending draft.",
    obj(
      {
        draft_id: str("Draft id."),
        to: recip("Replace recipients."),
        cc: recip("Replace cc."),
        bcc: recip("Replace bcc."),
        subject: { type: "string" },
        body: { type: "string" },
      },
      ["draft_id"],
    ),
    messagingDraftUpdate,
  ],
  [
    "messaging_list",
    "List drafts.",
    obj({ channel: { type: "string" }, status: { type: "string" } }),
    messagingList,
  ],
  [
    "messaging_approve",
    "Approve and send a pending draft. Requires confirm: true.",
    obj({ draft_id: str("Draft id."), confirm: { type: "boolean", const: true } }, ["draft_id", "confirm"]),
    messagingApprove,
  ],
  ["fake_mutation_journal", "Test-only: read the mutation log.", obj({}), fakeMutationJournal],
  [
    "fake_clock_advance",
    "Test-only: move the server clock forward.",
    obj({ ms: { type: "number" } }, ["ms"]),
    fakeClockAdvance,
  ],
]
const handlers = new Map(tools.map(([name, , , fn]) => [name, fn]))

// ── JSON-RPC over stdio ──────────────────────────────────────────────────
const send = msg => process.stdout.write(`${JSON.stringify(msg)}\n`)
const reply = (id, result) => send({ jsonrpc: "2.0", id, result })
const replyError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } })

function handle(req) {
  const { id, method, params } = req
  const isNotification = id === undefined
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-mail-server", version: "0.0.0" },
      })
    case "ping":
      return reply(id, {})
    case "tools/list":
      return reply(id, {
        tools: tools.map(([name, description, inputSchema]) => ({ name, description, inputSchema })),
      })
    case "tools/call": {
      const fn = handlers.get(params?.name)
      if (!fn) return replyError(id, -32602, `unknown tool "${params?.name}"`)
      try {
        const out = fn(params.arguments ?? {})
        return reply(id, { content: [{ type: "text", text: JSON.stringify(out) }] })
      } catch (err) {
        if (!(err instanceof ToolError)) throw err
        return reply(id, {
          isError: true,
          content: [{ type: "text", text: `${params.name}: ${err.message}` }],
        })
      }
    }
    default:
      if (!isNotification) replyError(id, -32601, `method not found: ${method}`)
  }
}

createInterface({ input: process.stdin }).on("line", line => {
  if (!line.trim()) return
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return replyError(null, -32700, "parse error")
  }
  try {
    handle(req)
  } catch (err) {
    if (req.id !== undefined) replyError(req.id, -32603, err instanceof Error ? err.message : String(err))
  }
})
