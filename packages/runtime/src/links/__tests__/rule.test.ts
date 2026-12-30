import { RENAMED_APPS } from "@agentproto/apps"
import { describe, expect, it } from "vitest"
import { binding, identity, person, raw } from "../../access/__tests__/fixtures.js"
import { decide, type AccessDecision } from "../../access/decide.js"
import type { ProvedIdentity } from "../../access/identity.js"
import { registryRead } from "../../access/read.js"
import { encodeResource } from "../../access/resource-path.js"
import { mintLocalOperatorProof } from "../../operator-proof/local-operator.js"
import {
  resolveLink,
  type LinkFacts,
  type LinkRequest,
  type LinkResult,
  type LinkTarget,
  type ShareFact,
} from "../rule.js"

const NOW = new Date("2026-06-15T12:00:00Z")
const FP = "0123456789abcdef0123456789abcdef"
const OTHER_FP = "fedcba9876543210fedcba9876543210"
const APP = "@scope/notes"
const PAIRED = `https://${FP}.agentproto.cloud/d/${FP}/apps/${APP}/ui`
const DOOR = `https://door.example.com/apps/${APP}/open/telegram`
const SHARE_URL = "https://share.example.com/s/abc"

const TELEGRAM: ProvedIdentity = { provider: "telegram", subject: "100" }
const BROWSER: ProvedIdentity = { provider: "paired-browser", subject: "key-1" }
const MACHINE: ProvedIdentity = { provider: "machine", subject: "local" }
const SIGNED: ProvedIdentity = { provider: "signed-link", subject: "guest-1" }
const STRANGER: ProvedIdentity = { provider: "telegram", subject: "999" }
const PHONE: ProvedIdentity = { provider: "device", subject: "phone" }
const OPERATOR = mintLocalOperatorProof(MACHINE)

const registry = registryRead(
  raw({
    persons: [
      person("ada", {
        identities: [TELEGRAM, BROWSER, MACHINE, SIGNED, PHONE].map(i => identity(i.subject, { provider: i.provider })),
      }),
    ],
    bindings: [binding("owner")],
  }),
)

const decision = (who: ProvedIdentity, app = APP): AccessDecision =>
  decide({
    registry,
    identity: who,
    permission: "app.screen.open",
    resource: encodeResource({ kind: "app", app }),
    context: { now: NOW },
    agent: null,
  })

const request: LinkRequest = { for: "ada", target: { kind: "app", appId: APP } }

const found = (
  target: LinkTarget = request.target,
  more: Partial<NonNullable<LinkFacts["found"]>> = {},
): LinkFacts["found"] => ({ target, appId: APP, installation: FP, ...more })
/** `f` with the host having found the target of `r`. */
const about = (r: LinkRequest, f: LinkFacts): LinkFacts => ({ ...f, found: { ...f.found!, target: r.target } })

/** A host where everything is established and every route is ready. */
function facts(who: ProvedIdentity, channel: LinkFacts["channel"], more: Partial<LinkFacts> = {}): LinkFacts {
  return {
    recipient: { ref: "ada", identity: who },
    requester: { kind: "person", identity: who },
    channel,
    decision: decision(who),
    installation: { fingerprint: FP },
    app: { id: APP, remote: "open", requiresEncrypted: false, telegramDoor: "allowed" },
    found: found(),
    local: { state: "ready", port: 18790, installation: FP },
    paired: { state: "ready", pairPage: "https://{fp}.agentproto.cloud/pair" },
    door: { state: "ready", origin: "https://door.example.com", installation: FP },
    shareProviderOrigin: "https://share.example.com",
    ...more,
  }
}

const chat = (more: Record<string, unknown> = {}): LinkFacts["channel"] => ({
  kind: "telegram",
  action: "open",
  privateChat: true,
  botListed: true,
  owner: true,
  ...more,
})
const paired: LinkFacts["channel"] = { kind: "paired", authorized: true }
const onPaired = (more?: Partial<LinkFacts>) => facts(BROWSER, paired, more)
const onTelegram = (more?: Partial<LinkFacts>, channel = chat()) => facts(TELEGRAM, channel, more)
const onConsole = (more?: Partial<LinkFacts>) =>
  facts(MACHINE, { kind: "local-console" }, { operatorProof: OPERATOR, ...more })

