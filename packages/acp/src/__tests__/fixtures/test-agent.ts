import {
  agent,
  methods,
  ndJsonStream,
  type AgentConnection,
  type AgentRequestParamsByMethod,
  type AgentRequestResponsesByMethod,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable"

type Handler<Method extends keyof AgentRequestParamsByMethod> = (
  params: AgentRequestParamsByMethod[Method],
) => Promise<AgentRequestResponsesByMethod[Method]>

export interface TestAgentHandlers {
  initialize: Handler<"initialize">
  newSession: Handler<"session/new">
  prompt: Handler<"session/prompt">
  setSessionMode?: Handler<"session/set_mode">
  cancel?: () => Promise<void>
  /** Requests outside the ACP spec, e.g. `_session/steering`. */
  extMethod?: (method: string, params: Record<string, unknown>) => Promise<unknown>
}

export interface TestAgentClient {
  sessionUpdate(params: SessionNotification): Promise<void>
  createElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse>
}

/** An in-process ACP agent on the real SDK, wired to a `createAcpClient` pipe. */
export function startTestAgent(build: (client: TestAgentClient) => TestAgentHandlers): {
  output: WritableStream<Uint8Array>
  input: ReadableStream<Uint8Array>
} {
  const toAgent = new TransformStream<Uint8Array, Uint8Array>()
  const toClient = new TransformStream<Uint8Array, Uint8Array>()
  const handlers = build({
    sessionUpdate: params => connection.client.notify(methods.client.session.update, params),
    createElicitation: params => connection.client.request(methods.client.elicitation.create, params),
  })
  const app = agent()
    .onRequest(methods.agent.initialize, ({ params }) => handlers.initialize(params))
    .onRequest(methods.agent.session.new, ({ params }) => handlers.newSession(params))
    .onRequest(methods.agent.session.prompt, ({ params }) => handlers.prompt(params))
    .onNotification(methods.agent.session.cancel, () => handlers.cancel?.())
  const { setSessionMode, extMethod } = handlers
  if (setSessionMode) {
    app.onRequest(methods.agent.session.setMode, ({ params }) => setSessionMode(params))
  }
  if (extMethod) {
    app.onRequest("*", ({ method, params }) => extMethod(method, params as Record<string, unknown>))
  }
  const connection: AgentConnection = app.connect(ndJsonStream(toClient.writable, toAgent.readable))
  return { output: toAgent.writable, input: toClient.readable }
}
