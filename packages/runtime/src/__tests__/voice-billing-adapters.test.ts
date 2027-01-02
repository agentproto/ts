import { describe, expect, it } from "vitest"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { makeBillingRegistry } from "@agentproto/billing"
import { FakeSettlementProvider } from "@agentproto/billing/testing"
import { defineVoiceProvider, makeVoiceRegistry, VOICE_CATALOG } from "@agentproto/voice"
import { makeFakeStt, makeFakeTts } from "@agentproto/voice/testing"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  MAX_TRANSCRIBE_FILE_BYTES,
  createVoiceTranscribeJobStore,
  loadVoiceTranscribeJobStore,
  registerVoiceBillingTools,
  TRANSCRIBE_PROVIDER_ORDER,
} from "../voice-billing-adapters.js"

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>

function fakeServer() {
  const tools = new Map<string, Handler>()
  const server = {
    tool: (name: string, _d: string, _s: unknown, handler: Handler) => {
      tools.set(name, handler)
    },
  } as unknown as McpServer
  return { server, tools }
}

const SECRET = "sk-test-secret-value"

describe("registerVoiceBillingTools", () => {
  it("registers the list/setup tools of both families", async () => {
    const { server, tools } = fakeServer()
    await registerVoiceBillingTools(server, {
      voiceRegistry: makeVoiceRegistry({ env: {}, importPackage: async () => ({}) }),
      billingRegistry: makeBillingRegistry({ env: {}, importPackage: async () => ({}) }),
    })
    expect([...tools.keys()].sort()).toEqual([
      "list_billing_providers",
      "list_voice_providers",
      "setup_billing_provider",
      "setup_voice_provider",
      "voice_speak",
      "voice_transcribe",
    ])
  })

  it("list_voice_providers reports the voice catalog and a configured in-process provider, without credentials", async () => {
    const { server, tools } = fakeServer()
    const acme = defineVoiceProvider({
      slug: "acme",
      name: "Acme",
      env: { apiKey: "ACME_API_KEY" },
      stt: makeFakeStt({ slug: "acme" }),
      tts: makeFakeTts({ slug: "acme" }),
    })
    await registerVoiceBillingTools(server, {
      voiceRegistry: makeVoiceRegistry({
        providers: [acme],
        env: { ACME_API_KEY: SECRET },
        importPackage: async () => ({}),
      }),
      billingRegistry: makeBillingRegistry({ env: {}, importPackage: async () => ({}) }),
    })
    const res = await tools.get("list_voice_providers")!({})
    expect(res.isError).toBeFalsy()
    const text = res.content[0]!.text
    expect(text).not.toContain(SECRET)
    const entries = JSON.parse(text) as Array<{ slug: string; status: string }>
    const slugs = entries.map(e => e.slug)
    for (const e of VOICE_CATALOG) expect(slugs).toContain(e.slug)
    expect(slugs).toContain("acme")
    expect(entries.find(e => e.slug === "acme")?.status).toBe("ready")
    // No billing slug leaks into the voice list.
    expect(slugs).not.toContain("stripe")
  })

  it("list_billing_providers reads the billing family, not the voice one", async () => {
    const { server, tools } = fakeServer()
    await registerVoiceBillingTools(server, {
      voiceRegistry: makeVoiceRegistry({ env: {}, importPackage: async () => ({}) }),
      billingRegistry: makeBillingRegistry({
        providers: [new FakeSettlementProvider("whsec", "fakerail")],
        env: { FAKERAIL_SECRET_KEY: SECRET, FAKERAIL_WEBHOOK_SECRET: SECRET },
        importPackage: async () => ({}),
      }),
    })
    const res = await tools.get("list_billing_providers")!({})
    const text = res.content[0]!.text
    expect(text).not.toContain(SECRET)
    const slugs = (JSON.parse(text) as Array<{ slug: string }>).map(e => e.slug)
    expect(slugs).toContain("fakerail")
    expect(slugs).not.toContain("elevenlabs")
  })

  it("setup_* never writes or echoes a secret (environment store is read-only)", async () => {
    const { server, tools } = fakeServer()
    await registerVoiceBillingTools(server, {
      voiceRegistry: makeVoiceRegistry({ env: {}, importPackage: async () => ({}) }),
      billingRegistry: makeBillingRegistry({
        providers: [new FakeSettlementProvider("whsec", "fakerail")],
        env: {},
        importPackage: async () => ({}),
      }),
    })
    const res = await tools.get("setup_billing_provider")!({
      slug: "fakerail",
      FAKERAIL_SECRET_KEY: SECRET,
      FAKERAIL_WEBHOOK_SECRET: SECRET,
    })
    expect(res.content[0]!.text).not.toContain(SECRET)
    expect(res.content[0]!.text).toMatch(/read-only/)
  })
})

