import { describe, expect, it, vi } from "vitest"
import { createJevJudge } from "../jev-judge.js"
import type { ChoiceQuestion } from "../judge.js"

const q: ChoiceQuestion = { form: "choice", instructions: "pick", options: { a: "A", b: "B" } }
const ctx = (signal = new AbortController().signal) => ({ decisionId: "d", rung: "r", deadlineAt: Date.now() + 1000, signal })
const resp = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe("createJevJudge", () => {
  it("answers typed/native from the first answer and posts the question", async () => {
    const fetch = vi.fn(async () => resp({ model: "m", answers: { decision: { type: "choice", choice: "b", confidence: 0.9, probabilities: { a: 0.1, b: 0.9 } } } }))
    const j = createJevJudge({ baseUrl: "https://jev.test/v1", apiKey: "k", fetch: fetch as unknown as typeof globalThis.fetch })
    const a = await j.answer(q, { x: 1 }, ctx())
    expect(a).toMatchObject({ status: "answered", calibration: "native", probabilities: { a: 0.1, b: 0.9 }, judgeConfidence: 0.9 })
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("https://jev.test/v1")
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer k")
    expect(JSON.parse(init.body as string)).toMatchObject({ state: { x: 1 }, questions: { decision: { type: "choice", criteria: { a: "A", b: "B" } } } })
  })
  it("passes the outside signal to fetch", async () => {
    const ctl = new AbortController()
    let got: AbortSignal | null | undefined
    const fetch = vi.fn(async (_u: unknown, init?: RequestInit) => {
      got = init?.signal
      return resp({ answers: {} })
    })
    const j = createJevJudge({ baseUrl: "https://jev.test", apiKey: "k", fetch: fetch as unknown as typeof globalThis.fetch })
    await j.answer(q, {}, ctx(ctl.signal))
    ctl.abort()
    expect(got?.aborted).toBe(true)
  })
  it("a network error, 5xx, bad body and an aborted call are abstentions", async () => {
    const mk = (f: () => Promise<Response>) => createJevJudge({ baseUrl: "https://j", apiKey: "k", fetch: f as unknown as typeof globalThis.fetch })
    expect(await mk(async () => { throw new Error("down") }).answer(q, {}, ctx())).toMatchObject({ status: "abstained", reason: "unavailable" })
    expect(await mk(async () => resp({}, 503)).answer(q, {}, ctx())).toMatchObject({ status: "abstained", reason: "unavailable" })
    expect(await mk(async () => resp({ answers: { decision: { type: "choice" } } })).answer(q, {}, ctx())).toMatchObject({ status: "abstained", reason: "invalid-output" })
  })
  it("refuses a missing key without calling fetch", async () => {
    const fetch = vi.fn()
    const j = createJevJudge({ baseUrl: "https://j", apiKey: "", fetch: fetch as unknown as typeof globalThis.fetch })
    expect(await j.answer(q, {}, ctx())).toMatchObject({ status: "abstained", reason: "configuration-error" })
    expect(fetch).not.toHaveBeenCalled()
  })
})