const share = (more: Partial<ShareFact> = {}): ShareFact => ({
  for: "ada",
  appId: APP,
  target: { kind: "app", appId: APP },
  channel: "web",
  protection: "code",
  expiresAt: "2026-06-16T12:00:00Z",
  installation: FP,
  state: "ready",
  url: SHARE_URL,
  ...more,
})
const onWeb = (more?: Partial<LinkFacts>) => facts(SIGNED, { kind: "web" }, { share: share(), ...more })

const link = (f: LinkFacts, r: LinkRequest = request): LinkResult => resolveLink(r, f, NOW)
const appWith = (more: Partial<NonNullable<LinkFacts["app"]>>): LinkFacts["app"] => ({
  ...onPaired().app!,
  ...more,
})

describe("the nine cases of use", () => {
  it("case 1, paired browser: the end-to-end encrypted route, page included", () => {
    expect(link(onPaired())).toEqual({
      ok: true,
      route: "paired",
      url: PAIRED,
      protection: "paired-device",
      traffic: "end-to-end",
    })
    const paged: LinkRequest = { for: "ada", target: { kind: "app", appId: APP, page: "i/default" } }
    expect(link(about(paged, onPaired()), paged)).toMatchObject({ url: `${PAIRED}/i/default` })
  })

  it("case 2, paired phone: paired route from its client; from Telegram, only through the separate action", () => {
    expect(link(facts(PHONE, paired))).toMatchObject({ ok: true, route: "paired", url: PAIRED })
    // Not the decision of this identity.
    expect(link(facts(PHONE, paired, { decision: decision(BROWSER) }))).toMatchObject({ reason: "access_denied" })
    expect(link(onTelegram())).toMatchObject({ route: "telegram-owner-door" })
    expect(link(onTelegram({}, chat({ action: "open-in-browser" })))).toMatchObject({ route: "paired", url: PAIRED })
  })

  it("case 3, Telegram main bot: the owner door, or the paired browser alone for an app that requires it", () => {
    expect(link(onTelegram())).toEqual({
      ok: true,
      route: "telegram-owner-door",
      url: DOOR,
      protection: "owner-proof",
      traffic: "tunnel-operator",
      browser: { ok: true, route: "paired", url: PAIRED, protection: "paired-device", traffic: "end-to-end" },
    })
    // The action needs both a ready paired route and an address for it.
    const down = { state: "unavailable" as const, pairPage: "https://{fp}.agentproto.cloud/pair" }
    for (const pairedFact of [down, { state: "ready" as const, pairPage: "http://pair.example.com" }]) {
      expect(link(onTelegram({ paired: pairedFact }))).toMatchObject({ ok: true, browser: { ok: false } })
    }
    expect(link(onTelegram({ app: appWith({ requiresEncrypted: true }) }))).toMatchObject({ route: "paired" })
    expect(link(onTelegram({ app: appWith({ requiresEncrypted: undefined }) }))).toMatchObject({ route: "paired" })
    expect(link(onTelegram({ door: { state: "unavailable" } }))).toEqual({
      ok: false,
      reason: "route_unavailable",
      nextStep: "retry",
      route: "telegram-owner-door",
      browser: { ok: true, route: "paired", url: PAIRED, protection: "paired-device", traffic: "end-to-end" },
    })
  })

  it("case 4, Telegram added bot: the same rule once listed, a refusal otherwise", () => {
    expect(link(onTelegram())).toMatchObject({ route: "telegram-owner-door" })
    for (const botListed of [false, undefined]) {
      expect(link(onTelegram({ share: share({ channel: "telegram" }) }, chat({ botListed })))).toEqual({
        ok: false,
        reason: "bot_not_listed",
        nextStep: "open_from_authorized_chat",
      })
    }
    for (const privateChat of [false, undefined]) {
      expect(link(onTelegram({}, chat({ privateChat })))).toMatchObject({ reason: "chat_not_private" })
    }
  })

  it("case 5, remote machine: the address of the target's installation, and no other", () => {
    const there = { installation: { fingerprint: OTHER_FP }, found: found(request.target, { installation: OTHER_FP }) }
    const remote = onPaired(there)
    expect(link(remote)).toMatchObject({ url: `https://${OTHER_FP}.agentproto.cloud/d/${OTHER_FP}/apps/${APP}/ui` })
    expect(link(onTelegram(there))).toMatchObject({
      ok: false,
      reason: "route_address_refused",
    })
    expect(link(onPaired({ paired: { state: "ready", pairPage: `https://${OTHER_FP}.agentproto.cloud/pair` } }))).toMatchObject(
      { ok: false, reason: "route_address_refused" },
    )
    expect(link(onPaired({ paired: undefined }))).toMatchObject({ reason: "route_state_unknown", route: "paired" })
  })

  it("case 6, approval from a notification: detail on the paired route, in the chat only if the host says so", () => {
    const approval: LinkRequest = { for: "ada", target: { kind: "approval", approvalId: "apr_1" } }
    const of = (f: LinkFacts) => link(about(approval, f), approval)
    expect(of(onPaired())).toMatchObject({ route: "paired", url: `${PAIRED}?approval=apr_1` })
    expect(of(onTelegram())).toMatchObject({
      ok: false,
      reason: "target_not_carried_by_route",
      browser: { ok: true, url: `${PAIRED}?approval=apr_1` },
      nextStep: "open_from_paired_browser",
      route: "telegram-owner-door",
    })
    const carries = onTelegram({ door: { ...onTelegram().door, opensByPath: ["approval"] } })
    expect(of(carries)).toMatchObject({ url: `${DOOR}/approval/apr_1` })
    expect(of(onTelegram({ app: appWith({ requiresEncrypted: true }) }))).toMatchObject({ route: "paired" })
    // The id in the address grants nothing.
    expect(of(onPaired({ decision: undefined }))).toMatchObject({ reason: "access_denied" })
  })

  it("case 7, invited person: their existing share, or a request to the owner", () => {
    expect(link(onWeb())).toEqual({
      ok: true,
      route: "existing-share",
      url: SHARE_URL,
      protection: "code",
      traffic: "tunnel-operator",
      expiresAt: "2026-06-16T12:00:00Z",
    })
    expect(link(onWeb({ share: undefined }))).toEqual({ ok: false, reason: "no_share", nextStep: "ask_owner_for_share" })
    expect(link(onWeb({ share: share({ expiresAt: NOW.toISOString() }) }))).toMatchObject({ reason: "share_expired" })
    expect(link(onWeb({ share: share({ expiresAt: "soon" }) }))).toMatchObject({ reason: "share_expired" })
    for (const other of [
      { for: "bob" },
      { appId: "@scope/other" },
      { channel: "telegram" as const },
      { target: { kind: "app" as const, appId: APP, page: "x" } },
      { target: { kind: "session" as const, sessionId: "s1" } },
    ]) {
      expect(link(onWeb({ share: share(other) }))).toMatchObject({ reason: "share_not_matching" })
    }
    expect(link(onWeb({ share: share({ installation: OTHER_FP }) }))).toMatchObject({ reason: "route_address_refused" })
    expect(link(onWeb({ app: appWith({ requiresEncrypted: true }) }))).toMatchObject({
      reason: "app_requires_encrypted_route",
    })
  })

  it("case 8, public site or app: the rule publishes nothing", () => {
    expect(link(onWeb({ share: undefined, decision: undefined }))).toMatchObject({ reason: "access_denied" })
    expect(link(onWeb({ share: share({ protection: "public" as never }) }))).toMatchObject({
      reason: "share_not_matching",
    })
  })

  it("case 9, computer off or relay down: a temporary refusal on the selected route", () => {
    expect(link(onPaired({ paired: { state: "unavailable" } }))).toEqual({
      ok: false,
      reason: "route_unavailable",
      nextStep: "retry",
      route: "paired",
    })
    expect(link(onPaired({ paired: { state: "not-set-up" } }))).toMatchObject({
      reason: "paired_address_not_configured",
      nextStep: "activate_machine_address",
    })
    expect(link(onTelegram({ door: { state: "not-set-up" } }))).toMatchObject({
      reason: "route_not_set_up",
      nextStep: "activate_machine_address",
    })
    expect(link(onTelegram({ door: { state: "asleep" as never } }))).toMatchObject({ reason: "route_state_unknown" })
  })
})

