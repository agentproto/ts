import { TransportError } from "@agentproto/collect"
import { requiredTools } from "@agentproto/collect/node"
import { type ExitCode, type Io, out, outJson, table } from "../io"
import { parse, positional } from "../args"
import { BROWSER_OPTIONS, type BrowserConfig, browserConfig, createBrowser, displayEndpoint, redactBrowser } from "../browser"
import { loadConnectors, loadRecipe, secretNameOf } from "../load"
import { CONNECTOR_OPTION } from "./connectors"

type Availability = { available: boolean; note?: string }

interface BrowserReport {
  configured: boolean
  endpoint?: string
  profile?: string
  proxy?: boolean
  ok: boolean
  /** Tools the profile needs that the server does not list (empty when they sit behind a proxy). */
  missingTools: string[]
  blankTab?: boolean
  /** The read-only evaluation (`1+1`) on the probe tab gave 2. */
  evaluate?: boolean
  error?: string
}

/** Fixed vocabulary: a check never reports free text from the page. */
type SessionState = "open" | "none" | "unknown" | "error"

interface ConnectorReport {
  id: string
  registered: boolean
  version?: string
  access?: { level: string }
  secret?: string
  secretPresent?: boolean
  transports?: Record<string, Availability>
  session?: { site: string; state: SessionState; note?: string }
  usable: boolean
  problems: string[]
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

async function checkBrowser(config: BrowserConfig | undefined, io: Io, browser: ReturnType<typeof createBrowser> | undefined): Promise<BrowserReport> {
  if (!config || !browser) return { configured: false, ok: false, missingTools: [] }
  const report: BrowserReport = {
    configured: true,
    endpoint: displayEndpoint(config.endpoint),
    profile: config.profile.name,
    proxy: Boolean(config.proxy),
    ok: false,
    missingTools: [],
  }
  try {
    const tools = new Set((await browser.client.listTools({ signal: io.signal })).map((t) => t.name))
    if (config.proxy) {
      // The browser tools sit behind the proxy tool: only the proxy tool is listed, the rest is proven by opening a tab.
      if (!tools.has(config.proxy.tool)) report.missingTools = [config.proxy.tool]
    } else {
      report.missingTools = requiredTools(config.profile).filter((t) => !tools.has(t))
    }
    if (report.missingTools.length) {
      report.error = `missing tools: ${report.missingTools.join(", ")}`
      return report
    }
    const page = await browser.transport.open("about:blank")
    report.blankTab = true
    try {
      // One read-only evaluation on the probe tab, through the same path (direct or proxy) the run uses.
      const sum = await browser.transport.evaluate<number>(page, "return 1+1")
      report.evaluate = sum === 2
      if (!report.evaluate) report.error = "the probe evaluation did not return 2"
    } finally {
      await browser.transport.close(page)
    }
    report.ok = report.evaluate === true
  } catch (e) {
    report.error = message(e)
    if (report.blankTab === undefined && report.missingTools.length === 0 && report.error) report.blankTab = false
  }
  return report
}

/**
 * Open the connector's check page, run its check in the page, close the tab.
 * The check runs page-side and only a boolean crosses back (`!!` inside the
 * wrapper), so a check can say "logged in" or not and nothing else. The state
 * is one of four fixed words; page text and error messages are never reported.
 */
async function checkSession(check: { url: string; evaluate: string }, browser: ReturnType<typeof createBrowser>): Promise<{ state: SessionState; note?: string }> {
  let page
  try {
    page = await browser.transport.open(check.url)
    const answer = await browser.transport.evaluate<unknown>(page, `const __answer = await (async () => {\n${check.evaluate}\n})();\nreturn !!__answer;`)
    if (answer === true) return { state: "open" }
    if (answer === false) return { state: "none" }
    return { state: "unknown", note: "the check gave no answer" }
  } catch (e) {
    if (e instanceof TransportError && e.cause === "challenge") return { state: "unknown", note: "the site showed a verification page; nothing was bypassed" }
    return { state: "error", note: "the check could not run" }
  } finally {
    if (page) await browser.transport.close(page).catch(() => undefined)
  }
}

export async function runDoctor(argv: string[], io: Io): Promise<ExitCode> {
  const { values, positionals } = parse(argv, { ...CONNECTOR_OPTION, ...BROWSER_OPTIONS, source: { type: "string", multiple: true } })
  if (positionals.length > 1) positional(positionals, "recipe", 1)
  const config = browserConfig(values, io.env)
  if (config) redactBrowser(io, config)
  const modules = [...(values.connector ?? [])]
  let wanted = values.source ?? []
  if (positionals[0]) {
    const loaded = await loadRecipe(positionals[0], io.cwd)
    modules.push(...loaded.connectors)
    if (wanted.length === 0) wanted = [...new Set(loaded.recipe.sources.map((s) => s.connector))]
  }
  const { registry } = await loadConnectors(modules, io.cwd)
  const ids = wanted.length > 0 ? wanted : registry.list().map((c) => c.id)

  const browser = config ? createBrowser(config, io, { minMs: 500, maxMs: 1500 }) : undefined
  try {
    const browserReport = await checkBrowser(config, io, browser)

    let unusable = 0
    const reports: ConnectorReport[] = []
    for (const id of ids) {
      const c = registry.get(id)
      if (!c) {
        unusable++
        reports.push({ id, registered: false, usable: false, problems: [`connector "${id}" is not registered`] })
        continue
      }
      const secret = secretNameOf(c)
      const secretPresent = secret ? Boolean(io.env[secret]) : undefined
      const transports: Record<string, Availability> = {}
      for (const t of c.transports) {
        if (t === "http") transports[t] = { available: true }
        else if (t === "api") transports[t] = secret ? { available: Boolean(secretPresent), note: secretPresent ? undefined : `${secret} is not set` } : { available: false, note: "the connector declares no secret" }
        else if (!browserReport.configured) transports[t] = { available: false, note: "no browser: use --browser-mcp <url>" }
        else transports[t] = browserReport.ok ? { available: true } : { available: false, note: browserReport.error ?? "the browser is not usable" }
      }
      const problems: string[] = []
      if (secret && !secretPresent) problems.push(`secret ${secret} is not set`)
      let session: { site: string; state: SessionState; note?: string } | undefined
      if (c.access.level === "session") {
        const site = c.access.site
        if (!browserReport.ok || !browser) {
          session = { site, state: "unknown", note: "no usable browser" }
          problems.push(`needs a logged-in session on ${site}, and no usable browser is configured`)
        } else if (!c.sessionCheck) {
          session = { site, state: "unknown", note: "the connector declares no session check" }
        } else {
          session = { site, ...(await checkSession(c.sessionCheck, browser)) }
          if (session.state === "none") problems.push(`no open session on ${site}: log in with the browser first`)
        }
      }
      const usable = problems.length === 0 && Object.values(transports).some((t) => t.available)
      if (!usable && problems.length === 0) problems.push("no usable transport")
      if (!usable) unusable++
      reports.push({ id, registered: true, version: c.version, access: c.access, secret, secretPresent, transports, ...(session ? { session } : {}), usable, problems })
    }

    if (values.json) outJson(io, { browser: browserReport, connectors: reports, ok: unusable === 0 })
    else {
      if (browserReport.configured) {
        const detail = browserReport.ok ? "ok" : `FAILED (${browserReport.error})`
        out(io, `browser: ${browserReport.endpoint} profile ${browserReport.profile}${browserReport.proxy ? " (through a proxy tool)" : ""}: ${detail}`)
        if (browserReport.ok) out(io, "browser: listed the tools, opened a blank tab, evaluated 1+1 in it and closed it")
      }
      if (reports.length === 0) out(io, "no connectors to check")
      else {
        const rows = [["connector", "access", "secret", "transports", "session", "usable"]]
        for (const r of reports) {
          if (!r.registered) {
            rows.push([r.id, "-", "-", "-", "-", "no (not registered)"])
            continue
          }
          const t = Object.entries(r.transports!).map(([n, a]) => `${n}:${a.available ? "yes" : `no${a.note ? ` (${a.note})` : ""}`}`).join(" ")
          const secret = r.secret ? `${r.secret}: ${r.secretPresent ? "set" : "missing"}` : "-"
          const session = r.session ? `${r.session.state} (${r.session.site})` : "-"
          rows.push([r.id, r.access!.level, secret, t, session, r.usable ? "yes" : "no"])
        }
        out(io, table(rows))
        for (const r of reports) {
          for (const p of r.problems) out(io, `${r.id}: ${p}`)
          if ((r.session?.state === "unknown" || r.session?.state === "error") && r.session.note) out(io, `${r.id}: session ${r.session.state}: ${r.session.note}`)
        }
      }
    }
    // A browser that was asked for and does not work is a failure even when no connector needs it.
    return unusable > 0 || (browserReport.configured && !browserReport.ok) ? 1 : 0
  } finally {
    await browser?.dispose()
  }
}
