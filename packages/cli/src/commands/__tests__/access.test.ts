import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { accessJournalPath, accessRegistryCopyPath, accessRegistryPath, readAccessRegistry, type AccessRegistry } from "@agentproto/runtime/access"
import { updateConfig, withConfigLock } from "@agentproto/runtime/config"
import { ensureOperatorCredentialFile } from "@agentproto/runtime/operator-credential"

import { askLine, discardTyped, runAccess, type AccessDeps } from "../access.js"

let previousHome: string | undefined
let home: string

beforeEach(() => {
  previousHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "access-cli-"))
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

async function run(args: string, over: Partial<AccessDeps> & { answer?: string } = {}) {
  let out = ""
  let err = ""
  let asked = 0
  const { answer = "yes", ...deps } = over
  const code = await runAccess(args.split(" "), {
    env: {},
    interactive: () => true,
    out: t => void (out += t),
    err: t => void (err += t),
    ask: async () => {
      asked++
      return answer
    },
    ...deps,
  })
  return { code, out, err, asked }
}

const registry = async (): Promise<AccessRegistry> => {
  const read = await readAccessRegistry()
  if (read.state !== "ok") throw new Error(`registry ${read.state}`)
  return read.registry
}
const bytes = (): string => readFileSync(accessRegistryPath(), "utf8")
const configPath = (): string => join(home, "config.json")
const config = () => JSON.parse(readFileSync(configPath(), "utf8"))
const acts = (): string[] => readFileSync(accessJournalPath(), "utf8").trim().split("\n").map(line => JSON.parse(line).act)

const init = async (): Promise<string> => {
  expect((await run("init --telegram-id 111 --name Ada")).code).toBe(0)
  return (await registry()).persons[0]!.id
}

const oldList = (ids: string[], more: Record<string, unknown> = {}): void =>
  writeFileSync(configPath(), JSON.stringify({ version: 1, apps: { ownerOpening: { enabled: true, telegramIds: ids, telegramBotIds: ["999"] } }, ...more }))

/** Answers both questions, the one on a file the journal did not write included. */
const accepting = async (question: string): Promise<string> => /Type "(accept revision \d+)"/.exec(question)?.[1] ?? "yes"

const WRITING = [
  "init --telegram-id 111",
  "init --telegram-id 111 --door telegram",
  "door telegram on",
  "door telegram off",
  "bind --who public://all --on host --role role://owner",
  "deny --who public://all --on host/folders/a --role role://owner",
  "remove bnd_x",
  "identity add --person per_x --provider telegram --subject 222",
  "identity remove --person per_x --provider telegram --subject 222",
  "identity suspend --person per_x --provider telegram --subject 222",
  "identity activate --person per_x --provider telegram --subject 222",
  "person add --name Mat --provider telegram --subject 222",
  "speak grant --person per_x --agent coach",
  "speak revoke --person per_x --agent coach",
  "withdraw --telegram-id 111",
  "repair",
]

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {}
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe("the operator's proof", () => {
  it.each(WRITING)("`%s` is refused in an agent session, without a terminal and without the credential", async args => {
    const session = await run(args, { env: { AGENTPROTO_SESSION_ID: "sess_1" } })
    expect(session).toMatchObject({ code: 1, asked: 0 })
    expect(session.err).toMatch(/refused inside an agent session/)
    const piped = await run(args, { interactive: () => false })
    expect(piped).toMatchObject({ code: 1, asked: 0 })
    expect(piped.err).toMatch(/needs a real terminal/)
    unlinkSync(join(home, "operator-credential"))
    const bare = await run(args)
    expect(bare).toMatchObject({ code: 1, asked: 0 })
    expect(bare.err).toMatch(/no valid operator credential/)
    expect((await readAccessRegistry()).state).toBe("missing")
  })

  it("refuses the yes from a process a daemon started", async () => {
    await init()
    const before = bytes()
    const daemon = await run("deny --who public://all --on host/folders/a --role role://owner", { env: { AGENTPROTO_DAEMON_PID: "424242" } })
    expect(daemon).toMatchObject({ code: 1, asked: 0 })
    expect(daemon.err).toMatch(/refused inside an agent session/)
    expect(bytes()).toBe(before)
  })

  it("sees that the test's own input and output are not a terminal", async () => {
    let err = ""
    expect(await runAccess(["init", "--telegram-id", "111"], { env: {}, err: t => void (err += t) })).toBe(1)
    expect(err).toMatch(/needs a real terminal/)
  })

  it.each(["", "y", "YES", "no"])("writes nothing on the answer %j", async answer => {
    expect((await run("init --telegram-id 111", { answer })).code).toBe(1)
    expect((await readAccessRegistry()).state).toBe("missing")
    await init()
    const before = bytes()
    const denied = await run("deny --who public://all --on host/folders/a --role role://owner", { answer })
    expect(denied).toMatchObject({ code: 1, asked: 1 })
    expect(bytes()).toBe(before)
  })

  it("has no option that answers for the person", async () => {
    const out = await run("init --telegram-id 111 --yes")
    expect(out).toMatchObject({ code: 2, asked: 0 })
  })
})

describe("init, show and explain", () => {
  it("creates the first person, owner of the host, with this machine and the account", async () => {
    const id = await init()
    const { persons, bindings } = await registry()
    expect(persons[0]!.identities.map(i => [i.provider, i.subject, i.origin, i.linked_by, i.state])).toEqual([
      ["machine", "local", "linked", "system", "active"],
      ["telegram", "111", "linked", "system", "active"],
    ])
    expect(bindings).toMatchObject([{ who: `user://${id}`, role: "role://owner", on: "host", effect: "allow", given_by: "system" }])
    expect((await run("init --telegram-id 222")).err).toMatch(/already exists/)
  })

  it("sends a lost registry to repair", async () => {
    await init()
    unlinkSync(accessRegistryPath())
    const out = await run("init --telegram-id 222")
    expect(out).toMatchObject({ code: 1, asked: 0 })
    expect(out.err).toMatch(/access repair/)
  })

  it("shows the records and answers as the decision does", async () => {
    const id = await init()
    await run("bind --who user://nobody-here --on host --role role://owner")
    const shown = await run("show", { env: { AGENTPROTO_SESSION_ID: "sess_1" }, interactive: () => false })
    expect(shown.code).toBe(0)
    expect(shown.out).toContain(`person ${id} "Ada": active`)
    expect(shown.out).toContain(`identity telegram "111"`)
    expect(JSON.parse((await run("show --json")).out).registry.revision).toBe(1)
    const yes = await run("explain --identity telegram:111 --permission app.data.read --resource host/folders/a")
    expect(yes.out).toMatch(/^allow \(allowed\)\n {2}binding bnd_/)
    const no = await run("explain --identity telegram:222 --permission app.data.read --resource host --json")
    expect(JSON.parse(no.out)).toMatchObject({ allow: false, reason: "no-grant" })
  })

  it("escapes what it prints", async () => {
    let asked = ""
    const out = await run("init --telegram-id 111 --name Ada\u001b[2J\u202e", { ask: async q => ((asked = q), "yes") })
    expect(asked).toContain('Type "yes"')
    for (const text of [out.out, (await run("show")).out, (await run("show --json")).out]) {
      expect(text).not.toMatch(/[\u001b\u202e]/)
      expect(text).toContain("\\u001b")
    }
  })
})