describe("who may ask, and for whom", () => {
  it("opens the local console only to the proved operator, for themself", () => {
    expect(link(onConsole({ app: appWith({ remote: "closed" }) }))).toEqual({
      ok: true,
      route: "local",
      url: `http://127.0.0.1:18790/apps/${APP}/ui`,
      protection: "operator-proof",
      traffic: "on-this-machine",
    })
    for (const operatorProof of [undefined, true, {}, { ...OPERATOR }]) {
      expect(link(onConsole({ operatorProof: operatorProof as never }))).toMatchObject({ reason: "operator_not_proved" })
    }
    expect(link(onPaired({ operatorProof: OPERATOR, decision: undefined }))).toMatchObject({ reason: "access_denied" })
    for (const port of [0, 80.5, 65_536, undefined]) {
      expect(link(onConsole({ local: { state: "ready", port, installation: FP } }))).toMatchObject({ reason: "route_address_refused" })
    }
    expect(link(onConsole({ local: { state: "ready", port: 65_535, installation: FP } }))).toMatchObject({ ok: true })
  })

  it("lets an agent ask for the person it is answering", () => {
    expect(link(onPaired({ requester: { kind: "agent", answering: BROWSER } }))).toMatchObject({ route: "paired" })
  })

  const OTHERS: LinkFacts["requester"][] = [
    { kind: "person", identity: STRANGER },
    { kind: "agent", answering: STRANGER },
    // The same subject under another provider is someone else.
    { kind: "person", identity: { provider: "another", subject: BROWSER.subject } },
    { kind: "agent", answering: { provider: "another", subject: TELEGRAM.subject } },
    { kind: "agent" },
    { kind: "person" } as never,
    undefined,
  ]
  const ROWS: [string, LinkFacts][] = [
    ["local console", onConsole()],
    ["paired", onPaired()],
    ["telegram door", onTelegram({ share: share({ channel: "telegram" }) })],
    ["telegram browser action", onTelegram({ share: share({ channel: "telegram" }) }, chat({ action: "open-in-browser" }))],
    ["web share", onWeb()],
  ]
  it.each(ROWS)("refuses anyone else on the %s row, existing share or not", (_name, f) => {
    expect(link(f)).toMatchObject({ ok: true })
    for (const requester of OTHERS) {
      expect(link({ ...f, requester })).toEqual({ ok: false, reason: requester?.kind === "agent" ? "not_available" : "requester_not_allowed", nextStep: "none" })
    }
  })

  it("keeps a non-owner share and gives the owner the independent browser route", () => {
    const inChat = share({ channel: "telegram" })
    const denied = onTelegram({ share: inChat, app: appWith({ telegramDoor: "denied" }) })
    expect(link(denied)).toMatchObject({ reason: "app_not_allowed_on_telegram", browser: { ok: true, url: PAIRED } })
    expect(link(onTelegram({ share: inChat }, chat({ owner: false })))).toMatchObject({ route: "existing-share" })
    const unknown = onTelegram({ share: inChat, app: appWith({ telegramDoor: undefined }) })
    expect(link(unknown)).toMatchObject({ reason: "app_not_allowed_on_telegram" })
    expect(link(onTelegram({ share: inChat }, chat({ owner: undefined })))).toMatchObject({ reason: "not_owner" })
  })

  it("refuses a decision that is hand-made, copied, or for another app", () => {
    const real = decision(BROWSER)
    const forged = { allow: true, identity: BROWSER, permission: "app.screen.open", path: real.path }
    for (const d of [forged as never, { ...real }, decision(BROWSER, "@scope/other"), decision(STRANGER)]) {
      expect(link(onPaired({ decision: d }))).toMatchObject({ reason: "access_denied" })
    }
  })

  it("decides on the installed id, and refuses a decision taken on the id as asked", () => {
    const [previous, current] = Object.entries(RENAMED_APPS)[0]!
    const asked: LinkRequest = { for: "ada", target: { kind: "app", appId: previous } }
    const app = appWith({ id: current })
    const served = (d: AccessDecision) => onPaired({ app, decision: d, found: found(asked.target, { appId: current }) })
    expect(link(served(decision(BROWSER, current)), asked)).toMatchObject({
      url: `https://${FP}.agentproto.cloud/d/${FP}/apps/${current}/ui`,
    })
    expect(link(served(decision(BROWSER, previous)), asked)).toMatchObject({
      reason: "access_denied",
    })
    const another = onPaired({
      app: appWith({ id: "@scope/other" }),
      decision: decision(BROWSER, "@scope/other"),
      found: found(request.target, { appId: "@scope/other" }),
    })
    expect(link(another)).toMatchObject({ reason: "target_mismatch" })
  })
})

