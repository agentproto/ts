import { createHash, createPrivateKey, timingSafeEqual } from "node:crypto"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { createServer } from "node:https"
import { dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { createApprovalTelegramBridge, APPROVAL_CHANNEL } from "@agentproto/reach-telegram"
import { z } from "zod"
import { createApprovalsEngine } from "../approvals/engine.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { readBoundedJson } from "../http/http-request-body.js"
import { SUDO_APPROVAL_KIND, SUDO_TICKET_MAX_AGE_SECONDS, sudoIntentSchema, sudoRequestSchema, sudoStatusSchema, type SudoResult } from "./contract.js"
import { signSudoTicket, sudoKeyId } from "./ticket.js"

const authorityConfig = z.object({
  bind: z.string().min(1),
  port: z.number().int().min(1024).max(65535),
  requestToken: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  telegram: z.object({
    token: z.string().regex(/^[0-9]+:[A-Za-z0-9_-]+$/),
    chat: z.string().regex(/^-?[0-9]+$/),
    users: z.array(z.string().regex(/^[0-9]+$/)).min(1),
  }).strict(),
  allow: z.array(sudoIntentSchema.omit({ keyId: true })).min(1).max(500),
}).strict()

const ownerSchema = z.string().regex(/^[a-f0-9]{64}$/)
const wireRequest = z.object({ owner: ownerSchema, request: sudoRequestSchema }).strict()
const wireStatus = z.object({ owner: ownerSchema, request: sudoStatusSchema }).strict()
const MAX_PENDING = 10

function privateDirectory(path: string): string {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("the sudo authority requires a separate Unix account")
  if (uid === 0) throw new Error("the sudo authority must not run as root")
  const dir = resolve(path)
  if (realpathSync(dir) !== dir) throw new Error("authority directory must use its canonical path")
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error("authority directory must be owned by the service account and private")
  }
  for (let parent = dirname(dir); ; parent = dirname(parent)) {
    const info = lstatSync(parent)
    if ((info.uid !== 0 && info.uid !== uid) || (info.mode & 0o022) !== 0) {
      throw new Error("authority directory has an untrusted parent")
    }
    if (parent === dirname(parent)) break
  }
  return dir
}

function privateFile(dir: string, name: string): Buffer {
  const path = join(dir, name)
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
    throw new Error(`authority file ${name} must be a private regular file owned by the service account`)
  }
  return readFileSync(path)
}

