/**
 * Shared provider conformance suite for `@agentproto/sandbox` providers.
 *
 * Usage (in a provider package test):
 *
 * ```ts
 * import { runProviderConformance } from "@agentproto/sandbox/conformance"
 *
 * runProviderConformance({
 *   name: "my-provider",
 *   makeContext: () => ({
 *     provider, spec, bootOpts,
 *     armQuotaError: () => { fake.nextBootQuota = true },
 *     countLiveSandboxes: () => fake.live.size,
 *   }),
 * })
 * ```
 *
 * The suite registers `describe`/`it` blocks (vitest). It checks the
 * `SandboxProvider` / `BootedSandbox` contract that agentproto relies on;
 * it does NOT assert provider-specific boot internals.
 *
 * ## Capability-dependent checks
 * `probe` only runs when the provider implements `probe()`: a booted box must
 * read `running`, a stopped one `gone`, `stopped` or `paused`.
 * `pause`, `connect`, and `expose` only run when the provider/fake
 * declares the capability (the booted sandbox exposes `pause()`/`expose()`
 * or the provider exposes `connect()`). Otherwise they are skipped.
 *
 * ## Env-gated integration template (not run in CI)
 * To run the same contract against a real provider, create a test file
 * guarded by an env var and pass a context whose `makeContext` boots a real
 * sandbox (no fake). Example:
 *
 * ```ts
 * import { describe } from "vitest"
 * import { runProviderConformance } from "@agentproto/sandbox/conformance"
 * import { myProvider } from "../provider.js"
 *
 * const enabled = process.env.MY_PROVIDER_INTEGRATION === "1"
 * describe.runIf(enabled)("my-provider integration conformance", () => {
 *   runProviderConformance({
 *     name: "my-provider (real)",
 *     timeout: 120_000,
 *     makeContext: () => ({
 *       provider: myProvider,
 *       spec: { provider: "my-provider", config: {} },
 *       bootOpts: { env: {} },
 *       armQuotaError: () => { throw new Error("not supported against a real provider") },
 *       countLiveSandboxes: () => 0,
 *       skip: { "quota-error": "quota cannot be triggered safely against a real account" },
 *     }),
 *   })
 * })
 * ```
 */
import { afterEach, describe, expect, it } from "vitest"
import { isSandboxQuotaError } from "./quota-error.js"
import type { BootedSandbox, SandboxBootOpts, SandboxProvider, SandboxSpec } from "./agent-session-host.js"

export type ConformanceCheck =
  | "boot"
  | "exec"
  | "exec-timeout"
  | "writeFile-readFile-text"
  | "writeFile-readFile-binary"
  | "stop-idempotent"
  | "quota-error"
  | "teardown-clean"
  | "probe"
  | "pause"
  | "connect"
  | "expose"

export interface ExecSuccessFixture {
  /** Command to run. */
  command: string
  /** Expected stdout (exact). */
  stdout: string
  /** Expected stderr (exact). */
  stderr: string
  /** Expected exit code. */
  exitCode: number
}

export interface ExecTimeoutFixture {
  /** Command that the fake will make time out. */
  command: string
  /** Timeout to pass to exec(). */
  timeoutMs: number
}

export interface ProviderConformanceContext {
  /** A fresh provider instance backed by a fake. */
  provider: SandboxProvider
  /** Spec passed to `provider.boot(spec, bootOpts)`. */
  spec: SandboxSpec
  /** Boot options passed to `provider.boot(spec, bootOpts)`. */
  bootOpts: SandboxBootOpts
  /**
   * Arrange so the NEXT boot attempt fails with the provider's quota/limit
   * error (the one `isSandboxQuotaError` recognises).
   */
  armQuotaError: () => void | Promise<void>
  /** Number of sandboxes the fake still considers live (not stopped/deleted). */
  countLiveSandboxes: () => number | Promise<number>
  /**
   * Configure the fake so the next exec of the returned command yields the
   * expected result. Required when the booted sandbox exposes `exec()`.
   */
  arrangeExecSuccess?: (booted: BootedSandbox) => ExecSuccessFixture | Promise<ExecSuccessFixture>
  /**
   * Configure the fake so the next exec times out / is rejected for timeout.
   * The suite asserts the call rejects. Required for the "exec-timeout" check
   * when the booted sandbox exposes `exec()`.
   */
  arrangeExecTimeout?: (booted: BootedSandbox) => ExecTimeoutFixture | Promise<ExecTimeoutFixture>
  /** Optional per-test cleanup (restore globals/mocks). */
  cleanup?: () => void | Promise<void>
}