describe("preconditions", () => {
  const refusals: [string, LinkFacts, string][] = [
    ["no recipient", onPaired({ recipient: undefined }), "identity_unproved"],
    ["another person's facts", onPaired({ recipient: { ref: "bob", identity: BROWSER } }), "identity_unproved"],
    ["empty subject", facts({ provider: "device", subject: "" }, paired), "identity_unproved"],
    ["identity of another channel", facts(TELEGRAM, paired), "identity_unproved"],
    ["machine identity on the web", facts(MACHINE, { kind: "web" }, { share: share() }), "identity_unproved"],
    ["no channel", onPaired({ channel: undefined }), "channel_unknown"],
    ["unknown channel", onPaired({ channel: { kind: "sms" } as never }), "channel_unknown"],
    ["unauthorized paired", facts(BROWSER, { kind: "paired" }), "channel_not_authorized"],
    ["unknown telegram action", onTelegram({}, chat({ action: undefined })), "invalid_request"],
    ["no installation", onPaired({ installation: undefined }), "installation_unknown"],
    ["bad fingerprint", onPaired({ installation: { fingerprint: "a.b" } }), "installation_unknown"],
    ["no app", onPaired({ app: undefined }), "access_denied"],
    ["unknown target", onPaired({ found: undefined }), "target_unknown"],
    ["found in another app", onPaired({ found: found(request.target, { appId: "@scope/other" }) }), "target_unknown"],
    ["found elsewhere", onPaired({ found: found(request.target, { installation: OTHER_FP }) }), "target_unknown"],
    ["another page found", onPaired({ found: found({ kind: "app", appId: APP, page: "x" }) }), "target_unknown"],
    ["another app's page found", onPaired({ found: found({ kind: "app", appId: "@scope/other" }) }), "target_unknown"],
    ["another kind found", onPaired({ found: found({ kind: "session", sessionId: "s1" }) }), "target_unknown"],
    ["app closed remotely", onPaired({ app: appWith({ remote: "closed" }) }), "app_closed_remotely"],
    ["remote state unknown", onPaired({ app: appWith({ remote: undefined }) }), "app_closed_remotely"],
    ["door policy unknown", onTelegram({ app: appWith({ telegramDoor: undefined }) }), "app_not_allowed_on_telegram"],
    ["not the owner", onTelegram({}, chat({ owner: undefined })), "not_owner"],
  ]
  it.each(refusals)("%s refuses", (_name, f, reason) => {
    expect(link(f)).toMatchObject({ ok: false, reason })
  })

  it("tells an agent nothing about whether an id exists", () => {
    const session: LinkRequest = { for: "ada", target: { kind: "session", sessionId: "sess_1" } }
    const agent: LinkFacts["requester"] = { kind: "agent", answering: BROWSER }
    const known = about(session, onPaired({ requester: agent }))
    const cases: LinkFacts[] = [
      { ...known, found: undefined },
      { ...known, found: undefined, app: undefined, decision: undefined },
      { ...known, decision: undefined },
      { ...known, found: undefined, decision: undefined },
      onConsole({ requester: { kind: "agent", answering: MACHINE }, operatorProof: undefined }),
    ]
    expect(link(known, session)).toMatchObject({ ok: true })
    for (const f of cases) expect(link(f, session)).toEqual({ ok: false, reason: "not_available", nextStep: "none" })
    // A person with no right on the app learns nothing either; one with it is told the target is unknown.
    for (const found of [undefined, known.found]) {
      expect(link(about(session, onPaired({ decision: undefined, found })), session)).toMatchObject({
        reason: "access_denied",
      })
    }
    expect(link(onPaired({ found: undefined }), session)).toMatchObject({ reason: "target_unknown" })
  })

  it("reads the requested target once", () => {
    let reads = 0
    const target = {
      kind: "app" as const,
      appId: APP,
      get page() {
        return reads++ === 0 ? "first" : "second"
      },
    }
    const f = onPaired({ found: found({ kind: "app", appId: APP, page: "first" }) })
    expect(link(f, { for: "ada", target })).toMatchObject({ url: `${PAIRED}/first` })
  })

  it("refuses an empty person reference on both sides", () => {
    const f = onPaired({ recipient: { ref: "", identity: BROWSER } })
    expect(link(f, { ...request, for: "" })).toMatchObject({ reason: "invalid_request" })
  })

  it("refuses without a throw on unreadable input", () => {
    expect(link(onPaired({ app: appWith({ id: "../x" }) }))).toMatchObject({ reason: "invalid_request" })
    expect(resolveLink(null as never, onPaired(), NOW)).toMatchObject({ reason: "invalid_request" })
    expect(resolveLink(request, onPaired(), new Date("x"))).toMatchObject({ reason: "invalid_request" })
  })
})

