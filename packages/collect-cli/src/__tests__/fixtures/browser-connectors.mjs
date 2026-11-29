import { defineConnector } from "@agentproto/collect"

const decode = (bytes) => new TextDecoder().decode(bytes)

const check = (site) => ({ url: `https://${site}/`, evaluate: "return document.body.innerText.includes('signed in')" })

function sessionConnector(id, site, withCheck) {
  return defineConnector({
    id,
    version: "1",
    transports: ["browser"],
    access: { level: "session", site },
    ...(withCheck ? { sessionCheck: check(site) } : {}),
    plan: () => [],
    fetch: async () => ({ raws: [] }),
    parse: () => ({}),
  })
}

function checked(id, site, evaluate) {
  return defineConnector({
    id,
    version: "1",
    transports: ["browser"],
    access: { level: "session", site },
    sessionCheck: { url: `https://${site}/`, evaluate },
    plan: () => [],
    fetch: async () => ({ raws: [] }),
    parse: () => ({}),
  })
}

/** A check that returns a string instead of a boolean: only a boolean may cross back. */
export const leaky = checked("site-leaky", "leaky.test", "return 'tok-LEAK-123'")
/** A check that throws with text from the page: the report must not repeat it. */
export const boom = checked("site-boom", "boom.test", "throw new Error('boom-secret-123')")

export const signedIn = sessionConnector("site-in", "in.test", true)
export const signedOut = sessionConnector("site-out", "out.test", true)
export const noCheck = sessionConnector("site-nocheck", "nocheck.test", false)

/** Tries http first, then the browser. Reads the page text as JSON `{ posts: [{ id, text }] }`. */
export const news = defineConnector({
  id: "news",
  version: "1",
  transports: ["http", "browser"],
  plan: () => [{ id: "front", params: { url: process.env.NEWS_URL } }],
  async fetch(task, transport) {
    const url = String(task.params.url)
    if (transport.name !== "browser") {
      const res = await transport.http.request({ url })
      return { raws: [{ url: res.url, ext: "json", bytes: res.body, httpStatus: res.status }] }
    }
    const page = await transport.browser.open(url)
    try {
      const text = await transport.browser.evaluate(page, "return document.body.innerText")
      return { raws: [{ url, ext: "json", bytes: new TextEncoder().encode(text), httpStatus: 200 }] }
    } finally {
      await transport.browser.close(page)
    }
  },
  parse({ raw }) {
    const posts = JSON.parse(decode(raw.bytes)).posts ?? []
    return {
      items: posts.map((p) => ({ id: `news:${p.id}`, source: "news", kind: "post", url: `https://news.test/${p.id}`, text: p.text, subjects: [] })),
    }
  },
})
