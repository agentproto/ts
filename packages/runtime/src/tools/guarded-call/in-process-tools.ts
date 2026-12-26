/**
 * The one place that reaches the MCP SDK's undeclared `_registeredTools` map: to CALL a daemon tool's handler in-process (no
 * transport), to list the names, and to read the `readOnlyHint` a tool was registered with. Callers go through
 * `createGuardedToolCall` (guarded-call.ts), never through this.
 *
 * Second use, `isToolRegistered`: whether a server has a tool of this name, for the answer to a call that names none
 * (`apps/exposed-tools.ts`). It gives back neither the map nor a tool, so it is no way to reach one.
 */

import { AsyncLocalStorage } from "node:async_hooks"

const dispatching = new AsyncLocalStorage<true>()

/** True inside a handler the daemon called in-process, where the call carries no caller identity of its own. */
export function isInProcessDispatch(): boolean {
  return dispatching.getStore() === true
}

type Registered = { handler: (args: unknown, extra: unknown) => unknown; annotations?: { readOnlyHint?: boolean } }

export interface InProcessTools {
  call(name: string, inputs: Record<string, unknown>): Promise<unknown>
  hint(name: string): Promise<boolean | undefined>
  names(): Promise<string[]>
}

/** Whether `server` has a tool of this name; `"unreadable"` when the SDK keeps its tools any other way than in a plain object. */
export function isToolRegistered(server: object, name: string): boolean | "unreadable" {
  const known: unknown = Reflect.get(server, "_registeredTools")
  if (typeof known !== "object" || known === null || ![Object.prototype, null].includes(Object.getPrototypeOf(known))) return "unreadable"
  return Object.hasOwn(known, name)
}

/** `server` resolves the daemon's internal McpServer (built lazily by the caller, out of any run's context). */
export function inProcessTools(server: () => Promise<unknown>): InProcessTools {
  const registered = async (): Promise<Record<string, Registered> | undefined> =>
    ((await server()) as { _registeredTools?: Record<string, Registered> })._registeredTools
  return {
    async call(name, inputs) {
      const tool = (await registered())?.[name]
      if (!tool) throw new Error(`routine/cron tool dispatch: unknown daemon tool "${name}"`)
      return dispatching.run(true, () => tool.handler(inputs, {}))
    },
    hint: async name => (await registered())?.[name]?.annotations?.readOnlyHint,
    names: async () => Object.keys((await registered()) ?? {}),
  }
}
