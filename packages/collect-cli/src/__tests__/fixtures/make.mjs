import { defineConnector } from "@agentproto/collect"

const decode = (bytes) => new TextDecoder().decode(bytes)

/** A connector over a local JSON endpoint. The subject of a query travels in the task, not in the URL. */
export function makeConnector({ id, transports = ["http"], access }) {
  return defineConnector({
    id,
    version: "1.0.0",
    transports,
    ...(access ? { access } : {}),
    capabilities: ["search"],
    counters: [{ name: "views", unit: "count", scope: "root", primary: true }],
    plan(_recipe, sources) {
      const tasks = []
      for (const s of sources) {
        const base = s.options?.base ?? process.env.FAKE_BASE
        for (const q of s.queries) {
          tasks.push({ id: `q-${q.text}`, params: { url: `${base}/q/${encodeURIComponent(q.text)}`, subject: q.subject } })
        }
      }
      return tasks
    },
    async fetch(task, transport) {
      const res = await transport.http.request({ url: task.params.url })
      return { raws: [{ url: res.url, ext: "json", bytes: res.body, httpStatus: res.status }] }
    },
    async parse({ task, raw }) {
      const delay = Number(process.env.FAKE_PARSE_DELAY_MS ?? 0)
      if (delay) await new Promise((r) => setTimeout(r, delay))
      const subject = task.params.subject
      const posts = JSON.parse(decode(raw.bytes)).posts ?? []
      return {
        items: posts.map((p) => ({
          id: `${id}:${p.id}`,
          source: id,
          kind: "post",
          url: `https://example.test/${id}/${p.id}`,
          text: p.text,
          subjects: subject ? [{ label: subject, provenance: "query" }] : [],
          authorRef: `${id}:@${p.author}`,
        })),
        observations: posts.map((p) => ({ itemId: `${id}:${p.id}`, metrics: { views: p.views } })),
        actors: posts.map((p) => ({ ref: `${id}:@${p.author}`, displayName: p.author })),
      }
    },
  })
}
