import { randomBytes } from "node:crypto"
import { assertBotAlias } from "../operator-proof/owner-keys.js"
import type { InboundEndpointStore } from "./inbound-endpoints.js"

export function isApprovalWebhookAddress(url: string, slug: string, bases: readonly string[]): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === "https:" && !parsed.username && !parsed.password &&
      !parsed.search && !parsed.hash &&
      bases.some(base => url === `${base.replace(/\/+$/, "")}/inbound/${slug}`)
  } catch {
    return false
  }
}

interface WebhookInfo {
  url?: string
  has_custom_certificate?: boolean
  max_connections?: number
  allowed_updates?: string[]
}

type Method = "getWebhookInfo" | "setWebhook"
type BotApi = (token: string, method: Method, body?: Record<string, unknown>) => Promise<{ ok: boolean; result?: unknown }>

async function callBotApi(token: string, method: Method, body?: Record<string, unknown>) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  })
  return await response.json() as { ok: boolean; result?: unknown }
}

export interface RenewalDeps {
  store: InboundEndpointStore
  publicUrls(): readonly string[]
  confirmProcess(url: string): Promise<boolean>
  readToken(alias: string): Promise<string | undefined>
  callTelegram?: BotApi
  warn?(message: string): void
  stopped?(): boolean
}

export async function renewApprovalWebhook(slug: string, deps: RenewalDeps): Promise<void> {
  const entry = deps.store.get(slug)
  if (entry?.provider !== "telegram" || entry.approvalWebhook !== "carried-over-v1" ||
      !entry.secret || !entry.enabled || !deps.store.saveWebhookRenewal || deps.stopped?.()) return
  const warn = (reason: string): void => {
    (deps.warn ?? console.warn)(`[inbound-endpoints] approval webhook renewal deferred: ${reason}. Automatic renewal will retry. To renew manually, run agentproto approvals secure-webhook.`)
  }
  try {
    assertBotAlias(entry.alias)
    const token = await deps.readToken(entry.alias)
    if (!token) return warn("no Telegram bot token is available")
    const api = deps.callTelegram ?? callBotApi
    const before = await api(token, "getWebhookInfo")
    if (!before.ok) return warn("Telegram did not provide webhook settings")
    const info = before.result as WebhookInfo | undefined
    const url = info?.url
    if (typeof url !== "string" || !isApprovalWebhookAddress(url, slug, deps.publicUrls())) {
      return warn("the webhook does not match this daemon's public address")
    }
    if (!info || info.has_custom_certificate !== false) return warn("the webhook certificate could not be preserved")
    if (!await deps.confirmProcess(url)) return warn("the public address did not reach this process")
    if (deps.stopped?.() || deps.store.get(slug) !== entry ||
        !isApprovalWebhookAddress(url, slug, deps.publicUrls())) return

    const saved = entry.pendingWebhookSecret
    const resumable = typeof saved === "string" && /^[a-f0-9]{64}$/.test(saved)
    const secret = resumable ? saved : randomBytes(32).toString("hex")
    const pending = resumable ? entry : { ...entry, pendingWebhookSecret: secret }
    if (pending !== entry && !deps.store.saveWebhookRenewal(entry, pending)) {
      return warn("the pending secret could not be saved")
    }

    const applied = await api(token, "setWebhook", {
      url,
      secret_token: secret,
      max_connections: info.max_connections,
      allowed_updates: info.allowed_updates,
      drop_pending_updates: false,
    })
    if (!applied.ok || applied.result !== true) return warn("Telegram did not confirm the new secret")
    const after = await api(token, "getWebhookInfo")
    if (!after.ok || (after.result as WebhookInfo | undefined)?.url !== url) {
      return warn("Telegram did not confirm the webhook address")
    }
    if (!deps.store.saveWebhookRenewal(pending, {
      ...pending,
      secret,
      pendingWebhookSecret: undefined,
      approvalWebhook: "renewed-v1",
    })) warn("the confirmed secret could not be promoted")
  } catch {
    warn("the webhook renewal request failed")
  }
}

export function startApprovalWebhookRenewal(deps: RenewalDeps): () => void {
  let stopped = false
  const run = async (): Promise<void> => {
    for (const { slug } of deps.store.list()) {
      if (stopped) return
      await renewApprovalWebhook(slug, { ...deps, stopped: () => stopped })
    }
    if (!stopped) schedule(15 * 60_000)
  }
  let timer: ReturnType<typeof setTimeout>
  const schedule = (delay: number): void => {
    timer = setTimeout(() => void run(), delay)
    timer.unref()
  }
  schedule(0)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

export function approvalWebhookWarnings(store: InboundEndpointStore): { kind: string; sessionId: string; message: string }[] {
  if (!store.list().some(entry => entry.approvalWebhook === "carried-over-v1")) return []
  return [{
    kind: "approval_webhook_renewal",
    sessionId: "",
    message: "Telegram approval webhook renewal is pending. To renew manually, run agentproto approvals secure-webhook.",
  }]
}