describe("voice_transcribe default provider order", () => {
  it("keeps the existing precedence when no provider is named and appends Mistral last", () => {
    expect([...TRANSCRIBE_PROVIDER_ORDER]).toEqual(["groq", "openai", "elevenlabs", "assemblyai", "mistral"])
  })
})

describe("voice_transcribe", () => {
  const audio = Buffer.from("fake-audio").toString("base64")
  const setup = async (env: Record<string, string>, stt = makeFakeStt({ slug: "groq" })) => {
    const { server, tools } = fakeServer()
    const groq = defineVoiceProvider({ slug: "groq", name: "Groq", env: { apiKey: "GROQ_API_KEY" }, stt })
    await registerVoiceBillingTools(server, {
      voiceRegistry: makeVoiceRegistry({ providers: [groq], env, importPackage: async () => ({}) }),
      billingRegistry: makeBillingRegistry({ env: {}, importPackage: async () => ({}) }),
    })
    return tools.get("voice_transcribe")!
  }

  it("answers a clear error, not a crash, when no provider has a key", async () => {
    const call = await setup({})
    const res = await call({ audioBase64: audio, mimeType: "audio/webm" })
    expect(res.isError).toBe(true)
    expect(JSON.parse(res.content[0]!.text).error).toMatch(/GROQ_API_KEY/)
  })

  it("transcribes through the first ready file-STT provider", async () => {
    const stt = makeFakeStt({ slug: "groq" })
    const call = await setup({ GROQ_API_KEY: "k" }, stt)
    const res = await call({ audioBase64: audio, mimeType: "audio/webm", language: "fr-FR" })
    expect(res.isError).toBeFalsy()
    const body = JSON.parse(res.content[0]!.text) as { ok: boolean; provider: string; text: string }
    expect(body.ok).toBe(true)
    expect(body.provider).toBe("groq")
    expect(stt.transcribed).toHaveLength(1)
  })

  it("refuses raw PCM, which would need a sample rate the tool does not take", async () => {
    const call = await setup({ GROQ_API_KEY: "k" })
    const res = await call({ audioBase64: audio, mimeType: "audio/pcm" })
    expect(res.isError).toBe(true)
    expect(JSON.parse(res.content[0]!.text).error).toMatch(/pcm/)
  })
})

