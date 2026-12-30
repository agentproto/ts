import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { accessJournalPath, accessRegistryPath, readAccessRegistry, type AccessRegistry } from "@agentproto/runtime/access"
import { withConfigLock } from "@agentproto/runtime/config"
import { ensureOperatorCredentialFile } from "@agentproto/runtime/operator-credential"

import { runAccess, type AccessDeps } from "../access.js"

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

const WRITING = [
  "init --telegram-id 111",
  "bind --who public://all --on host --role role://owner",
  "deny --who public://all --on host/folders/a --role role://owner",
  "remove bnd_x",
  "identity add --person per_x --provider telegram --subject 222",
  "identity remove --person per_x --provider telegram --subject 222",
  "identity suspend --person per_x --provider telegram --subject 222",
  "identity activate --person per_x --provider telegram --subject 222",
  "withdraw --telegram-id 111",
  "repair",
]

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
    expect(shown.out).toContain("identity telegram 111")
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
    expect((await run("remove bnd_all")).code).toBe(0)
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
    expect((await registry()).revision).toBe(2)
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
