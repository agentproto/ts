/**
 * @agentproto/sandbox-daytona — Daytona `SandboxProvider` for @agentproto/sandbox.
 *
 * Isolated from `@agentproto/sandbox` so the provider-agnostic schema core
 * never pulls the `@daytona/sdk` SDK — see AIP-36 (SANDBOX.md), which
 * lists e2b/modal/daytona/blaxel as day-1 provider ids.
 */

export { daytonaSandboxProvider, createDaytonaSandboxProvider } from "./provider.js"
export type { DaytonaClientLike, DaytonaSandboxLike } from "./provider.js"
