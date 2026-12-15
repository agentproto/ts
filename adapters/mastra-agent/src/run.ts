/**
 * Boots the ACP server over stdio — the standard wiring for a spawned ACP
 * agent (mirrors the @agentclientprotocol/sdk agent example): the agent writes
 * JSON-RPC to stdout and reads from stdin.
 */

import { Readable, Writable } from "node:stream"
import { agent, methods, ndJsonStream, type AgentConnection } from "@agentclientprotocol/sdk/unstable"
import { MastraAcpAgent, type ControllerFactory } from "./acp-host.js"

export function runAcpOverStdio(
  buildController: ControllerFactory,
): AgentConnection {
  // ndJsonStream(writable, readable): outgoing bytes -> stdout, incoming <- stdin.
  const toClient = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>
  const fromClient = Readable.toWeb(
    process.stdin,
  ) as unknown as ReadableStream<Uint8Array>
  const stream = ndJsonStream(toClient, fromClient)
  const { session } = methods.agent
  const connection: AgentConnection = agent()
    .onRequest(methods.agent.initialize, ({ params }) => host.initialize(params))
    .onRequest(methods.agent.authenticate, ({ params }) => host.authenticate(params))
    .onRequest(session.new, ({ params }) => host.newSession(params))
    .onRequest(session.load, ({ params }) => host.loadSession(params))
    .onRequest(session.prompt, ({ params }) => host.prompt(params))
    .onNotification(session.cancel, ({ params }) => host.cancel(params))
    .onRequest(session.setConfigOption, ({ params }) => host.setSessionConfigOption(params))
    .onRequest(session.setMode, ({ params }) => host.setSessionMode(params))
    .connect(stream)
  const host: MastraAcpAgent = new MastraAcpAgent({
    sessionUpdate: params => connection.client.notify(methods.client.session.update, params),
    requestPermission: params => connection.client.request(methods.client.session.requestPermission, params),
  }, buildController)
  return connection
}