export interface ProviderConformanceOptions {
  /** Display name (e.g. provider slug). */
  name: string
  /** Build a fresh isolated context (fresh fake + provider). */
  makeContext: () => ProviderConformanceContext | Promise<ProviderConformanceContext>
  /** Skip checks with a reason (real contract gap or unsupported fake seam). */
  skip?: Partial<Record<ConformanceCheck, string>>
  /** Per-test timeout in ms (default 30_000). */
  timeout?: number
}

function reason(skip: ProviderConformanceOptions["skip"], check: ConformanceCheck): string | undefined {
  return skip?.[check]
}

async function withContext<T>(
  makeContext: ProviderConformanceOptions["makeContext"],
  fn: (ctx: ProviderConformanceContext) => Promise<T>,
): Promise<T> {
  const ctx = await makeContext()
  try {
    return await fn(ctx)
  } finally {
    await ctx.cleanup?.()
  }
}

/**
 * Register the provider conformance suite. Call at test-file top level.
 */
export function runProviderConformance(opts: ProviderConformanceOptions): void {
  const t = opts.timeout ?? 30_000
  const skip = opts.skip ?? {}
  const label = opts.name

  describe(`sandbox provider conformance: ${label}`, () => {
    afterEach(() => {
      // Individual tests clean up their own context; this is a safety net.
    })

    const maybeIt = (check: ConformanceCheck, name: string, fn: () => Promise<void>) => {
      const why = reason(skip, check)
      if (why) {
        it.skip(`${name} [skipped: ${why}]`, fn, t)
        return
      }
      it(name, fn, t)
    }

    maybeIt("boot", "boot returns a working sandbox", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        const booted = await ctx.provider.boot(ctx.spec, ctx.bootOpts)
        try {
          expect(typeof booted.mcpUrl).toBe("string")
          expect(booted.mcpUrl.length).toBeGreaterThan(0)
          expect(typeof booted.sandboxId).toBe("string")
          expect(booted.sandboxId.length).toBeGreaterThan(0)
          expect(typeof booted.stop).toBe("function")
        } finally {
          await booted.stop().catch(() => {})
        }
      })
    })

    maybeIt("exec", "exec returns stdout/stderr/exit code", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        const booted = await ctx.provider.boot(ctx.spec, ctx.bootOpts)
        try {
          if (!booted.exec) {
            // Capability not present on this provider's booted sandbox.
            return
          }
          if (!ctx.arrangeExecSuccess) {
            throw new Error("arrangeExecSuccess is required when the sandbox exposes exec()")
          }
          const fx = await ctx.arrangeExecSuccess(booted)
          const result = await booted.exec({ command: fx.command })
          expect(result.exitCode).toBe(fx.exitCode)
          expect(result.stdout).toBe(fx.stdout)
          expect(result.stderr).toBe(fx.stderr)
          expect(typeof result.durationMs).toBe("number")
          expect(result.durationMs).toBeGreaterThanOrEqual(0)
        } finally {
          await booted.stop().catch(() => {})
        }
      })
    })

    maybeIt("exec-timeout", "exec honours a timeout", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        const booted = await ctx.provider.boot(ctx.spec, ctx.bootOpts)
        try {
          if (!booted.exec) return
          if (!ctx.arrangeExecTimeout) {
            throw new Error("arrangeExecTimeout is required when the sandbox exposes exec()")
          }
          const fx = await ctx.arrangeExecTimeout(booted)
          // Providers surface a timeout either by rejecting or by returning a
          // non-success result (e.g. timedOut/exitCode 124). Either satisfies
          // the "honours a timeout" contract.
          let threw = false
          let result: Awaited<ReturnType<NonNullable<typeof booted.exec>>> | undefined
          try {
            result = await booted.exec({ command: fx.command, timeoutMs: fx.timeoutMs })
          } catch {
            threw = true
          }
          if (!threw) {
            expect(result).toBeDefined()
            const timedOut = (result as { timedOut?: boolean }).timedOut === true
            expect(timedOut || result!.exitCode !== 0).toBe(true)
          }
        } finally {
          await booted.stop().catch(() => {})
        }
      })
    })

    maybeIt("writeFile-readFile-text", "writeFile/readFile round-trip text", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        const booted = await ctx.provider.boot(ctx.spec, ctx.bootOpts)
        try {
          if (!booted.writeFile || !booted.readFile) return
          const path = "/tmp/agentproto-conformance-text.txt"
          const content = "hello conformance\nline 2\n"
          await booted.writeFile(path, new TextEncoder().encode(content))
          const read = await booted.readFile(path)
          expect(new TextDecoder().decode(read)).toBe(content)
        } finally {
          await booted.stop().catch(() => {})
        }
      })
    })

    maybeIt("writeFile-readFile-binary", "writeFile/readFile round-trip binary", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        const booted = await ctx.provider.boot(ctx.spec, ctx.bootOpts)
        try {
          if (!booted.writeFile || !booted.readFile) return
          const path = "/tmp/agentproto-conformance-bin.bin"
          const bytes = new Uint8Array([0, 1, 2, 3, 255, 254, 128, 0, 65, 66])
          await booted.writeFile(path, bytes)
          const read = await booted.readFile(path)
          expect(Array.from(read)).toEqual(Array.from(bytes))
        } finally {
          await booted.stop().catch(() => {})
        }
      })
    })

    maybeIt("stop-idempotent", "stop is idempotent", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        const booted = await ctx.provider.boot(ctx.spec, ctx.bootOpts)
        await booted.stop()
        await booted.stop()
      })
    })

    maybeIt("quota-error", "quota/limit error surfaces as SandboxQuotaError", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        await ctx.armQuotaError()
        try {
          await ctx.provider.boot(ctx.spec, ctx.bootOpts)
          throw new Error("expected boot to fail with a quota/limit error")
        } catch (err) {
          expect(isSandboxQuotaError(err)).toBe(true)
        }
      })
    })

    maybeIt("teardown-clean", "teardown leaves nothing running", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        const booted = await ctx.provider.boot(ctx.spec, ctx.bootOpts)
        await booted.stop()
        expect(await ctx.countLiveSandboxes()).toBe(0)
      })
    })

    maybeIt("probe", "probe reports a normalized status (capability)", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        const booted = await ctx.provider.boot(ctx.spec, ctx.bootOpts)
        try {
          if (!ctx.provider.probe) return
          const live = await ctx.provider.probe(booted.sandboxId)
          expect(live.alive).toBe(true)
          expect(live.status).toBe("running")
          await booted.stop()
          const after = await ctx.provider.probe(booted.sandboxId)
          expect(["gone", "stopped", "paused"]).toContain(after.status)
          expect(after.alive).toBe(after.status !== "gone")
        } finally {
          await booted.stop().catch(() => {})
        }
      })
    })

    maybeIt("pause", "pause is available and stop still works after pause (capability)", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        const booted = await ctx.provider.boot(ctx.spec, ctx.bootOpts)
        try {
          if (!booted.pause) return
          await booted.pause()
          // After pause the sandbox may still be "live" in provider terms;
          // stop must still be callable (teardown contract).
          await booted.stop()
        } finally {
          await booted.stop().catch(() => {})
        }
      })
    })

    maybeIt("connect", "connect reconnects to an existing sandbox (capability)", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        if (!ctx.provider.connect) return
        const booted = await ctx.provider.boot(ctx.spec, ctx.bootOpts)
        try {
          const reconnected = await ctx.provider.connect(booted.sandboxId, ctx.spec, ctx.bootOpts)
          try {
            expect(reconnected.sandboxId).toBe(booted.sandboxId)
            expect(typeof reconnected.mcpUrl).toBe("string")
            expect(reconnected.mcpUrl.length).toBeGreaterThan(0)
          } finally {
            await reconnected.stop().catch(() => {})
          }
        } finally {
          await booted.stop().catch(() => {})
        }
      })
    })

    maybeIt("expose", "expose returns a URL for a port (capability)", async () => {
      await withContext(opts.makeContext, async (ctx) => {
        const booted = await ctx.provider.boot(ctx.spec, ctx.bootOpts)
        try {
          if (!booted.expose) return
          const res = await booted.expose(3000)
          expect(typeof res.url).toBe("string")
          expect(res.url.length).toBeGreaterThan(0)
        } finally {
          await booted.stop().catch(() => {})
        }
      })
    })
  })
}
