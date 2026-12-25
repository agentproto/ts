/**
 * The opt-in suite that runs against a Stripe account in test mode
 * (`test:live`). Without `BILLING_LIVE_TESTS=1` every scenario is skipped.
 */
import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["src/__tests__/live/**/*.live.test.ts"],
    globalSetup: ["src/__tests__/live/global-setup.ts"],
    // One scenario file at a time: they share one account.
    fileParallelism: false,
    testTimeout: 15 * 60_000,
    hookTimeout: 5 * 60_000,
  },
})
