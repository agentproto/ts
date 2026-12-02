/**
 * Transport seams: a WebSocket factory, injectable so the provider runs
 * against recorded exchanges in tests. The default wraps the `ws` package.
 */
import WebSocket from "ws"
import type { VoiceSocket, VoiceSocketFactory } from "@agentproto/voice"

export const nodeSocketFactory: VoiceSocketFactory = (url, init) => {
  const ws = new WebSocket(url, init?.headers ? { headers: init.headers } : undefined)
  const sock: VoiceSocket = {
    send: data => ws.send(data),
    close: code => ws.close(code),
    on(event: string, cb: never) {
      if (event === "message") ws.on("message", (d: WebSocket.RawData) => (cb as (s: string) => void)(d.toString()))
      else if (event === "close") ws.on("close", (code: number) => (cb as (c?: number) => void)(code))
      else ws.on(event, cb)
    },
  }
  return sock
}

export interface QwenTransport {
  /** Default: the `ws` package. */
  socket?: VoiceSocketFactory
  /**
   * WebSocket endpoint base. Overrides the workspace/region and legacy
   * domains entirely: `<wsBaseUrl>/api-ws/v1/realtime?model=<model>`.
   */
  wsBaseUrl?: string
  /**
   * Alibaba Cloud Model Studio workspace id: the realtime endpoint is then
   * `wss://<workspaceId>.<region>.maas.aliyuncs.com/api-ws/v1/realtime`.
   * Without one, the legacy international domain is used.
   */
  workspaceId?: string
  /** Default: `ap-southeast-1` (only used with `workspaceId`). */
  region?: string
}

/** Default Model Studio region of the realtime endpoint. */
export const DEFAULT_REGION = "ap-southeast-1"
/** Legacy international endpoint, still usable without a workspace id. */
export const LEGACY_WS_BASE_URL = "wss://dashscope-intl.aliyuncs.com"
/** QwenCloud Live endpoint, usable without a workspace id. */
export const QWENCLOUD_WS_BASE_URL = "wss://ap-southeast-1.maas.qwencloudapi.com"

/** The realtime WebSocket URL for a model and a transport configuration. */
export function qwenRealtimeUrl(model: string, cfg: QwenTransport = {}): string {
  const base =
    cfg.wsBaseUrl ??
    (cfg.workspaceId ? `wss://${cfg.workspaceId}.${cfg.region ?? DEFAULT_REGION}.maas.aliyuncs.com` : LEGACY_WS_BASE_URL)
  return `${base}/api-ws/v1/realtime?model=${model}`
}

/**
 * The Live WebSocket URL for the `qwen-audio-3.1-live` service. The legacy
 * `/api-ws/v1/realtime` path is deprecated for this service and never used:
 * without a `workspaceId`, the QwenCloud endpoint is the default.
 */
export function qwenLiveUrl(model: string, cfg: QwenTransport = {}): string {
  const base =
    cfg.wsBaseUrl ??
    (cfg.workspaceId ? `wss://${cfg.workspaceId}.${cfg.region ?? DEFAULT_REGION}.maas.aliyuncs.com` : QWENCLOUD_WS_BASE_URL)
  return `${base}/api-ws/v1/live?model=${model}`
}