describe("addresses", () => {
  const BAD_ORIGINS = [
    "http://door.example.com",
    "https://localhost",
    "https://app.localhost",
    "https://box.local",
    "https://127.0.0.1",
    "https://0x7f.1",
    "https://10.0.0.5",
    "https://[::1]",
    "https://[::ffff:127.0.0.1]",
    "https://door.example.com.",
    "https://x.trycloudflare.com",
    "https://3000-abc.e2b.app",
    "https://abc.e2b.dev",
    "https://3000-abc.proxy.example.com",
    "https://door.example.com:8443",
    "https://user@door.example.com",
    "https://door.example.com/path",
    "https://door.example.com?token=x",
    "https://door.example.com#x",
    "https://door.example.com\\@evil.example.com",
    "not a url",
  ]

  it.each(BAD_ORIGINS)("never emits %s", origin => {
    expect(link(onTelegram({ door: { state: "ready", origin, installation: FP } }))).toMatchObject({
      reason: "route_address_refused",
    })
    expect(link(onWeb({ share: share({ url: origin }) }))).toMatchObject({
      ok: false,
    })
  })

  it("serves a share under a paired path only for this installation", () => {
    const at = (fp: string) => `https://share.example.com/d/${fp}/s/abc`
    expect(link(onWeb({ share: share({ url: at(FP) }) }))).toMatchObject({ url: at(FP) })
    expect(link(onWeb({ share: share({ url: at(OTHER_FP) }) }))).toMatchObject({ reason: "route_address_refused" })
  })

  it("refuses a pair page that is not a public https page", () => {
    for (const pairPage of ["http://pair.example.com/pair", "https://127.0.0.1/pair", "https://u@pair.example.com/pair"]) {
      expect(link(onPaired({ paired: { state: "ready", pairPage } }))).toMatchObject({ reason: "route_address_refused" })
    }
    expect(link(onPaired({ paired: { state: "ready", pairPage: "https://pair.example.com/pair" } }))).toMatchObject({
      url: `https://pair.example.com/d/${FP}/apps/${APP}/ui`,
    })
  })

  it("takes a page by the path rules only: no query, fragment, escape or reserved name", () => {
    for (const page of ["?token=x", "a?token=x", "#x", "../x", "a/../b", "%2e%2e", "https://e.example.com", "tool-call", 1]) {
      const r: LinkRequest = { for: "ada", target: { kind: "app", appId: APP, page: page as string } }
      expect(link(about(r, onPaired()), r)).toMatchObject({ reason: "target_unknown" })
    }
  })

  it("builds a session page one segment per id, and refuses an id with a slash, dots or a percent sign", () => {
    const session = (sessionId: string): LinkRequest => ({ for: "ada", target: { kind: "session", sessionId } })
    const of = (f: LinkFacts, id: string) => link(about(session(id), f), session(id))
    const carries = onTelegram({ door: { ...onTelegram().door, opensByPath: ["session"] } })
    expect(of(carries, "sess_1")).toMatchObject({ url: `${DOOR}/s/sess_1` })
    expect(of(onPaired(), "sess_1")).toMatchObject({ url: `${PAIRED}?session=sess_1` })
    expect(of(onTelegram(), "sess_1")).toMatchObject({ reason: "target_not_carried_by_route" })
    for (const id of ["a/b", "..", ".", "a%2Fb", "100%", "a?b", "a&b=1", ""]) {
      for (const f of [carries, onPaired()]) {
        expect(of(f, id), id).toMatchObject({ ok: false, reason: "target_unknown" })
      }
    }
    // Names that own a route below `/ui` are not pages.
    expect(of(carries, "assets")).toMatchObject({ reason: "target_not_carried_by_route" })
  })
})

