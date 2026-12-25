---
"@agentproto/sdk": patch
"create-agentproto-app": patch
---

Fix the first-run experience for new users. The `@agentproto/sdk` README example now declares the tool with `defineTool` and gives it a body through a driver (`implementTool` + `defineDriver` + `runTool`), instead of passing `execute` to `defineTool`, which throws. `create-agentproto-app` lists the `trame` template in `--help`, prints next steps that match what `trame` generates (no `pnpm install`: it has no `package.json`), and says where the `agentproto` command comes from (`npm i -g @agentproto/cli`).