describe("Telegram door", () => {
  const bootstrap = "init --telegram-id 111 --name Ada --door telegram"
  const on = "door telegram on"
  const off = "door telegram off"
  const switchOn = { doors: { telegram: "registry" } }
  const settingLine = 'config.json: access.doors.telegram: (absent) -> "registry"'
  const installed = (...apps: Array<string | { appId: string; access: { remote: boolean } }>) => {
    writeFileSync(join(home, "apps.json"), JSON.stringify({
      apps: apps.map(app => ({ dir: home, ...(typeof app === "string" ? { appId: app } : app) })),
    }))
  }

  it("shows both changes and the exact warnings before one confirmation, then writes both", async () => {
    writeFileSync(configPath(), '{"apps":{"ownerOpening":{"telegramIds":["222","333"]}}}')
    let screen = ""
    const ask = vi.fn(async (question: string) => {
      expect(screen).toMatch(/A new access registry:\n  \+ person per_\w+ "Ada": active/)
      expect(screen).toContain('+ identity telegram "111"')
      expect(screen).toContain("+ binding bnd_")
      expect(screen).toContain(settingLine)
      expect(screen).toContain("Warning: apps.ownerOpening is not enabled or usable.")
      expect(screen).toContain('Warning: Telegram owner accounts missing from apps.ownerOpening.telegramIds: "111" (owner "Ada").')
      expect(screen).not.toContain("will be refused entry to")
      expect(question).toBe('\nType "yes" to write this; anything else changes nothing: ')
      expect((await readAccessRegistry()).state).toBe("missing")
      expect(config()).not.toHaveProperty("access")
      return "yes"
    })
    expect((await run(bootstrap, { ask, out: text => { screen += text } })).code).toBe(0)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(acts()).toEqual(["init"])
    expect(config()).toEqual({ apps: { ownerOpening: { telegramIds: ["222", "333"] } }, access: switchOn })
    expect(screen).toContain('Telegram door is on (access.doors.telegram = "registry").')
  })

  it("writes neither file without yes and offers no flag to skip confirmation", async () => {
    expect(await run(bootstrap, { answer: "no" })).toMatchObject({ code: 1, asked: 1 })
    expect((await readAccessRegistry()).state).toBe("missing")
    await init()
    oldList(["111"], { access: switchOn })
    const before = readFileSync(configPath(), "utf8")
    expect(await run(off, { answer: "no" })).toMatchObject({ code: 1, asked: 1 })
    expect(readFileSync(configPath(), "utf8")).toBe(before)
    oldList(["111"])
    expect(await run(on, { answer: "no" })).toMatchObject({ code: 1, asked: 1 })
    expect(config()).not.toHaveProperty("access")
    for (const command of [bootstrap, on, off]) expect(await run(`${command} --yes`)).toMatchObject({ code: 2, asked: 0 })
  })

  it("leaves the registry and gives the recovery command when the config write fails", async () => {
    oldList(["111"])
    const result = await run(bootstrap, { out: text => {
      // An editor that does not take the lock saves after the registry write.
      if (text.startsWith("Written: revision 1.")) oldList(["111"], { custom: true })
    } })
    expect(result.code).toBe(1)
    expect(result.err).toContain("The registry was written at revision 1. The configuration write failed. The Telegram door is still off.")
    expect(result.err).toContain("Run `agentproto access door telegram on` to finish")
    expect((await registry()).persons[0]!.identities).toEqual(expect.arrayContaining([expect.objectContaining({ provider: "telegram", subject: "111" })]))
    expect(config()).not.toHaveProperty("access")
    expect((await run(on)).code).toBe(0)
    expect(config().access).toEqual(switchOn)
    expect(acts()).toEqual(["init"])
  })

  it("requires a readable registry with an active owner and an active Telegram identity", async () => {
    expect(await run(on)).toMatchObject({ code: 1, asked: 0, err: expect.stringContaining("there is no access registry") })
    const person = await init()
    await run(`identity suspend --person ${person} --provider telegram --subject 111`)
    expect(await run(on)).toMatchObject({ code: 1, asked: 0, err: expect.stringContaining("requires an active owner with an active Telegram identity") })
    const current = await registry()
    writeFileSync(accessRegistryPath(), JSON.stringify({ ...current, persons: current.persons.map(p => ({
      ...p, state: "disabled", identities: p.identities.map(i => ({ ...i, state: "active" })),
    })) }))
    expect(await run(on)).toMatchObject({ code: 1, asked: 0, err: expect.stringContaining("requires an active owner with an active Telegram identity") })
    writeFileSync(accessRegistryPath(), "{")
    expect(await run(on)).toMatchObject({ code: 1, asked: 0, err: expect.stringContaining("registry cannot be used") })
  })

  it("uses the current config under its lock, preserves a concurrent edit and reports already on", async () => {
    await init()
    installed("notes")
    oldList(["222"])
    const entered = deferred()
    const release = deferred()
    let writer: Promise<void> | undefined
    const command = run(on, { ask: async () => {
      writer = updateConfig(async current => {
        entered.resolve()
        await release.promise
        return { config: { ...current, daemon: { port: 4321 } }, value: undefined }
      })
      await entered.promise
      return "yes"
    } })
    await entered.promise
    release.resolve()
    await writer
    const result = await command
    expect(result).toMatchObject({ code: 0, out: expect.stringContaining(settingLine) })
    expect(result.out).toContain('Warning: Telegram owner accounts missing from apps.ownerOpening.telegramIds: "111" (owner "Ada").')
    expect(result.out).toContain('Warning: Telegram account "222" will be refused entry to: "notes".')
    expect(config()).toMatchObject({ access: switchOn, daemon: { port: 4321 } })
    const before = readFileSync(configPath(), "utf8")
    expect(await run(on)).toMatchObject({ code: 0, asked: 0, out: expect.stringContaining("Telegram door is already on") })
    expect(readFileSync(configPath(), "utf8")).toBe(before)
  })

  it("requires a fresh confirmation if the registry or owner opening changes during the prompt", async () => {
    const person = await init()
    oldList(["111"])
    expect(await run(on, { ask: async () => {
      oldList(["222"])
      return "yes"
    } })).toMatchObject({ code: 1, err: expect.stringContaining("owner opening changed during confirmation") })
    expect(await run(on, { ask: async () => {
      await run(`identity suspend --person ${person} --provider telegram --subject 111`)
      return "yes"
    } })).toMatchObject({ code: 1, err: expect.stringContaining("registry changed during confirmation") })
    expect(config()).not.toHaveProperty("access")
  })

  it("rechecks the installed apps, isolation, and registry before writing either switch direction", async () => {
    const person = await init()
    installed("notes")
    oldList(["111"])
    expect(await run(on, { ask: async () => {
      installed("reports")
      return "yes"
    } })).toMatchObject({ code: 1, err: expect.stringContaining("changed during confirmation. Run the command again.") })
    expect(config()).not.toHaveProperty("access")

    oldList(["111"], { access: switchOn })
    expect(await run(off, { ask: async () => {
      const current = config()
      writeFileSync(configPath(), JSON.stringify({ ...current, apps: { ...current.apps, isolated: ["reports"] } }))
      return "yes"
    } })).toMatchObject({ code: 1, err: expect.stringContaining("changed during confirmation. Run the command again.") })
    expect(config().access).toEqual(switchOn)
    expect(await run(off, { ask: async () => {
      await run(`identity suspend --person ${person} --provider telegram --subject 111`)
      return "yes"
    } })).toMatchObject({ code: 1, err: expect.stringContaining("registry changed during confirmation. Run the command again.") })
    expect(config().access).toEqual(switchOn)
  })

  it.each([bootstrap, "init --telegram-id 111"])("rechecks config before writing a registry or journal: %s", async command => {
    oldList(["111"])
    expect(await run(command, { ask: async () => {
      oldList(["222"])
      return "yes"
    } })).toMatchObject({ code: 1, err: expect.stringContaining("changed during confirmation. Run the command again.") })
    expect((await readAccessRegistry()).state).toBe("missing")
    expect(existsSync(accessJournalPath())).toBe(false)
    expect(config()).not.toHaveProperty("access")
  })

  it("can turn off the door while an unusable registry stays unusable for the same reason", async () => {
    await init()
    oldList(["111"], { access: switchOn })
    writeFileSync(accessRegistryPath(), "{")
    expect(await run(off, { ask: async () => {
      writeFileSync(accessRegistryPath(), "[")
      return "yes"
    } })).toMatchObject({ code: 0 })
    expect(config()).not.toHaveProperty("access")
    expect(readFileSync(accessRegistryPath(), "utf8")).toBe("[")
  })

  it.each([
    ["malformed JSON", "{", "not valid JSON"],
    ["duplicate before the access section exists", '{"apps":{"ownerOpening":{"enabled":false,"enabled":true}}}', "names a key twice"],
    ["duplicate access key", '{"access":{},"access":{"doors":{"telegram":"registry"}}}', "names a key twice"],
    ["different access shape", '{"access":{"remote":false,"doors":{"telegram":"registry"}}}', "unsupported access section"],
    ["unsupported switch value", '{"access":{"doors":{"telegram":"off"}}}', "unsupported access section"],
  ])("refuses %s before touching either file", async (_label, raw, message) => {
    writeFileSync(configPath(), raw)
    expect(await run(bootstrap)).toMatchObject({ code: 1, asked: 0, err: expect.stringContaining(message) })
    expect((await readAccessRegistry()).state).toBe("missing")
    await init()
    for (const command of [on, off]) {
      expect(await run(command)).toMatchObject({ code: 1, asked: 0, err: expect.stringContaining(message) })
    }
    expect((await run(off)).err).toContain("remove the `access` section from config.json by hand")
    expect(readFileSync(configPath(), "utf8")).toBe(raw)
  })

  it("off works with an unusable registry and removes only the switch and its empty parents", async () => {
    const rest = { version: 7, apps: { ownerOpening: { telegramIds: ["111"] } }, custom: { nested: [null, 1, { enabled: false }] } }
    writeFileSync(configPath(), JSON.stringify({ ...rest, access: switchOn }))
    const result = await run(off)
    expect(result).toMatchObject({ code: 0, asked: 1 })
    expect(result.out).toContain('config.json: access.doors.telegram: "registry" -> (absent)')
    expect(result.out).toContain("Telegram door is off (access.doors.telegram = (absent)).")
    expect(result.out).toContain("apps.ownerOpening is not enabled or usable")
    expect(result.out).not.toMatch(/will regain|will be able to enter/)
    expect(JSON.stringify(config())).toBe(JSON.stringify(rest))
    expect((await readAccessRegistry()).state).toBe("missing")
  })

  it("shows off, on and unusable as text and JSON", async () => {
    const shown = async (state: string) => {
      expect((await run("show")).out).toContain(`Telegram door: ${state}\n`)
      expect(JSON.parse((await run("show --json")).out)).toMatchObject({ doors: { telegram: state } })
    }
    await shown("off")
    oldList(["111"], { access: switchOn })
    await shown("unusable")
    await init()
    await shown("on")
    writeFileSync(configPath(), '{"access":null}')
    await shown("unusable")
  })

  it("quotes and escapes registry subjects and owner names on the confirmation screen", async () => {
    await init()
    oldList(["111"])
    const current = await registry()
    const subject = "111\n\u001b[2J"
    const name = "Ada\n\u001b[31m"
    writeFileSync(accessRegistryPath(), JSON.stringify({
      ...current,
      persons: current.persons.map(person => ({
        ...person,
        name,
        identities: person.identities.map(i => i.provider === "telegram" ? { ...i, subject } : i),
      })),
    }))
    const { out } = await run(on, { answer: "no" })
    expect(out).not.toContain("\u001b")
    expect(out).toContain('"111\\n\\u001b[2J" (owner "Ada\\n\\u001b[31m")')
    expect(out).not.toContain("111\n")
  })

  it("names the owner first and shows the entry gained or lost on each eligible app", async () => {
    const person = await init()
    installed("notes", "reports", "closed", "isolated", { appId: "private", access: { remote: false } })
    const current = await registry()
    const [owner] = current.persons
    const [original] = current.bindings
    if (!owner || !original) throw new Error("expected first owner and binding")
    const telegram = owner.identities.find(i => i.provider === "telegram")!
    const other = (id: string, subject: string) => ({ ...owner, id, identities: [{ ...telegram, subject, linked_by: person }] })
    writeFileSync(accessRegistryPath(), JSON.stringify({
      ...current,
      persons: [owner, other("per_denied", "222"), other("per_allowed", "333")],
      bindings: [
        original,
        { ...original, id: "bnd_app_deny", on: "host/apps/notes", effect: "deny", when: { channel: ["telegram"] } },
        { ...original, id: "bnd_app_allow", who: "user://per_allowed", role: undefined, permissions: ["app.screen.open"] },
      ],
    }))
    const apps = {
      isolated: ["isolated"],
      ownerOpening: { enabled: true, telegramIds: ["222", "333", "111"], telegramBotIds: ["999"], closedApps: ["closed"] },
    }
    oldList([], { apps })
    const enabled = await run(on, { answer: "no" })
    expect(enabled.out.match(/^Warning: Telegram account.+$/gm)).toEqual([
      'Warning: Telegram account "111" (owner "Ada") will be refused entry to: "notes".',
      'Warning: Telegram account "222" will be refused entry to: "notes", "reports".',
    ])
    oldList([], { apps, access: switchOn })
    const disabled = await run(off, { answer: "no" })
    expect(disabled.out.match(/^Warning: Telegram account.+$/gm)).toEqual([
      'Warning: Telegram account "111" (owner "Ada") will regain entry to: "notes".',
      'Warning: Telegram account "222" will regain entry to: "notes", "reports".',
    ])
  })

  it("shows the registry drift warning before asking to turn the door on", async () => {
    await init()
    oldList(["111"])
    const current = await registry()
    writeFileSync(accessRegistryPath(), JSON.stringify({
      ...current, persons: current.persons.map(person => ({ ...person, name: "Edited" })),
    }))
    const warning = (await run("show")).out.match(/^WARNING:.+$/m)?.[0]
    expect(warning).toContain("is not what it wrote")
    let screen = ""
    const ask = vi.fn(async () => {
      expect(screen).toContain(warning)
      return "no"
    })
    await run(on, { ask, out: text => { screen += text } })
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it("points an existing registry to the command that finishes setup", async () => {
    await init()
    expect(await run(bootstrap)).toMatchObject({
      code: 1, asked: 0, err: expect.stringContaining("`agentproto access door telegram on` to finish"),
    })
  })

  it("reports only real entry changes when creating a registry behind an enabled switch", async () => {
    installed("notes")
    oldList(["222"], { access: switchOn })
    const unlisted = await run(bootstrap, { answer: "no" })
    expect(unlisted.out).toContain("Telegram owner accounts missing")
    expect(unlisted.out).not.toMatch(/will (?:re)?gain|will be refused|will let the listed owner/)

    oldList(["111", "222"], { access: switchOn })
    let screen = ""
    const ask = vi.fn(async () => {
      expect(screen).toContain("The Telegram door is already on. Creating the registry will restore entry where the new record allows it.")
      expect(screen).toContain('Telegram account "111" (owner "Ada") will gain entry to: "notes".')
      expect(screen).not.toContain('Telegram account "222" will be refused')
      return "no"
    })
    await run(bootstrap, { ask, out: text => { screen += text } })
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it("reports no gains when turning off an unusable door without any listed bots", async () => {
    installed("notes")
    oldList([], { access: switchOn, apps: { ownerOpening: { enabled: true, telegramIds: ["111"] } } })
    const result = await run(off, { answer: "no" })
    expect(result.out).toContain("apps.ownerOpening is not enabled or usable")
    expect(result.out).not.toMatch(/will regain|will be able to enter/)
  })
})

describe("changing what is bound", () => {
  it("adds and lifts a deny, showing each change first", async () => {
    await init()
    const added = await run("deny --who public://all --on host/folders/a --role role://owner --not-channel machine")
    expect(added.out).toMatch(/\+ binding bnd_\w+: deny role:\/\/owner to public:\/\/all on host\/folders\/a when \{"channel":\{"not":\["machine"\]\}\}/)
    const id = (await registry()).bindings[1]!.id
    expect((await run(`remove ${id}`)).out).toContain(`- binding ${id}`)
    expect((await registry()).bindings).toHaveLength(1)
    expect(acts()).toEqual(["init", "deny", "remove"])
  })

  it("refuses a deny on a group, says which part, and writes nothing", async () => {
    await init()
    const before = bytes()
    const out = await run("deny --who group://friends --on host --role role://owner")
    expect(out).toMatchObject({ code: 1, asked: 0 })
    expect(out.err).toMatch(/who not evaluated/)
    expect(bytes()).toBe(before)
  })

  it("refuses to bind on an app, naming the setting that closes one", async () => {
    await init()
    const out = await run("deny --who public://all --on host/apps/notes --role role://owner")
    expect(out).toMatchObject({ code: 1, asked: 0 })
    expect(out.err).toMatch(/closedApps/)
  })

  it("lifts a deny on everyone that blocks everyone", async () => {
    await init()
    const held = await registry()
    const deny = { ...held.bindings[0]!, id: "bnd_all", who: "public://all", effect: "deny" }
    writeFileSync(accessRegistryPath(), JSON.stringify({ ...held, bindings: [...held.bindings, deny] }))
    expect((await run("explain --identity machine:local --permission app.data.read --resource host")).out).toMatch(/^deny/)
    expect((await run("remove bnd_all", { ask: accepting })).code).toBe(0)
    expect((await run("explain --identity machine:local --permission app.data.read --resource host")).out).toMatch(/^allow/)
  })

  it("adds, suspends, activates and removes an identity, never leaving the owner with an agent key only", async () => {
    const id = await init()
    const who = `--person ${id} --provider`
    expect((await run(`identity add ${who} agent-key --subject k1`)).code).toBe(0)
    expect((await run(`identity suspend ${who} telegram --subject 111`)).code).toBe(0)
    const refused = await run(`identity remove ${who} machine --subject local`)
    expect(refused).toMatchObject({ code: 1, asked: 0 })
    expect(refused.err).toMatch(/no active owner/)
    expect((await run(`identity activate ${who} telegram --subject 111`)).code).toBe(0)
    expect((await run(`identity remove ${who} machine --subject local`)).code).toBe(0)
    expect((await registry()).persons[0]!.identities.map(i => i.provider)).toEqual(["telegram", "agent-key"])
    expect((await run(`identity remove ${who} telegram --subject 111`)).err).toMatch(/no active owner/)
    expect((await run(`identity add ${who} machine --subject other`)).err).toMatch(/one subject only/)
  })

  it("names nothing that is not there", async () => {
    await init()
    expect((await run("remove bnd_none")).err).toMatch(/no binding/)
    expect((await run("identity suspend --person per_none --provider telegram --subject 1")).err).toMatch(/no person/)
  })
})

describe("persons, and speaking to an agent", () => {
  const addPerson = async (): Promise<string> => {
    const before = (await registry()).persons.map(p => p.id)
    expect((await run("person add --name Mathilde --provider telegram --subject 222")).code).toBe(0)
    return (await registry()).persons.filter(p => !before.includes(p.id))[0]!.id
  }

  it("adds a person held by the account given, and gives them nothing", async () => {
    await init()
    const id = await addPerson()
    const { persons, bindings } = await registry()
    const added = persons.find(p => p.id === id)!
    expect(added).toMatchObject({ name: "Mathilde", state: "active", created_by: persons[0]!.id })
    expect(added.identities.map(i => [i.provider, i.subject, i.state])).toEqual([["telegram", "222", "active"]])
    expect(bindings).toHaveLength(1)
    const again = await run("person add --name Again --provider telegram --subject 222")
    expect(again).toMatchObject({ code: 1, asked: 0 })
    expect(again.err).toMatch(/already held by person/)
  })

  it("says yes for one agent once the line is there, and no before and after", async () => {
    await init()
    const id = await addPerson()
    await run(`identity add --person ${id} --provider device --subject 222`)
    const ask = (provider: string, agent = "coach") => run(`ask --person ${id} --provider ${provider} --subject 222 --agent ${agent}`)
    expect((await ask("telegram")).out).toMatch(/^no \(no-line\)/)
    expect((await run(`speak grant --person ${id} --agent coach`)).code).toBe(0)
    for (const channel of ["telegram", "device"]) {
      const yes = await ask(channel)
      expect(yes).toMatchObject({ code: 0, asked: 0 })
      expect(yes.out).toMatch(/^yes \(allowed\)/)
    }
    expect((await ask("telegram", "nurse")).out).toMatch(/^no \(no-line\)/)
    const wrote = (await registry()).bindings.find(b => b.on === "host/agents/coach")!
    expect(wrote).toMatchObject({ who: `user://${id}`, role: null, permissions: ["agent.message.send"], effect: "allow", origin: "manual" })
    expect(acts().at(-1)).toBe("speak-grant")
    expect((await run(`speak revoke --person ${id} --agent coach`)).code).toBe(0)
    expect((await ask("telegram")).out).toMatch(/^no \(no-line\)/)
    expect(acts().at(-1)).toBe("speak-revoke")
  })

  it("shows the person, the agent and the right before asking, and writes nothing without a yes", async () => {
    await init()
    const id = await addPerson()
    const shown = await run(`speak grant --person ${id} --agent coach`, { answer: "y" })
    expect(shown).toMatchObject({ code: 1, asked: 1 })
    expect(shown.out).toContain(`person ${id} "Mathilde" may speak to agent coach: allow agent.message.send on host/agents/coach`)
    expect((await registry()).bindings).toHaveLength(1)
    const piped = await run(`speak grant --person ${id} --agent coach`, { interactive: () => false })
    expect(piped).toMatchObject({ code: 1, asked: 0 })
    expect(piped.err).toMatch(/needs a real terminal/)
  })

  it("answers nothing a line does not say, and never a name", async () => {
    await init()
    const id = await addPerson()
    expect((await run("speak grant --person per_nobody --agent coach")).err).toMatch(/no person "per_nobody" is on record/)
    expect((await run(`speak grant --person ${id} --agent ../coach`)).err).toMatch(/not an agent id/)
    expect((await run(`speak revoke --person ${id} --agent coach`)).err).toMatch(/nothing to take away/)
    // The owner of the host still reaches an agent with no line of their own.
    const owner = (await registry()).persons[0]!
    expect((await run(`ask --person ${owner.id} --provider telegram --subject 111 --agent coach`)).out).toMatch(/^yes \(allowed\)/)
  })

  it("answers about records it could not read, apart from a refusal", async () => {
    await init()
    unlinkSync(accessRegistryPath())
    const missing = await run("ask --person per_a --provider telegram --subject 111 --agent coach", { env: {}, interactive: () => false })
    expect(missing.code).toBe(1)
    expect(missing.out).toMatch(/^no \(records-missing\)/)
    expect(missing.out).toMatch(/the access records are missing/)
    const json = JSON.parse((await run("ask --person per_a --provider telegram --subject 111 --agent coach --json")).out)
    expect(json).toMatchObject({ allow: false, reason: "records-missing", records: "missing" })
  })
})

describe("withdraw", () => {
  const OTHERS = { approvals: { humanTelegramIds: ["111"] }, accounts: { phoneConnect: { telegramIds: ["111"] } } }

  it("takes the account out of the registry and the old list, and names the other settings without touching them", async () => {
    await init()
    oldList(["111"], OTHERS)
    const out = await run("withdraw --telegram-id 111")
    expect(out.code).toBe(0)
    expect(out.out).toContain("approvals.humanTelegramIds")
    expect(out.out).toContain("accounts.phoneConnect.telegramIds")
    expect((await registry()).persons[0]!.identities.map(i => i.provider)).toEqual(["machine"])
    // An emptied list stays: the old code reads it as nobody.
    expect(config().apps.ownerOpening).toEqual({ enabled: true, telegramIds: [], telegramBotIds: ["999"] })
    expect(config()).toMatchObject(OTHERS)
    expect(acts()).toEqual(["init", "withdraw"])
  })

  it("says so when the second write fails, and completes when run again", async () => {
    await init()
    oldList(["111", "333"])
    const out = await withConfigLock(configPath(), () => run("withdraw --telegram-id 111"))
    expect(out.code).toBe(1)
    expect(out.err).toMatch(/out of the access registry, but apps\.ownerOpening\.telegramIds could not be written/)
    expect((await registry()).persons[0]!.identities).toHaveLength(1)
    expect(config().apps.ownerOpening.telegramIds).toEqual(["111", "333"])
    expect((await run("withdraw --telegram-id 111")).code).toBe(0)
    expect(config().apps.ownerOpening.telegramIds).toEqual(["333"])
  }, 30_000)

  it("still clears the old list where no registry was ever written", async () => {
    oldList(["111"])
    expect((await run("withdraw --telegram-id 111")).code).toBe(0)
    expect(config().apps.ownerOpening.telegramIds).toEqual([])
    expect((await readAccessRegistry()).state).toBe("missing")
  })

  it.each<[string, () => void]>([
    ["lost", () => unlinkSync(accessRegistryPath())],
    ["corrupt", () => writeFileSync(accessRegistryPath(), "{")],
  ])("clears the old list and fails plainly on a registry that is %s", async (_name, damage) => {
    await init()
    oldList(["111"])
    damage()
    const out = await run("withdraw --telegram-id 111")
    expect(out.code).toBe(1)
    expect(out.err).toMatch(/may still hold the account/)
    expect(config().apps.ownerOpening.telegramIds).toEqual([])
    expect(out.err).not.toContain("changed meanwhile")
    expect((await run("withdraw --telegram-id 111")).code).toBe(1)
  })

  it("does nothing for an account nobody names", async () => {
    await init()
    expect(await run("withdraw --telegram-id 222")).toMatchObject({ code: 0, asked: 0 })
  })
})

describe("repair", () => {
  it("restores a current copy", async () => {
    await init()
    writeFileSync(accessRegistryPath(), "{")
    const out = await run("repair")
    expect(out.code).toBe(0)
    expect(out.out).toMatch(/invalid: the registry is not JSON[\s\S]*would be restored/)
    expect((await registry()).revision).toBe(1)
    expect(acts()).toEqual(["init", "repair-restore"])
  })

  it("says what a stale copy would bring back, and offers a new owner instead", async () => {
    await init()
    const stale = bytes()
    await run("withdraw --telegram-id 111")
    writeFileSync(join(home, "access", "registry.copy.json"), stale, { mode: 0o600 })
    writeFileSync(accessRegistryPath(), "{")
    const out = await run("repair --telegram-id 222")
    expect(out.code).toBe(0)
    expect(out.out).toMatch(/a withdrawn account would come back[\s\S]*withdraw per_/)
    expect((await registry()).persons[0]!.identities.map(i => i.subject)).toEqual(["local", "222"])
    expect(acts().at(-1)).toBe("repair-new-owner")
  })

  it("works with no record at all, and leaves a registry that reads alone", async () => {
    expect((await run("repair")).code).toBe(0)
    expect((await registry()).persons[0]!.identities.map(i => i.subject)).toEqual(["local"])
    expect((await run("repair")).err).toMatch(/nothing to repair/)
  })
})

/** Puts the registry's own content back under another layout or name, as an editor would. */
const byHand = (edit: (r: AccessRegistry) => unknown): void => writeFileSync(accessRegistryPath(), JSON.stringify(edit(JSON.parse(bytes()))))
const renamed = (): void => byHand(r => ({ ...r, persons: r.persons.map(p => ({ ...p, name: "Edited" })) }))
/** Answers `yes`, after `meanwhile` has happened under the person's feet. */
const after = (meanwhile: () => Promise<unknown> | unknown) => async (): Promise<string> => {
  await meanwhile()
  return "yes"
}
const deny = "deny --who public://all --on host/folders/a --role role://owner"

describe("a registry the journal did not write", () => {
  it("is warned about by show, and written only after its own confirmation", async () => {
    await init()
    renamed()
    expect((await run("show")).out).toMatch(/WARNING: .*changed by hand/)
    expect(JSON.parse((await run("show --json")).out).drift).toMatch(/changed by hand/)
    const before = bytes()
    const refused = await run(deny)
    expect(refused).toMatchObject({ code: 1, asked: 1 })
    expect(bytes()).toBe(before)
    const out = await run(deny, { ask: accepting })
    expect(out.code).toBe(0)
    expect((await run("show")).out).not.toContain("WARNING")
  })

  it("asks the same of withdraw", async () => {
    await init()
    renamed()
    expect((await run("withdraw --telegram-id 111")).code).toBe(1)
    expect((await run("withdraw --telegram-id 111", { ask: accepting })).code).toBe(0)
    expect((await registry()).persons[0]!.identities).toHaveLength(1)
  })
})

describe("what is written is what was shown", () => {
  it("for an ordinary change", async () => {
    await init()
    const out = await run(deny, { ask: after(renamed) })
    expect(out.err).toMatch(/changed meanwhile/)
    expect((await registry()).bindings).toHaveLength(1)
  })

  it("for withdraw, which still clears the old list", async () => {
    await init()
    oldList(["111"])
    const out = await run("withdraw --telegram-id 111", { ask: after(renamed) })
    expect(out.code).toBe(1)
    expect(out.err).toMatch(/changed meanwhile/)
    expect(config().apps.ownerOpening.telegramIds).toEqual([])
    expect((await registry()).persons[0]!.identities).toHaveLength(2)
  })

  it("for withdraw of an account that appears meanwhile", async () => {
    const id = await init()
    oldList(["222"])
    const add = `identity add --person ${id} --provider telegram --subject 222`
    const out = await run("withdraw --telegram-id 222", { ask: after(() => run(add)) })
    expect(out.code).toBe(1)
    expect(out.err).toMatch(/now holds the account/)
    expect(config().apps.ownerOpening.telegramIds).toEqual([])
  })

  it("for a repair that starts anew", async () => {
    await init()
    unlinkSync(accessJournalPath())
    writeFileSync(accessRegistryPath(), "{")
    const out = await run("repair", { ask: after(() => writeFileSync(accessRegistryCopyPath(), "{")) })
    expect(out.err).toMatch(/changed meanwhile/)
    expect(bytes()).toBe("{")
  })

  it("for repair", async () => {
    await init()
    writeFileSync(accessRegistryPath(), "{")
    const out = await run("repair", { ask: after(() => writeFileSync(accessRegistryCopyPath(), "{")) })
    expect(out.err).toMatch(/changed meanwhile/)
    expect(bytes()).toBe("{")
  })
})

describe("withdraw when the registry side fails", () => {
  const unchanged = /was not changed and may still hold the account/

  it("clears the old list when the journal cannot be written", async () => {
    await init()
    oldList(["111"])
    chmodSync(accessJournalPath(), 0o622)
    const out = await run("withdraw --telegram-id 111", { ask: accepting })
    expect(out.code).toBe(1)
    expect(out.err).toMatch(unchanged)
    expect(config().apps.ownerOpening.telegramIds).toEqual([])
  })

  it("clears the old list when the registry's lock is held", async () => {
    await init()
    oldList(["111"])
    const out = await withConfigLock(accessRegistryPath(), () => run("withdraw --telegram-id 111"))
    expect(out.code).toBe(1)
    expect(out.err).toMatch(unchanged)
    expect(config().apps.ownerOpening.telegramIds).toEqual([])
  }, 30_000)

  it("offers the old list alone when the account is the last owner's only way in", async () => {
    const id = await init()
    await run(`identity remove --person ${id} --provider machine --subject local`)
    oldList(["111"])
    const out = await run("withdraw --telegram-id 111")
    expect(out).toMatchObject({ code: 1, asked: 1 })
    expect(out.err).toContain(`identity add --person ${id} --provider machine --subject local`)
    expect(out.err).toMatch(unchanged)
    expect(config().apps.ownerOpening.telegramIds).toEqual([])
    expect((await registry()).persons[0]!.identities).toHaveLength(1)
  })

  it("says the old list is unknown when config.json cannot be read", async () => {
    await init()
    writeFileSync(configPath(), "{ not json")
    const out = await run("withdraw --telegram-id 111")
    expect(out.code).toBe(1)
    expect(out.err).toMatch(/is not known/)
    expect(out.out).not.toContain("- 111 in apps.ownerOpening.telegramIds")
  })
})

describe("repair", () => {
  it("restores records that keep every owner out, and says so", async () => {
    await init()
    byHand(r => {
      const all = { ...r.bindings[0]!, who: "public://all", effect: "deny" }
      return { ...r, bindings: [...r.bindings, { ...all, id: "bnd_one" }, { ...all, id: "bnd_two" }] }
    })
    await run("remove bnd_one", { ask: accepting })
    unlinkSync(accessRegistryPath())
    const out = await run("repair")
    expect(out.code).toBe(1)
    expect(out.out).toContain("NO OWNER CAN ENTER")
    expect(out.out).toContain("Written: revision")
    expect(out.err).toMatch(/does not get in with it yet: run `agentproto access repair` again/)
    expect((await registry()).bindings).toHaveLength(2)
  })

  it("gives this machine back to an owner of a registry that reads", async () => {
    const id = await init()
    await run(`identity remove --person ${id} --provider machine --subject local`)
    expect((await run("repair --name Eve")).err).toMatch(/takes no option/)
    const out = await run("repair")
    expect(out.code).toBe(0)
    expect(out.out).toMatch(new RegExp(`\\+ identity machine "local" of ${id}`))
    expect((await registry()).persons).toHaveLength(1)
    expect(acts().at(-1)).toBe("repair-machine")
    expect((await run("repair")).err).toMatch(/nothing to repair/)
  })

  it("adds an owner for this machine when none is left on record", async () => {
    await init()
    byHand(r => ({ ...r, bindings: [] }))
    const out = await run("repair", { ask: accepting })
    expect(out.err).toBe("")
    const { persons, bindings } = await registry()
    expect(persons.map(p => p.identities.map(i => i.provider))).toEqual([["telegram"], ["machine"]])
    expect(bindings).toMatchObject([{ who: `user://${persons[1]!.id}`, role: "role://owner", on: "host" }])
    expect(persons[1]!.identities[0]!.linked_by).toBe(persons[1]!.id)
  })

  it("says what it kept, and will not go on over a journal it cannot read", async () => {
    await init()
    writeFileSync(accessRegistryPath(), "{")
    chmodSync(accessJournalPath(), 0o622)
    const refused = await run("repair")
    expect(refused).toMatchObject({ code: 1, asked: 0 })
    expect(refused.err).toMatch(/writable by group or others/)
    chmodSync(accessJournalPath(), 0o600)
    unlinkSync(accessJournalPath())
    const out = await run("repair")
    expect(out.out.match(/^Kept: /gm)).toHaveLength(2)
  })
})

describe("what the person is told and may type", () => {
  it("that nothing proves an account added, and what it will hold", async () => {
    const id = await init()
    let before = ""
    let out = ""
    await run(`identity add --person ${id} --provider telegram --subject 222`, { out: t => void (out += t), ask: after(() => (before = out)) })
    expect(before).toMatch(/Nothing proves that the telegram account "222" belongs to "Ada"[\s\S]*allow role:\/\/owner/)
  })

  it("that the old list is untouched when a Telegram identity is suspended or removed", async () => {
    const id = await init()
    for (const verb of ["suspend", "remove"]) {
      const out = await run(`identity ${verb} --person ${id} --provider telegram --subject 111`)
      expect(out.out).toMatch(/is not changed: `agentproto access withdraw/)
    }
  })

  it("cuts a long name short", async () => {
    await run(`init --telegram-id 111 --name ${"n".repeat(500)}`)
    expect((await run("show")).out).toContain(`"${"n".repeat(80)}… (500 characters)"`)
  })

  it("names the person at the machine only while their identity is active", async () => {
    const id = await init()
    await run(`identity suspend --person ${id} --provider machine --subject local`)
    await run(deny)
    expect((await registry()).bindings.at(-1)?.given_by).toBe("system")
  })

  it.each(["show extra", "repair extra", "withdraw --telegram-id 111 extra", "explain extra", "init --telegram-id 111 extra"])("no extra argument: %s", async args => {
    expect(await run(args)).toMatchObject({ code: 2, asked: 0 })
  })

  it.each(["0111", "0", "-1"])("no Telegram number like %s", async id => {
    expect((await run(`init --telegram-id=${id}`)).code).toBe(2)
  })

  it("nothing at all, when the input ends at the prompt", async () => {
    const input = new PassThrough()
    const asked = askLine("? ", input, new PassThrough())
    input.end()
    expect(await asked).toBe("")
  })
})

/** One more journal line, as another act would leave it. */
const anotherAct = (): void =>
  writeFileSync(accessJournalPath(), `${JSON.stringify({ at: "2026-01-02T03:04:05Z", act: "other", ids: ["bnd_other"], from: 1, to: 2, via: "machine" })}\n`, { flag: "a" })

/** Answers both questions, after `meanwhile` happened while the person was reading the change. */
const lateYes = (meanwhile: () => void) => async (question: string): Promise<string> => {
  if (/Type "yes"/.test(question)) meanwhile()
  return accepting(question)
}

describe("going on from a file the journal did not write", () => {
  it("shows every record of the file and what may be undone, before the phrase", async () => {
    await init()
    renamed()
    let before = ""
    let out = ""
    await run(deny, { out: t => void (out += t), ask: async () => ((before ||= out), "no") })
    expect(before).toMatch(/holds:\n {2}person .*\n {2}identity machine .*\n {2}identity telegram .*\n {2}binding /)
    expect(before).toMatch(/may undo the journal's last act \(revision 1: init /)
  })

  it.each([deny, "withdraw --telegram-id 111"])("`%s` writes nothing when the journal moved after the phrase", async args => {
    await init()
    renamed()
    const before = bytes()
    const out = await run(args, { ask: lateYes(anotherAct) })
    expect(out.code).toBe(1)
    expect(out.err).toMatch(/changed meanwhile/)
    expect(bytes()).toBe(before)
  })

  it.each([deny, "withdraw --telegram-id 111"])("`%s` writes nothing over a drift that appeared after the change was shown", async args => {
    await init()
    const before = bytes()
    const out = await run(args, { ask: lateYes(anotherAct) })
    expect(out.code).toBe(1)
    expect(bytes()).toBe(before)
  })

  it.each([deny, "withdraw --telegram-id 111"])("`%s` asks nothing over a journal it cannot read", async args => {
    await init()
    chmodSync(accessJournalPath(), 0o622)
    const out = await run(args)
    expect(out).toMatchObject({ code: 1, asked: 0 })
    expect(out.err).toMatch(/writable by group or others/)
  })
})

describe("repair of a machine that is kept out", () => {
  const noMachine = async (): Promise<string> => {
    const id = await init()
    await run(`identity remove --person ${id} --provider machine --subject local`)
    return id
  }

  it("refuses when a deny would still keep it out, and names it", async () => {
    await noMachine()
    byHand(r => ({ ...r, bindings: [...r.bindings, { ...r.bindings[0]!, id: "bnd_wall", who: "public://all", effect: "deny", when: { channel: ["machine"] } }] }))
    const before = bytes()
    const out = await run("repair", { ask: accepting })
    expect(out).toMatchObject({ code: 1, asked: 0 })
    expect(out.err).toMatch(/would still not get in.*binding bnd_wall.*access remove/s)
    expect(bytes()).toBe(before)
  })

  it("gives the machine to an owner for whom it works, never to a suspended one", async () => {
    const id = await noMachine()
    byHand(r => {
      const [ada] = r.persons
      const binding = r.bindings[0]!
      const gone = { ...ada!, id: "per_gone", state: "disabled" as const, identities: [] }
      const stopped = { ...ada!, id: "per_stopped", identities: [] }
      const also = (person: string) => ({ ...binding, id: `bnd_${person}`, who: `user://${person}` })
      return {
        ...r,
        // Only the first person's identities may be linked by `system`.
        persons: [gone, stopped, { ...ada!, identities: ada!.identities.map(i => ({ ...i, linked_by: ada!.id })) }],
        bindings: [also("per_gone"), also("per_stopped"), binding, { ...also("per_stopped"), id: "bnd_no", effect: "deny" as const }],
      }
    })
    const out = await run("repair", { ask: accepting })
    expect(out.err).toBe("")
    expect(out.code).toBe(0)
    const holder = (await registry()).persons.find(p => p.identities.some(i => i.provider === "machine"))
    expect(holder?.id).toBe(id)
  })

  it("prints the whole registry it would leave, bindings that are kept included", async () => {
    await noMachine()
    byHand(r => ({ ...r, bindings: [...r.bindings, { ...r.bindings[0]!, id: "bnd_until", until: "2099-01-01T00:00:00Z" }] }))
    const out = await run("repair", { ask: accepting })
    expect(out.out).toMatch(/would then hold:[^]*binding bnd_until: .* until 2099/)
  })
})

describe("what withdraw leaves is named", () => {
  it("names a lost registry too when the old list cannot be written", async () => {
    await init()
    oldList(["111"])
    unlinkSync(accessRegistryPath())
    const out = await run("withdraw --telegram-id 111", { ask: async () => (writeFileSync(configPath(), "{ no"), "yes") })
    expect(out.code).toBe(1)
    expect(out.err).toMatch(/could not be written/)
    expect(out.err).toMatch(/may still hold the account/)
  })

  it("says so when the registry breaks while only the old list is being cleared", async () => {
    await init()
    oldList(["222"])
    const out = await run("withdraw --telegram-id 222", { ask: async () => (writeFileSync(accessRegistryPath(), "{"), "yes") })
    expect(out.code).toBe(1)
    expect(out.err).toMatch(/changed meanwhile.*cannot be used/)
    expect(config().apps.ownerOpening.telegramIds).toEqual([])
  })

  it("names the deny when it is why the account is the last way in", async () => {
    const id = await init()
    byHand(r => ({ ...r, bindings: [...r.bindings, { ...r.bindings[0]!, id: "bnd_wall", who: `user://${id}`, effect: "deny", when: { channel: ["machine"] } }] }))
    const out = await run("withdraw --telegram-id 111", { ask: accepting })
    expect(out.code).toBe(1)
    expect(out.err).toMatch(/a deny stops them: binding bnd_wall/)
  })

  it("exits 1 for an account nothing names when config.json cannot be read", async () => {
    await init()
    writeFileSync(configPath(), "{ not json")
    expect((await run("withdraw --telegram-id 999")).code).toBe(1)
  })
})

describe("what is read before a yes", () => {
  it("writes out blank braille, tag characters and combining marks", async () => {
    const out = await run("init --telegram-id 111 --name A\u2800\u{e0041}e\u0301")
    expect(out.out).toContain("A\\u2800\\udb40\\udc41e\\u0301")
    expect((await run("show --json")).out).toContain("\\u0301")
  })

  it("drops what was typed before it was asked", async () => {
    const input = new PassThrough()
    input.write("yes\n")
    await discardTyped(input, 10)
    const asked = askLine("? ", input, new PassThrough())
    input.write("no\n")
    expect(await asked).toBe("no")
  })
})

/** A second owner, with the identities given. */
const secondOwner = (r: AccessRegistry, identities: AccessRegistry["persons"][number]["identities"]): AccessRegistry => ({
  ...r,
  persons: [...r.persons, { ...r.persons[0]!, id: "per_bob", name: "Bob", identities }],
  bindings: [...r.bindings, { ...r.bindings[0]!, id: "bnd_bob", who: "user://per_bob" }],
})
const denying = (r: AccessRegistry, id: string, who: string, channel: string): AccessRegistry => ({
  ...r,
  bindings: [...r.bindings, { ...r.bindings[0]!, id, who, effect: "deny", when: { channel: [channel] } }],
})

describe("every list of the registry is shown", () => {
  it("prints roles, groups, agents and the reader's warnings before the phrase", async () => {
    await init()
    byHand(r => ({
      ...r,
      roles: [{ id: "role://cook", title: "Cook", source: "custom", defined_on: "host", permissions: ["app.data.read"] }],
      groups: [{ id: "group://friends", defined_on: "host", members: ["user://per_x"], open: false }],
      agents: [{ id: "session://s1", serves: null, started_by: "user://per_x" }],
      bindings: [...r.bindings, { ...r.bindings[0]!, id: "bnd_odd", who: "public://all", on: "host/folders/b", effect: "deny", when: { weather: "rain" } }],
    }))
    let out = ""
    let before = ""
    await run(deny, { out: t => void (out += t), ask: async () => ((before ||= out), "no") })
    expect(before).toContain('role role://cook "Cook" (custom) on host: app.data.read')
    expect(before).toContain("group group://friends on host, closed: user://per_x")
    expect(before).toContain("agent session://s1: serves nobody, started by user://per_x")
    expect(before).toMatch(/warnings:\n {2}binding bnd_odd: when \(unknown key\) not evaluated; deny .*applies whatever its conditions/)
  })
})

describe("what to do about the last way in", () => {
  const machine = `--provider machine --subject local`
  const withdraw = () => run("withdraw --telegram-id 111", { ask: accepting })

  it("asks to activate a suspended machine identity", async () => {
    const id = await init()
    await run(`identity suspend --person ${id} ${machine}`)
    const out = await withdraw()
    expect(out.code).toBe(1)
    expect(out.err).toContain(`identity activate --person ${id} ${machine}`)
    expect(out.err).not.toContain("identity add")
  })

  it("sends to repair when another person holds the machine", async () => {
    const id = await init()
    await run(`identity remove --person ${id} ${machine}`)
    byHand(r => ({
      ...r,
      persons: [...r.persons, { ...r.persons[0]!, id: "per_guest", identities: [{ ...r.persons[0]!.identities[0]!, provider: "machine", subject: "local", linked_by: id }] }],
    }))
    const out = await withdraw()
    expect(out.err).toContain("Run `agentproto access repair` first")
    expect(out.err).not.toContain("identity add")
  })

  it("names the denies owner by owner, not the machine, when each of several owners is stopped", async () => {
    const id = await init()
    byHand(r => {
      const bob = secondOwner(r, [{ ...r.persons[0]!.identities[1]!, subject: "222", linked_by: "per_bob" }])
      return denying(denying(bob, "bnd_ada", `user://${id}`, "machine"), "bnd_bobs", "user://per_bob", "telegram")
    })
    const out = await withdraw()
    expect(out.err).toContain(`for ${id}: binding bnd_ada`)
    expect(out.err).toContain("for per_bob: binding bnd_bobs")
    expect(out.err).toContain("One owner is enough")
    expect(out.err).not.toContain("identity add")
  })

  it("names the deny that would stand in the way of the machine identity to be added", async () => {
    const id = await init()
    await run(`identity remove --person ${id} ${machine}`)
    byHand(r => denying(r, "bnd_wall", "public://all", "machine"))
    const out = await withdraw()
    expect(out.err).toMatch(/a deny stops them: binding bnd_wall.*then add this machine's identity/)
  })

  it("names no deny that is not what keeps the owner out", async () => {
    const id = await init()
    await run(`identity remove --person ${id} ${machine}`)
    byHand(r => ({ ...r, bindings: [...r.bindings, { ...r.bindings[0]!, id: "bnd_other", who: "public://all", on: "host/folders/a", effect: "deny" }] }))
    const out = await withdraw()
    expect(out.err).toContain("identity add")
    expect(out.err).not.toContain("bnd_other")
  })

  it("names the denies per owner in repair and asks to lift those of one only", async () => {
    const id = await init()
    await run(`identity remove --person ${id} ${machine}`)
    byHand(r => denying(denying(secondOwner(r, []), "bnd_ada", `user://${id}`, "machine"), "bnd_bobs", "user://per_bob", "machine"))
    const out = await run("repair", { ask: accepting })
    expect(out).toMatchObject({ code: 1, asked: 0 })
    expect(out.err).toContain(`for ${id}: binding bnd_ada`)
    expect(out.err).toContain("for per_bob: binding bnd_bobs")
    expect(out.err).toContain("lift what is named for one of them only")
    expect(out.err).not.toContain("Lift them")
  })

  it("adds a new owner when the only one on record is disabled", async () => {
    await init()
    byHand(r => ({ ...r, persons: r.persons.map(p => ({ ...p, state: "disabled" })) }))
    const out = await run("repair", { ask: accepting })
    expect(out.err).toBe("")
    expect((await registry()).persons).toHaveLength(2)
  })
})

describe("what withdraw finds elsewhere", () => {
  const takenOut = (): void => byHand(r => ({ ...r, persons: r.persons.map(p => ({ ...p, identities: p.identities.filter(i => i.provider !== "telegram") })) }))

  it("says that the copy still holds an account taken out of the file by hand", async () => {
    await init()
    takenOut()
    const out = await run("withdraw --telegram-id 111")
    expect(out).toMatchObject({ code: 1, asked: 0 })
    expect(out.err).toMatch(/copy `agentproto access repair` would restore still does/)
    oldList(["111"])
    const listed = await run("withdraw --telegram-id 111")
    expect(listed.code).toBe(1)
    expect(listed.err).toMatch(/would restore still does/)
    expect(config().apps.ownerOpening.telegramIds).toEqual([])
    expect((await run(deny, { ask: accepting })).code).toBe(0)
    expect((await run("withdraw --telegram-id 111")).code).toBe(0)
  })

  it("says so when the registry disappears while only the old list is being cleared", async () => {
    await init()
    oldList(["222"])
    const out = await run("withdraw --telegram-id 222", { ask: async () => (unlinkSync(accessRegistryPath()), "yes") })
    expect(out.code).toBe(1)
    expect(out.err).toMatch(/changed meanwhile/)
  })
})

describe("characters that do not show", () => {
  it("writes out other spaces, format and ignorable characters", async () => {
    await run("init --telegram-id 111 --name A\u00a0B\u1680C\u{1d173}D\u{e01ef}")
    const out = (await run("show")).out
    expect(out).toContain("A\\u00a0B\\u1680C\\ud834\\udd73D\\udb40\\uddef")
  })

  it("keeps the letters of other scripts, and writes out their joiners and marks", async () => {
    // Persian with a zero-width non-joiner, then Hindi with vowel signs.
    await run("init --telegram-id 111 --name \u0645\u06cc\u200c\u0631")
    expect((await run("show")).out).toContain("\u0645\u06cc\\u200c\u0631")
    byHand(r => ({ ...r, persons: r.persons.map(p => ({ ...p, name: "\u0939\u093f\u0928\u094d\u0926\u0940" })) }))
    expect((await run("show")).out).toContain("\u0939\\u093f\u0928\\u094d\u0926\\u0940")
  })

  it("does so in explain --json and in the text of an error", async () => {
    await init()
    const explained = await run("explain --identity telegram:e\u0301 --permission app.data.read --resource host --json")
    expect(explained.out).toContain("e\\u0301")
    const refused = await run("remove e\u0301")
    expect(refused.err).toContain("e\\u0301")
  })
})

describe("the question asked at the terminal", () => {
  /** Runs `init` with the command's own `ask`, on an input of our own. */
  async function typed(drive: (input: PassThrough, printed: () => string) => void) {
    const input = new PassThrough()
    let printed = ""
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!
    Object.defineProperty(process, "stdin", { configurable: true, get: () => input })
    const write = vi.spyOn(process.stdout, "write").mockImplementation(chunk => ((printed += String(chunk)), true))
    try {
      drive(input, () => printed)
      let err = ""
      const code = await runAccess(["init", "--telegram-id", "111"], { env: {}, interactive: () => true, out: () => {}, err: t => void (err += t) })
      return { code, err, printed }
    } finally {
      write.mockRestore()
      Object.defineProperty(process, "stdin", stdin)
    }
  }
  const atDiscard = (input: PassThrough, act: () => void): void => {
    input.once("newListener", event => event === "data" && setImmediate(act))
  }

  it("takes no yes typed before it was asked", async () => {
    const out = await typed((input, printed) => {
      input.write("yes\n")
      const look = setInterval(() => {
        if (!printed().includes('Type "yes"')) return
        clearInterval(look)
        input.end()
      }, 10)
    })
    expect(out.code).toBe(1)
    expect((await readAccessRegistry()).state).toBe("missing")
  })

  it.each<[string, (input: PassThrough) => void]>([
    ["Ctrl-C", input => void input.write("\u0003")],
    ["Ctrl-D", input => void input.write("\u0004")],
    ["the end of the input", input => void input.end()],
  ])("ends on %s before the question, with nothing written", async (_name, act) => {
    const out = await typed(input => atDiscard(input, () => act(input)))
    expect(out.code).toBe(1)
    expect(out.err).toMatch(/nothing was changed/)
    expect(out.printed).not.toContain('Type "yes"')
    expect((await readAccessRegistry()).state).toBe("missing")
  })

  it("does not wait on an input that has already ended", async () => {
    const input = new PassThrough()
    input.resume()
    input.end()
    await new Promise(resolve => input.once("end", resolve))
    expect(await discardTyped(input, 10)).toBe(false)
  })
})