// ── generated matrix ────────────────────────────────────────────────────

type Variant = (f: LinkFacts) => LinkFacts
const set = (more: Partial<LinkFacts>): Variant => f => ({ ...f, ...more })
const keep: Variant = f => f

const BASES = [
  onConsole(),
  onPaired(),
  facts(BROWSER, { kind: "paired" }),
  onTelegram(),
  onTelegram({}, chat({ action: "open-in-browser" })),
  onTelegram({}, chat({ owner: false })),
  onTelegram({}, chat({ privateChat: false })),
  facts(SIGNED, { kind: "web" }),
]

const AXES: Variant[][] = [
  [keep, set({ requester: { kind: "person", identity: STRANGER } }), f => ({ ...f, requester: { kind: "agent", answering: f.recipient!.identity } }), set({ requester: { kind: "agent" } })],
  [keep, set({ decision: decision(STRANGER) }), f => ({ ...f, decision: { ...f.decision! } }), set({ decision: undefined })],
  [keep, set({ operatorProof: OPERATOR })],
  [keep, f => ({ ...f, app: { ...f.app!, requiresEncrypted: true } }), f => ({ ...f, app: { ...f.app!, remote: "closed" } })],
  [keep, f => ({ ...f, app: { ...f.app!, telegramDoor: "denied" } })],
  [keep, set({ paired: { state: "unavailable" } })],
  [keep, set({ door: { state: "not-set-up" } })],
  [keep, f => ({ ...f, share: share({ channel: f.channel!.kind }) }), set({ share: share({ for: "bob" }) })],
]

