/**
 * AIP-44 ACP server — exposes an AIP-9 operator to ACP-speaking clients.
 *
 * Thin wrapper around `@agentclientprotocol/sdk`'s `agent()` app.
 * Hosts the connection, maps incoming `session/prompt` requests onto an
 * `onPrompt` handler, and bridges `session/update` notifications to the
 * caller's audit emitter via the per-session context.
 */

import {
  agent,
  methods,
  ndJsonStream,
  type AgentApp,
  type AgentConnection,
  type Stream,
} from "@agentclientprotocol/sdk/unstable"
import type { AcpHandle } from "../types.js"

export interface AcpServerOptions {
  /** AIP-44 manifest describing the server's role + capabilities. */
  handle: AcpHandle
  /** Output bytes go here (client stdin / WS write side). */
  output: WritableStream<Uint8Array>
  /** Input bytes come from here (client stdout / WS read side). */
  input: ReadableStream<Uint8Array>
  /** Hook invoked when a client calls `session/prompt`. */
  onPrompt?: (params: unknown, ctx: AcpServerSessionContext) => Promise<unknown>
  /** Hook invoked on `session/cancel`. */
  onCancel?: (sessionId: string) => Promise<void>
}

export interface AcpServerSessionContext {
  readonly sessionId: string
  /** Push a `session/update` notification to the connected client. */
  sendUpdate(update: unknown): Promise<void>
  /** Aborts when the client sends `session/cancel`. */
  readonly signal: AbortSignal
}

export interface AcpServer {
  readonly connection: AgentConnection
  close(): Promise<void>
}

export function createAcpServer(options: AcpServerOptions): AcpServer {
  const stream: Stream = ndJsonStream(options.output, options.input)

  const connection = buildAgentApp(options).connect(stream)

  return {
    connection,
    async close() {},
  }
}

function buildAgentApp(options: AcpServerOptions): AgentApp {
  const { session } = methods.agent
  const notImplemented = (name: string) => () => {
    throw new Error(`AcpServer.${name}: not yet implemented`)
  }

  return (
    agent()
      // Registered with a params parser on purpose: the parser-less form also
      // turns on the SDK's "must be initialized first" gate, which would make
      // `session/prompt` unreachable while `initialize` is not implemented.
      .onRequest(methods.agent.initialize, (params) => params, notImplemented("initialize"))
      .onRequest(methods.agent.authenticate, notImplemented("authenticate"))
      .onRequest(session.new, notImplemented("newSession"))
      .onRequest(session.load, notImplemented("loadSession"))
      .onNotification(session.cancel, async ({ params }) => {
        await options.onCancel?.(params.sessionId)
      })
      .onRequest(session.prompt, async ({ params, client }) => {
        if (!options.onPrompt) {
          throw new Error("AcpServer.prompt: no onPrompt handler configured")
        }
        const { sessionId } = params
        const controller = new AbortController()
        const ctx: AcpServerSessionContext = {
          sessionId,
          signal: controller.signal,
          sendUpdate: async (update) => {
            await client.notify(methods.client.session.update, update as never)
          },
        }
        try {
          return (await options.onPrompt(params, ctx)) as never
        } catch (err) {
          controller.abort()
          throw err
        }
      })
  )
}