describe("voice_transcribe file jobs", () => {
  const make = async (opts: {
    callerSessionId?: string
    getAllowedRoots?: () => readonly string[]
    store?: ReturnType<typeof createVoiceTranscribeJobStore>
    stt?: ReturnType<typeof makeFakeStt>
    env?: Record<string, string>
  } = {}) => {
    const { server, tools } = fakeServer()
    const stt = opts.stt ?? makeFakeStt({ slug: "groq" })
    const groq = defineVoiceProvider({ slug: "groq", name: "Groq", env: { apiKey: "GROQ_API_KEY" }, stt })
    await registerVoiceBillingTools(server, {
      voiceRegistry: makeVoiceRegistry({ providers: [groq], env: opts.env ?? { GROQ_API_KEY: "k" }, importPackage: async () => ({}) }),
      billingRegistry: makeBillingRegistry({ env: {}, importPackage: async () => ({}) }),
      ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
      ...(opts.getAllowedRoots ? { getAllowedRoots: opts.getAllowedRoots } : {}),
      ...(opts.store ? { transcribeJobs: opts.store } : {}),
    })
    return { call: tools.get("voice_transcribe")!, stt }
  }

  it("transcribes a file larger than 25 MB without base64 and streams to provider", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-"))
    try {
      const big = join(dir, "big.webm")
      const payload = Buffer.alloc(26 * 1024 * 1024, 7)
      await writeFile(big, payload)
      const { createHash } = await import("node:crypto")
      const expectedSha = createHash("sha256").update(payload).digest("hex")

      const { server, tools } = fakeServer()
      const transcribed: Array<{ filePath?: string; bytes?: number; sha256?: string }> = []
      const stt = {
        slug: "groq",
        models: { file: "whisper-large-v3-turbo" },
        capabilities: { streaming: false, file: true, partials: false, serverEndpointing: false, manualCommit: false, languages: [], sampleRates: [] },
        async openStream() { throw new Error("no") },
        async transcribe(input: any) {
          // Must receive filePath (streaming path), not in-memory bytes.
          const { readFileSync } = await import("node:fs")
          const bytes = input.filePath ? readFileSync(input.filePath) : input.bytes
          const sha256 = createHash("sha256").update(bytes).digest("hex")
          transcribed.push({ filePath: input.filePath, bytes: bytes.byteLength, sha256 })
          return { text: "big-ok", durationSeconds: 3600, model: "whisper-large-v3-turbo", costUsd: 0.12 }
        },
      }
      const groq = defineVoiceProvider({ slug: "groq", name: "Groq", env: { apiKey: "GROQ_API_KEY" }, stt: stt as any })
      await registerVoiceBillingTools(server, {
        voiceRegistry: makeVoiceRegistry({ providers: [groq], env: { GROQ_API_KEY: "k" }, importPackage: async () => ({}) }),
        billingRegistry: makeBillingRegistry({ env: {}, importPackage: async () => ({}) }),
        getAllowedRoots: () => [dir],
      })
      const call = tools.get("voice_transcribe")!
      const started = await call({ filePath: big, mimeType: "audio/webm" })
      expect(started.isError).toBeFalsy()
      let job = JSON.parse(started.content[0]!.text)
      for (let i = 0; i < 40 && job.state !== "done" && job.state !== "failed"; i++) {
        job = JSON.parse((await call({ jobId: job.jobId })).content[0]!.text)
      }
      expect(job.state).toBe("done")
      expect(job.text).toBe("big-ok")
      expect(transcribed).toHaveLength(1)
      expect(transcribed[0]!.bytes).toBe(payload.length)
      expect(transcribed[0]!.sha256).toBe(expectedSha)
      expect(transcribed[0]!.filePath).toBeTruthy() // streamed by path, not buffered
      expect(job.cost.status).toBe("measured")
      expect(job.cost.amount).toBe(0.12)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("refuses a path outside the allowed perimeter and a symlink that escapes", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-root-"))
    const outside = await mkdtemp(join(tmpdir(), "vt-out-"))
    try {
      const secret = join(outside, "secret.wav")
      await writeFile(secret, "audio")
      const { call } = await make({ getAllowedRoots: () => [root] })

      const outsideRes = await call({ filePath: secret })
      expect(outsideRes.isError).toBe(true)
      expect(JSON.parse(outsideRes.content[0]!.text).error).toMatch(/outside the allowed directories/)

      const link = join(root, "link.wav")
      await symlink(secret, link)
      const linkRes = await call({ filePath: link })
      expect(linkRes.isError).toBe(true)
      expect(JSON.parse(linkRes.content[0]!.text).error).toMatch(/outside the allowed directories/)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  it("resumes by job id without a second paid send", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-"))
    try {
      const file = join(dir, "clip.webm")
      await writeFile(file, "fake-audio")
      const stt = makeFakeStt({ slug: "groq", finals: ["hello world"] })
      const store = createVoiceTranscribeJobStore()
      const { call } = await make({ getAllowedRoots: () => [dir], stt, store })

      const started = await call({ filePath: file, mimeType: "audio/webm", language: "en" })
      expect(started.isError).toBeFalsy()
      const first = JSON.parse(started.content[0]!.text)
      expect(first.ok).toBe(true)
      expect(first.jobId).toBeTruthy()
      expect(["queued", "running", "done"]).toContain(first.state)

      // Poll until done (the fake resolves immediately).
      let job = first
      for (let i = 0; i < 20 && job.state !== "done"; i++) {
        const r = await call({ jobId: first.jobId, action: "status" })
        job = JSON.parse(r.content[0]!.text)
      }
      expect(job.state).toBe("done")
      expect(job.text).toBe("hello world")
      expect(job.provider).toBe("groq")

      // Resume by jobId: same result, no second provider send.
      const resumed = await call({ jobId: first.jobId })
      const resumedBody = JSON.parse(resumed.content[0]!.text)
      expect(resumedBody.jobId).toBe(first.jobId)
      expect(resumedBody.state).toBe("done")
      expect(stt.transcribed).toHaveLength(1)

      // Starting the same file again returns the same job (idempotent, no second send).
      const again = await call({ filePath: file, mimeType: "audio/webm", language: "en" })
      const againBody = JSON.parse(again.content[0]!.text)
      expect(againBody.jobId).toBe(first.jobId)
      expect(stt.transcribed).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("cancels a tracked job", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-"))
    try {
      const file = join(dir, "clip.webm")
      await writeFile(file, "fake-audio")
      // Slow STT so we can cancel while running.
      const stt = {
        ...makeFakeStt({ slug: "groq", finals: ["late"] }),
      } as ReturnType<typeof makeFakeStt>
      stt.transcribe = async (input: any) => {
        stt.transcribed.push({ bytes: input.bytes?.byteLength ?? 0, sampleRate: input.sampleRate })
        await new Promise((_, reject) => setTimeout(() => reject(new Error("aborted")), 50))
        return { text: "late" }
      }
      const store = createVoiceTranscribeJobStore()
      const { call } = await make({ getAllowedRoots: () => [dir], stt, store })
      const started = await call({ filePath: file, mimeType: "audio/webm" })
      const first = JSON.parse(started.content[0]!.text)
      const cancelled = await call({ jobId: first.jobId, action: "cancel" })
      const body = JSON.parse(cancelled.content[0]!.text)
      expect(body.state).toBe("cancelled")
      expect(body.jobId).toBe(first.jobId)

      // Status stays cancelled.
      const status = await call({ jobId: first.jobId, action: "status" })
      expect(JSON.parse(status.content[0]!.text).state).toBe("cancelled")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("retries a failed job instead of returning it forever", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-"))
    try {
      const file = join(dir, "clip.webm")
      await writeFile(file, "fake-audio")
      const stt = makeFakeStt({ slug: "groq", finals: ["second try"] })
      let sends = 0
      stt.transcribe = async () => {
        sends += 1
        if (sends === 1) throw new Error("provider hiccup")
        return { text: "second try" }
      }
      const store = createVoiceTranscribeJobStore()
      const { call } = await make({ getAllowedRoots: () => [dir], stt, store })

      const started = await call({ filePath: file, mimeType: "audio/webm" })
      const first = JSON.parse(started.content[0]!.text)
      let job = first
      for (let i = 0; i < 20 && job.state !== "failed"; i++) {
        job = JSON.parse((await call({ jobId: first.jobId })).content[0]!.text)
      }
      expect(job.state).toBe("failed")
      expect(job.error).toMatch(/hiccup/)

      // Same file, same provider: a failed job is history, so this is a retry.
      const retried = JSON.parse((await call({ filePath: file, mimeType: "audio/webm" })).content[0]!.text)
      expect(retried.jobId).not.toBe(first.jobId)
      let after = retried
      for (let i = 0; i < 20 && after.state !== "done"; i++) {
        after = JSON.parse((await call({ jobId: retried.jobId })).content[0]!.text)
      }
      expect(after.state).toBe("done")
      expect(after.text).toBe("second try")
      expect(sends).toBe(2)

      // The failed attempt stays readable as history.
      const history = JSON.parse((await call({ jobId: first.jobId })).content[0]!.text)
      expect(history.state).toBe("failed")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("retries a cancelled job instead of returning it forever", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-"))
    try {
      const file = join(dir, "clip.webm")
      await writeFile(file, "fake-audio")
      const stt = makeFakeStt({ slug: "groq", finals: ["after cancel"] })
      const pending: Array<() => void> = []
      stt.transcribe = async () => await new Promise<{ text: string }>(resolve => {
        pending.push(() => resolve({ text: "never lands" }))
      })
      const store = createVoiceTranscribeJobStore()
      const { call } = await make({ getAllowedRoots: () => [dir], stt, store })

      const started = await call({ filePath: file, mimeType: "audio/webm" })
      const first = JSON.parse(started.content[0]!.text)
      const cancelled = JSON.parse((await call({ jobId: first.jobId, action: "cancel" })).content[0]!.text)
      expect(cancelled.state).toBe("cancelled")

      stt.transcribe = async () => ({ text: "after cancel" })
      const retried = JSON.parse((await call({ filePath: file, mimeType: "audio/webm" })).content[0]!.text)
      expect(retried.jobId).not.toBe(first.jobId)
      let after = retried
      for (let i = 0; i < 20 && after.state !== "done"; i++) {
        after = JSON.parse((await call({ jobId: retried.jobId })).content[0]!.text)
      }
      expect(after.state).toBe("done")
      expect(after.text).toBe("after cancel")
      // Let the abandoned first send settle so the test leaves nothing pending.
      pending.forEach(fn => fn())
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("returns one job when the same file starts twice concurrently", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-"))
    try {
      const file = join(dir, "clip.webm")
      await writeFile(file, "fake-audio")
      const stt = makeFakeStt({ slug: "groq", finals: ["once"] })
      const store = createVoiceTranscribeJobStore()
      const { call } = await make({ getAllowedRoots: () => [dir], stt, store })

      // The content key is settled by the fingerprint await, and the
      // check-then-create section after it holds no await, so the second start
      // observes the key the first one stored.
      const [a, b] = await Promise.all([
        call({ filePath: file, mimeType: "audio/webm" }),
        call({ filePath: file, mimeType: "audio/webm" }),
      ])
      expect(JSON.parse(a.content[0]!.text).jobId).toBe(JSON.parse(b.content[0]!.text).jobId)
      expect(stt.transcribed).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("persists through ESM imports, not a CommonJS require (this package is ESM)", async () => {
    const { readFile } = await import("node:fs/promises")
    const source = await readFile(new URL("../voice-billing-adapters.ts", import.meta.url), "utf8")
    // The published bundle is ESM: esbuild rewrites a bare require() to __require,
    // which throws there, and the persistence catch would swallow it silently.
    expect(source).not.toMatch(/(^|[^.\w$])require\s*\(/m)
  })

  it("isolates jobs between two callers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-"))
    try {
      const file = join(dir, "clip.webm")
      await writeFile(file, "fake-audio")
      const store = createVoiceTranscribeJobStore()
      const a = await make({ callerSessionId: "sess_a", getAllowedRoots: () => [dir], store })
      const b = await make({ callerSessionId: "sess_b", getAllowedRoots: () => [dir], store })

      const started = await a.call({ filePath: file, mimeType: "audio/webm" })
      const job = JSON.parse(started.content[0]!.text)
      expect(job.jobId).toBeTruthy()

      const other = await b.call({ jobId: job.jobId, action: "status" })
      expect(other.isError).toBe(true)
      expect(JSON.parse(other.content[0]!.text).error).toMatch(/not found/)

      const cancelByOther = await b.call({ jobId: job.jobId, action: "cancel" })
      expect(cancelByOther.isError).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("reports unknown cost as not zero when the provider does not report cost", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-"))
    try {
      const file = join(dir, "clip.webm")
      await writeFile(file, "fake-audio")
      const stt = makeFakeStt({ slug: "groq", finals: ["ok"] }) // no costUsd in fake result
      const store = createVoiceTranscribeJobStore()
      const { call } = await make({ getAllowedRoots: () => [dir], stt, store })
      const started = await call({ filePath: file, mimeType: "audio/webm" })
      let job = JSON.parse(started.content[0]!.text)
      for (let i = 0; i < 20 && job.state !== "done"; i++) {
        job = JSON.parse((await call({ jobId: job.jobId })).content[0]!.text)
      }
      expect(job.state).toBe("done")
      expect(job.cost.status).toBe("unknown")
      expect(job.cost.amount).toBeNull()
      expect(job.cost.currency).toBe("USD")
      expect(job.cost.amount).not.toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("persists completed jobs across restart and marks interrupted jobs as unknown without resending", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-"))
    try {
      const file = join(dir, "clip.webm")
      await writeFile(file, "fake-audio")
      const persistPath = join(dir, "jobs.json")

      // First "daemon": complete a job.
      const store1 = (await import("../voice-billing-adapters.js")).loadVoiceTranscribeJobStore(persistPath)
      const { call: call1, stt } = await make({ getAllowedRoots: () => [dir], store: store1, stt: makeFakeStt({ slug: "groq", finals: ["persisted"] }) })
      // re-register with persistPath by calling through a fresh server
      const { server: s1, tools: t1 } = fakeServer()
      const groq1 = defineVoiceProvider({ slug: "groq", name: "Groq", env: { apiKey: "GROQ_API_KEY" }, stt: stt as any })
      await registerVoiceBillingTools(s1, {
        voiceRegistry: makeVoiceRegistry({ providers: [groq1], env: { GROQ_API_KEY: "k" }, importPackage: async () => ({}) }),
        billingRegistry: makeBillingRegistry({ env: {}, importPackage: async () => ({}) }),
        getAllowedRoots: () => [dir],
        transcribeJobs: store1,
        persistPath,
      })
      const c1 = t1.get("voice_transcribe")!
      const started = await c1({ filePath: file, mimeType: "audio/webm" })
      let job = JSON.parse(started.content[0]!.text)
      for (let i = 0; i < 20 && job.state !== "done"; i++) job = JSON.parse((await c1({ jobId: job.jobId })).content[0]!.text)
      expect(job.state).toBe("done")

      // Simulate crash during a running job by writing a running record.
      const fs = await import("node:fs/promises")
      const raw = JSON.parse(await fs.readFile(persistPath, "utf8"))
      raw.jobs.push({ id: "job_interrupted", owner: "root", state: "running", progress: { phase: "transcribing", bytesRead: 10, totalBytes: 10 }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), provider: "groq" })
      raw.byKey.push(["interrupted-key", "job_interrupted"])
      await fs.writeFile(persistPath, JSON.stringify(raw))

      // Second "daemon": reload store.
      const store2 = (await import("../voice-billing-adapters.js")).loadVoiceTranscribeJobStore(persistPath)
      const { server: s2, tools: t2 } = fakeServer()
      const stt2 = makeFakeStt({ slug: "groq", finals: ["should-not-send"] })
      const groq2 = defineVoiceProvider({ slug: "groq", name: "Groq", env: { apiKey: "GROQ_API_KEY" }, stt: stt2 })
      await registerVoiceBillingTools(s2, {
        voiceRegistry: makeVoiceRegistry({ providers: [groq2], env: { GROQ_API_KEY: "k" }, importPackage: async () => ({}) }),
        billingRegistry: makeBillingRegistry({ env: {}, importPackage: async () => ({}) }),
        getAllowedRoots: () => [dir],
        transcribeJobs: store2,
        persistPath,
      })
      const c2 = t2.get("voice_transcribe")!

      // Completed job is still there (no resend needed).
      const resumed = JSON.parse((await c2({ jobId: job.jobId })).content[0]!.text)
      expect(resumed.state).toBe("done")
      expect(resumed.text).toBe("persisted")

      // Interrupted job is explicit unknown/failed, not resent.
      const interrupted = JSON.parse((await c2({ jobId: "job_interrupted" })).content[0]!.text)
      expect(interrupted.state).toBe("failed")
      expect(interrupted.error).toMatch(/interrupted|unknown/i)
      expect(stt2.transcribed).toHaveLength(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