function* matrix(): Generator<LinkFacts> {
  for (const base of BASES) {
    let rows = [base]
    for (const axis of AXES) rows = rows.flatMap(row => axis.map(v => v(row)))
    yield* rows
  }
}

/** Every copy of `f` with one fact, at any depth of the plain records, taken out. */
function* withoutOneFact(f: LinkFacts): Generator<[string, LinkFacts]> {
  for (const key of Object.keys(f) as (keyof LinkFacts)[]) {
    const { [key]: value, ...rest } = f
    yield [key, rest]
    if (key === "decision" || typeof value !== "object") continue
    for (const inner of Object.keys(value)) {
      const { [inner]: _, ...part } = value as Record<string, unknown>
      yield [`${key}.${inner}`, { ...f, [key]: part }]
    }
  }
}

describe("invariants over the generated facts", { timeout: 120_000 }, () => {
  const rows = [...matrix()]

  it("reaches every route", () => {
    expect(rows.length).toBeGreaterThan(5000)
    const routes = new Set(rows.map(f => link(f)).flatMap(r => (r.ok ? [r.route] : [])))
    expect([...routes].sort()).toEqual(["existing-share", "local", "paired", "telegram-owner-door"])
  })

  it("gives no link without the recipient's minted allow, or the operator proof on the local row", () => {
    for (const f of rows) {
      const r = link(f)
      if (!r.ok) continue
      const asker = f.requester?.kind === "person" ? f.requester.identity : f.requester?.answering
      expect(asker).toEqual(f.recipient?.identity)
      if (r.route === "local") {
        expect(f.operatorProof === OPERATOR && f.channel?.kind === "local-console").toBe(true)
      } else {
        expect(f.decision).toEqual(decision(f.recipient!.identity))
        expect(f.decision?.allow).toBe(true)
        expect(f.app?.remote).toBe("open")
        if (r.route !== "paired") expect(f.app?.requiresEncrypted).toBe(false)
      }
    }
  })

  it("never changes the route when the selected one breaks", () => {
    const broken: Record<string, Variant[]> = {
      local: [set({ local: undefined }), set({ local: { state: "unavailable", port: 1, installation: FP } })],
      paired: [set({ paired: undefined }), set({ paired: { state: "unavailable" } }), set({ paired: { state: "ready" } })],
      "telegram-owner-door": [
        set({ door: undefined }),
        set({ door: { state: "not-set-up" } }),
        set({ door: { state: "ready", origin: "https://x.trycloudflare.com", installation: FP } }),
      ],
      "existing-share": [
        f => ({ ...f, share: { ...f.share!, state: "unavailable" } }),
        f => ({ ...f, share: { ...f.share!, state: undefined } }),
        f => ({ ...f, share: { ...f.share!, url: "http://share.example.com" } }),
      ],
    }
    for (const f of rows) {
      const r = link(f)
      if (!r.ok) continue
      for (const breakIt of broken[r.route]!) {
        expect(link(breakIt(f))).toMatchObject({ ok: false, route: r.route })
      }
    }
  })

  it("never turns a refusal into a link by removing a fact, but toward end-to-end for an unknown app policy", () => {
    const opened = new Set<string>()
    for (const f of rows) {
      if (link(f).ok) continue
      for (const [name, less] of withoutOneFact(f)) {
        const r = link(less)
        if (r.ok) opened.add(`${name} -> ${r.route}`)
      }
    }
    expect([...opened]).toEqual(["app.requiresEncrypted -> paired"])
  })

  it("lets nothing in the request choose an address, a route or a privacy level", () => {
    const target = { kind: "app" as const, appId: APP, origin: "https://evil.example.com", routeId: OTHER_FP }
    const extra = {
      ...request,
      origin: "https://evil.example.com",
      publicBase: "https://evil.example.com",
      deviceId: OTHER_FP,
      route: "local",
      url: "https://evil.example.com",
      requiresEncrypted: false,
      fallback: true,
      target,
    }
    const hostile: LinkRequest = extra
    for (const f of rows) expect(link(f, hostile)).toEqual(link(f))
  })
})

