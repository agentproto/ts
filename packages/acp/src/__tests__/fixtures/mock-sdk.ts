import { vi } from "vitest"

type Sdk = typeof import("@agentclientprotocol/sdk/unstable")

/** What the client under test sends the agent, by wire method. */
const RPC_BY_METHOD = {
  initialize: "initialize",
  "session/new": "newSession",
  "session/load": "loadSession",
  "session/set_config_option": "setSessionConfigOption",
  "session/set_mode": "setSessionMode",
  "session/prompt": "prompt",
  "session/cancel": "cancel",
} as const

export type RpcMocks = Partial<
  Record<(typeof RPC_BY_METHOD)[keyof typeof RPC_BY_METHOD], (params: unknown) => unknown>
>

/** The handlers the client registered, callable as the agent would. */
export interface CapturedHandlers {
  sessionUpdate(params: unknown): Promise<void>
  requestPermission(params: unknown): Promise<unknown>
}

export interface MockSdkHooks {
  /** Read on every call: `vi.mock` factories run before the test's own
   *  `const mockX = vi.fn()` declarations are initialized. */
  rpc: () => RpcMocks
  signal?: () => AbortSignal
  onConnect?: (handlers: () => CapturedHandlers) => void
}

/**
 * The SDK with only its transport replaced: `client()` records the handlers
 * the code under test registers, and the connection it returns routes each
 * outbound wire method to the matching mock. A method without a mock throws,
 * so a test cannot pass on a call it did not expect.
 */
export async function mockAcpSdk(hooks: MockSdkHooks): Promise<Sdk> {
  const actual = await vi.importActual<Sdk>("@agentclientprotocol/sdk/unstable")
  const send = (method: string, params: unknown): unknown => {
    const name = RPC_BY_METHOD[method as keyof typeof RPC_BY_METHOD]
    const mock = name && hooks.rpc()[name]
    if (!mock) throw new Error(`mock SDK: unexpected outbound "${method}"`)
    return mock(params)
  }
  const client = () => {
    const handlers = new Map<string, (ctx: { method: string; params: unknown }) => unknown>()
    const receive = async (method: string, params: unknown): Promise<unknown> => {
      const handler = handlers.get(method)
      if (!handler) throw new Error(`mock SDK: no handler registered for "${method}"`)
      return handler({ method, params })
    }
    const register = (method: string, handler: (ctx: { params: unknown }) => unknown) => {
      handlers.set(method, handler)
      return app
    }
    const app = {
      onRequest: register,
      onNotification: register,
      connect() {
        hooks.onConnect?.(() => ({
          sessionUpdate: async params => void (await receive("session/update", params)),
          requestPermission: params => receive("session/request_permission", params),
        }))
        return {
          get signal() {
            return hooks.signal?.()
          },
          agent: { request: send, notify: send },
        }
      },
    }
    return app
  }
  return { ...actual, ndJsonStream: () => ({}), client } as unknown as Sdk
}
