/**
 * `@agentproto/sdk/plugin`: types for `agentproto/plugin/v1` packages
 * (PLUGINS.md): the substrate / dispatcher / executor / state-store factory
 * signatures the CLI registry calls, and the multi-agent runtime contracts
 * they return. Types only: a plugin is loaded by the CLI, it never imports it.
 */
export type {
  AdapterConfig,
  AdapterContext,
  DispatcherFactory,
  ExecutorFactory,
  StateStoreFactory,
  SubstrateFactory,
} from "@agentproto/cli/registry/runtime"
export type {
  Dispatcher,
  ParticipantExecutor,
  StateStore,
  Substrate,
  Turn,
  TurnInput,
} from "@agentproto/agent-runtime"