describe("link policy guards", () => {
  it("binds local access to the installation and the operator", () => {
    expect(link(onConsole({ local: { state: "ready", port: 18790, installation: OTHER_FP } })))
      .toMatchObject({ ok: false, reason: "installation_unknown" })
    expect(link(onConsole({ operatorProof: mintLocalOperatorProof({ provider: "machine", subject: "other" }) })))
      .toMatchObject({ ok: false, reason: "operator_not_proved" })
    expect(link(onConsole({ requester: { kind: "agent", answering: MACHINE } })))
      .toMatchObject({ ok: false, reason: "not_available" })
  })

  it("refuses a malformed installed app id on the local route", () => {
    expect(link(onConsole({ app: { id: "../notes" } }))).toMatchObject({ ok: false })
  })

  it("withholds the browser destination from a Telegram recipient who is not the owner", () => {
    const channel = chat({ owner: false, action: "open-in-browser" })
    expect(link(onTelegram({}, channel))).toEqual({
      ok: false, reason: "not_owner", nextStep: "open_from_paired_browser",
    })
  })

  it("requires a decision at the time of resolution", () => {
    expect(resolveLink(request, onPaired(), new Date(NOW.getTime() + 1)))
      .toMatchObject({ ok: false, reason: "access_denied" })
  })

  it("keeps the configured pair page port", () => {
    expect(link(onTelegram({ paired: { state: "ready", pairPage: "https://pair.example.com:8443/pair" } })))
      .toMatchObject({ browser: { ok: true, url: `https://pair.example.com:8443/d/${FP}/apps/${APP}/ui` } })
  })

  it("requires the share URL to match the provider origin", () => {
    expect(link(onWeb({ shareProviderOrigin: "https://another.example.com" })))
      .toMatchObject({ ok: false, reason: "route_address_refused" })
  })
})