export async function serveSudoAuthority(directory: string, signal: AbortSignal): Promise<void> {
  const dir = privateDirectory(directory)
  let configJson: unknown
  try {
    configJson = JSON.parse(privateFile(dir, "config.json").toString("utf8"))
  } catch {
    throw new Error("could not read private sudo authority configuration")
  }
  const parsed = authorityConfig.safeParse(configJson)
  if (!parsed.success) throw new Error("invalid sudo authority configuration")
  const config = parsed.data
  const key = createPrivateKey(privateFile(dir, "signing-key.pem"))
  if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error("authority signing key must be RSA with at least 2048 bits")
  }
  const keyId = sudoKeyId(key)
  const events = createSessionEventBus()
  const engine = createApprovalsEngine({
    homeDir: dir, sessionEvents: events, channels: [APPROVAL_CHANNEL],
    defaultTtlMs: 15 * 60 * 1000, sudoAuthority: true,
  })
  const actors = new Set(config.telegram.users)
  const bridge = createApprovalTelegramBridge({
    events, engine, alias: "sudo", chatId: config.telegram.chat,
    allowedUserIds: config.telegram.users,
    telegramCreds: { read: async () => ({ token: config.telegram.token }) },
    announceOnRequested: false,
  })
  const bearer = createHash("sha256").update(`Bearer ${config.requestToken}`).digest()
  const server = createServer({
    key: privateFile(dir, "tls-key.pem"), cert: privateFile(dir, "tls-cert.pem"),
    minVersion: "TLSv1.2",
  }, async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
      res.end(JSON.stringify(body))
    }
    const actual = createHash("sha256").update(req.headers.authorization ?? "").digest()
    if (!timingSafeEqual(actual, bearer) || req.headers.origin !== undefined) {
      send(403, { ok: false })
      return
    }
    if (req.method !== "POST" || (req.url !== "/request" && req.url !== "/status")) {
      send(404, { ok: false })
      return
    }
    try {
      const input = await readBoundedJson(req, 4096)
      const result = await (req.url === "/request" ? request(input) : status(input))
      send(200, result)
    } catch {
      send(503, { ok: false, error: "authority_unavailable" })
    }
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 5_000
  server.maxConnections = 32

  function admit(operation: z.infer<typeof sudoRequestSchema>) {
    return config.allow.filter(row =>
      row.machine === operation.target && row.id === operation.id && row.source === operation.source &&
      row.operation === operation.operation && row.version === operation.version
    )
  }

  async function request(input: unknown): Promise<SudoResult> {
    const parsedRequest = wireRequest.safeParse(input)
    if (!parsedRequest.success) return { ok: false, error: "invalid_input" }
    const { owner, request: operation } = parsedRequest.data
    const [allowed, duplicate] = admit(operation)
    if (!allowed || duplicate) return { ok: false, error: "package_not_allowed" }
    if (engine.list({ status: "pending" }).length >= MAX_PENDING) return { ok: false, error: "request_capacity" }
    const intent = { ...allowed, keyId }
    const record = engine.request({
      kind: SUDO_APPROVAL_KIND,
      target: "action:system-package:manage",
      facts: { attested: true, category: "install", source: { type: "host", id: "sudo", verified: true }, control: "host" },
      title: "Approve a machine-wide WinGet operation",
      preview: {
        summary: `${intent.operation} ${intent.id} ${intent.version} on ${intent.machine}`,
        sections: [{
          title: "Package and destination",
          body: [
            `Package: ${intent.id}`, `Version: ${intent.version}`, `Source: ${intent.source}`,
            `Operation: ${intent.operation}`, `Machine: ${intent.machine}`, `Audience: ${intent.audience}`,
            `Installer: ${intent.architecture} ${intent.installerType}`, `Account: ${intent.agentSid}`,
            "Scope: machine. Approval accepts the package and source agreements.",
          ].join("\n"),
        }],
      },
      payload: intent,
      approver: "human",
      channels: [APPROVAL_CHANNEL],
    }, { sessionId: owner })
    try {
      if (!(await bridge.announce(record.id)).posted) throw new Error("card unavailable")
    } catch {
      await engine.cancel(record.id, { sessionId: owner })
      return { ok: false, error: "authority_unavailable" }
    }
    return { ok: true, id: record.id, machine: intent.machine, status: "pending", package: { operation: intent.operation, id: intent.id, source: intent.source, version: intent.version } }
  }

  function status(input: unknown): SudoResult & { ticket?: string } {
    const parsedStatus = wireStatus.safeParse(input)
    if (!parsedStatus.success) return { ok: false, error: "invalid_input" }
    const { owner, request: { id, target } } = parsedStatus.data
    const record = engine.get(id)
    if (record?.kind !== SUDO_APPROVAL_KIND ||
        !("sessionId" in record.requestedBy) || record.requestedBy.sessionId !== owner) {
      return { ok: false, error: "request_not_found" }
    }
    const payload = sudoIntentSchema.safeParse(engine.getPayload(id))
    if (!payload.success || payload.data.machine !== target) return { ok: false, error: "wrong_machine" }
    const intent = payload.data
    const packageOperation = { operation: intent.operation, id: intent.id, source: intent.source, version: intent.version }
    const receipt = { ok: true as const, id, machine: target, package: packageOperation }
    if (record.status === "denied" || record.status === "cancelled") return { ...receipt, status: "denied" }
    const now = Math.floor(Date.now() / 1000)
    const decided = record.decision ? Math.floor(Date.parse(record.decision.decidedAt) / 1000) : undefined
    const [allowed, duplicate] = admit({ ...packageOperation, target })
    if (!allowed || duplicate || intent.keyId !== keyId || intent.audience !== allowed.audience ||
        intent.agentSid !== allowed.agentSid || intent.architecture !== allowed.architecture ||
        intent.installerType !== allowed.installerType) {
      return { ...receipt, status: "expired" }
    }
    if (record.status === "pending") return { ...receipt, status: "pending" }
    if (decided === undefined || !Number.isFinite(decided) || now >= decided + SUDO_TICKET_MAX_AGE_SECONDS) {
      return { ...receipt, status: "expired" }
    }
    if (!record.decision?.signaturePath) return { ...receipt, status: "pending" }
    const consumed = engine.consumeSudo(id, intent, APPROVAL_CHANNEL, actors, current =>
      signSudoTicket(key, intent, id, current.decision!.decidedAt),
    )
    if (!consumed.sudoTicket || consumed.sudoTicket.expires <= now) return { ...receipt, status: "expired" }
    return { ...receipt, status: "ticket_issued", ticket: consumed.sudoTicket.envelope }
  }

  await new Promise<void>((ready, reject) => {
    server.once("error", reject)
    server.listen(config.port, config.bind, ready)
  })
  bridge.start()
  try {
    let offset: number | undefined
    while (!signal.aborted) {
      try {
        const response = await fetch(`https://api.telegram.org/bot${config.telegram.token}/getUpdates`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ offset, timeout: 20, allowed_updates: ["callback_query"] }),
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
        })
        const data = await response.json() as { ok?: boolean; result?: Array<{ update_id: number }> }
        if (!response.ok || !data.ok || !Array.isArray(data.result)) throw new Error("polling unavailable")
        for (const update of data.result) {
          if (!Number.isSafeInteger(update.update_id)) continue
          await bridge.handleUpdate(update)
          offset = update.update_id + 1
        }
      } catch {
        if (!signal.aborted) await delay(5000, undefined, { signal }).catch(() => undefined)
      }
    }
  } finally {
    bridge.stop()
    engine.dispose()
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
  }
}
