import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    // The agent env filter decides from the machine's home: a test that needs the
    // ambient environment to reach the child must not depend on that home.
    env: { AGENTPROTO_AGENT_ENV_FILTER: "off" },
  },
})
