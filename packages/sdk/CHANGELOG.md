# @agentproto/sdk

## 0.2.0

### Minor Changes

- Release the packages that carry another released package.

  - `@agentproto/sdk` (minor): it bundles @agentproto/acp, @agentproto/adapter-browser, @agentproto/adapter-browser-chrome, @agentproto/app, @agentproto/apps, @agentproto/auth, @agentproto/cli, @agentproto/command-sandbox, @agentproto/harness, @agentproto/inference-endpoint, @agentproto/model-catalog, @agentproto/pairing-host, @agentproto/provider-kit, @agentproto/rendezvous, @agentproto/sandbox, @agentproto/sandbox-box, @agentproto/sandbox-computer, @agentproto/sandbox-daytona, @agentproto/sandbox-e2b, @agentproto/sandbox-gaara, @agentproto/sandbox-instabox, @agentproto/sentinel, @agentproto/session-presets, @agentproto/voice, @agentproto/workflow-runtime, @agentproto/worktree.

### Patch Changes

- 9ef9da3: Require an auth token when starting the daemon on a non-loopback bind address, and raise the minimum `ws` dependency to `^8.23.4`. Box and Daytona sandboxes created by an earlier version have no daemon token, so reconnecting to them is now refused: recreate them (nothing is deleted automatically).

## 0.1.4

### Patch Changes

- Release the packages that carry another released package.

  - `@agentproto/sdk` (patch): it bundles @agentproto/acp, @agentproto/app, @agentproto/app-client, @agentproto/apps, @agentproto/auth, @agentproto/batch, @agentproto/cli, @agentproto/collection, @agentproto/driver, @agentproto/driver-cli, @agentproto/driver-http, @agentproto/harness, @agentproto/manifest, @agentproto/model-catalog, @agentproto/pairing-host, @agentproto/role, @agentproto/sandbox, @agentproto/sandbox-e2b, @agentproto/secrets, @agentproto/sentinel, @agentproto/skill, @agentproto/tool, @agentproto/workflow, @agentproto/worktree.

## 0.1.3

### Patch Changes

- Release the packages that carry another released package.

  - `@agentproto/sdk` (patch): it bundles @agentproto/acp, @agentproto/adapter-browser-chrome, @agentproto/agent, @agentproto/agent-runtime, @agentproto/app, @agentproto/app-client, @agentproto/apps, @agentproto/auth, @agentproto/cli, @agentproto/collection, @agentproto/command-sandbox, @agentproto/corpus, @agentproto/doctype, @agentproto/driver, @agentproto/harness, @agentproto/identity, @agentproto/knowledge, @agentproto/manifest, @agentproto/memory, @agentproto/model-catalog, @agentproto/operator, @agentproto/persona, @agentproto/playbook, @agentproto/policy, @agentproto/role, @agentproto/routine, @agentproto/sandbox, @agentproto/secrets, @agentproto/skill, @agentproto/tool, @agentproto/work, @agentproto/workflow, @agentproto/workflow-loader, @agentproto/workflow-runtime, @agentproto/workspace, @agentproto/worktree.

## 0.1.2

### Patch Changes

- c87d68b: Fix the first-run experience for new users. The `@agentproto/sdk` README example now declares the tool with `defineTool` and gives it a body through a driver (`implementTool` + `defineDriver` + `runTool`), instead of passing `execute` to `defineTool`, which throws. `create-agentproto-app` lists the `trame` template in `--help`, prints next steps that match what `trame` generates (no `pnpm install`: it has no `package.json`), and says where the `agentproto` command comes from (`npm i -g @agentproto/cli`).

  The `@agentproto/tool` README shows the same fix: a contract-only `defineTool`, a body bound with `implementTool` + `defineDriver` and called through `runTool`, and a corrected description of what `runTool` does (the handle has no `execute` method).

## 0.1.1

### Patch Changes

- 42217df: The ACP client and server now run on `@agentclientprotocol/sdk` 2.x, still speaking ACP v1 on the wire.

  `AcpClient.connection` is now the SDK's `ClientConnection` and `AcpServer.connection` its `AgentConnection`, because SDK 2.0 removed `ClientSideConnection` and `AgentSideConnection`: call `connection.agent.request(method, params)` instead of a named method. `AcpClientOptions.handlers` keeps its shape and is exported as `AcpClientHandlers`. A `usage_update` with a negative or fractional `used` or `size` is now dropped by the SDK, and a terminal request the client has no handler for is answered with "method not found". The ACP server now also answers `initialize`, `authenticate`, `session/new` and `session/load`, which it does not implement, with "method not found" instead of an internal error.

- 1ad37c6: Guard variables written in the user's Codex config (`[shell_environment_policy.set]`), for the Codex app for instance, no longer change the Codex sessions the daemon guards. Those sessions keep the guard settings the daemon gave them, or the host's.
- cb85f67: The command guard now covers the commands of Codex sessions and the terminals the daemon opens.

  Codex runs each command in a login shell, which put the real tools back ahead of the guard's PATH shims. A guarded Codex session now also gets the daemon's PATH through `shell_environment_policy.set.PATH` in its `CODEX_CONFIG`; the user's Codex config file is only read, its other variables still apply, and a `PATH` it sets stays behind the shims. Codex sessions follow the host's configured guard mode, like other agents.

  Terminals (`terminal_start`, the terminal panel, a restart into a terminal) get the installed shims first on PATH, with the caller `terminal` in the journal and in `observe` mode unless their caller or the daemon's env sets `AGENTPROTO_COMMAND_GUARD`: they are journaled, never blocked.

  `@agentproto/sdk` now declares `smol-toml`, which the bundled harness imports.

## 0.1.0

### Minor Changes

- 97e67fd: First public release of `@agentproto/sdk`: one package to build on agentproto. Tools, drivers, apps, agents, workflows, harnesses, plugins and app UIs, one subpath each (`/tool`, `/driver`, `/app`, `/agent`, `/workflow`, `/adapter`, `/plugin`, `/client`, `/client/react`, `/mastra`, plus the experimental `/embed/*`). The internal `@agentproto/*` packages it is built from are bundled in.
