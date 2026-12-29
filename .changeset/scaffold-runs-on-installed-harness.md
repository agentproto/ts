---
"create-agentproto-app": minor
---

A generated app now runs on the coding agent installed and signed in on the machine, not on Claude: every template's agent says `model: auto`. The `react-ts` template ships an "Ask the agent" button that starts the agent with `app_run` and shows its reply, reads the reply with `agent_output` (listed in `ui.tools`), and stops polling once `app_status` says the run is over. Its `pnpm-workspace.yaml` lets esbuild run its install script, so `pnpm install` ends without an error on recent pnpm. The next steps show `pnpm install` only when pnpm is installed and `npm install --prefix ui` otherwise, and say a daemon and a signed-in agent are needed.
