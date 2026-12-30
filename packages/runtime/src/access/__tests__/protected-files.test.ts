import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { homedir } from "node:os"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ProtectedPathError, SECRETS, protectedPathSpellings, refuseProtectedPath, refuseSecretRead } from "../protected-files.js"

let previousHome: string | undefined
let root: string
let home: string

beforeEach(() => {
  previousHome = process.env.AGENTPROTO_HOME
  root = mkdtempSync(join(tmpdir(), "protected-"))
  home = join(root, "home", "state")
  mkdirSync(join(home, "access"), { recursive: true })
  mkdirSync(join(home, "logs"))
  mkdirSync(join(root, "work"))
  writeFileSync(join(home, "config.json"), "{}")
  writeFileSync(join(home, "access", "registry.json"), "{}")
  process.env.AGENTPROTO_HOME = home
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = previousHome
  rmSync(root, { recursive: true, force: true })
})

const refused = (path: string, subtree = false): boolean => {
  try {
    refuseProtectedPath(path, { subtree })
    return false
  } catch (err) {
    if (err instanceof ProtectedPathError) return true
    throw err
  }
}

/** A link at `<root>/work/<name>` pointing to `target`. */
const link = (name: string, target: string): string => {
  const path = join(root, "work", name)
  symlinkSync(target, path)
  return path
}

describe("the protected files", () => {
  it.each(["access", "access/registry.json", "access/new/deeper/file", "config.json", "config.json.lock", "logs/access-audit.jsonl"])(
    "refuses %s",
    path => {
      expect(refused(join(home, path))).toBe(true)
    },
  )

  it.each(["inbound-endpoints.json.approval-migration", "inbound-endpoints.json.approval-migration.damaged-fixture"])(
    "protects the approval webhook state at %s",
    path => {
      const file = join(home, path)
      writeFileSync(file, "fixture")
      expect(refused(file)).toBe(true)
      expect(unreadable(file)).toBe(true)
      const alias = join(root, "work", "state-hard-link")
      linkSync(file, alias)
      expect(refused(alias)).toBe(true)
      expect(unreadable(alias)).toBe(true)
    },
  )

  it.each(["new-file", "new-folder/x", "sessions.json", "config.json.bak", "accessories/a", "logs/other.log", "apps.json", "apps/x/src/a.ts"])(
    "refuses %s, which nothing names as open",
    path => {
      expect(refused(join(home, path))).toBe(true)
    },
  )

  it.each(["app-data/x/config.json", "app-state/x/a", "runs/r/out.md", "worktrees/t/a", "apps/x/data/a", "apps/x/data.migrated-1/a", "apps/x/data.rolled-back-1/a"])(
    "leaves %s open to write",
    path => {
      expect(refused(join(home, path))).toBe(false)
      expect(unreadable(join(home, path))).toBe(false)
    },
  )

  it.each(["workspaces/w/a", "apps/x/sub/data/a", "apps/x/data.bak/a", "apps/x/data.migrated-/a", "runs/r/journal.json", "app-state/x/events.jsonl"])(
    "refuses to write %s",
    path => {
      expect(refused(join(home, path))).toBe(true)
    },
  )

  it("keeps a run's journal where it is: not removed or moved with what holds it", () => {
    mkdirSync(join(home, "runs", "done"), { recursive: true })
    mkdirSync(join(home, "runs", "empty"))
    writeFileSync(join(home, "runs", "done", "journal.json"), "[]")
    expect(refused(join(home, "runs", "done"), true)).toBe(true)
    expect(refused(join(home, "runs"), true)).toBe(true)
    expect(refused(join(home, "runs", "empty"), true)).toBe(false)
    expect(refused(link("journal", join(home, "runs", "done", "journal.json")))).toBe(true)
  })

  it("leaves an app's ledger to the ledger itself, at its own place only", () => {
    const own = (path: string): boolean => {
      try {
        refuseProtectedPath(path, { ownLedger: true })
        return false
      } catch (err) {
        if (err instanceof ProtectedPathError) return true
        throw err
      }
    }
    mkdirSync(join(home, "app-state", "a"), { recursive: true })
    mkdirSync(join(home, "app-state", "b"))
    expect(own(join(home, "app-state", "a", "events.jsonl"))).toBe(false)
    expect(own(join(home, "config.json"))).toBe(true)
    symlinkSync(join(home, "app-state", "b", "events.jsonl"), join(home, "app-state", "a", "events.jsonl"))
    expect(own(join(home, "app-state", "a", "events.jsonl"))).toBe(true)
    // The folder of a ledger is removed or moved with it: that is not rewriting it.
    expect(refused(join(home, "app-state", "b"), true)).toBe(false)
  })

  it("covers the default home too, when the daemon's home is another", () => {
    for (const path of ["config.json", "a-new-file", "keys/k"]) {
      expect(refused(join(homedir(), ".agentproto", path)), path).toBe(true)
    }
    expect(unreadable(join(homedir(), ".agentproto", "keys", "k"))).toBe(true)
  })

  it("judges a path by the innermost home it lies in", () => {
    const inner = join(homedir(), ".agentproto", "worktrees", "t", "state")
    process.env.AGENTPROTO_HOME = inner
    expect(refused(join(inner, "a-new-file"))).toBe(true)
    expect(unreadable(join(inner, "an-unknown-folder", "a"))).toBe(true)
    expect(refused(join(inner, "app-data", "a"))).toBe(false)
  })

  it("closes what a link in a home would make, before it exists", () => {
    const later = join(root, "work", "later")
    symlinkSync(later, join(home, "local.env"))
    expect(refused(later)).toBe(true)
    expect(unreadable(later)).toBe(true)
  })

  it("is not broken by a link of a home that loops, and opens nothing through it", () => {
    symlinkSync(join(home, "loop"), join(home, "loop"))
    symlinkSync(join(home, "keys"), join(home, "keys"))
    expect(refused(join(root, "work", "note"))).toBe(false)
    expect(unreadable(join(root, "work", "note"))).toBe(false)
    expect(() => protectedPathSpellings()).not.toThrow()
    expect(() => refuseSecretRead(join(home, "loop", "x"))).toThrow(/no tool reads or copies it/)
    expect(() => refuseSecretRead(join(home, "keys"))).toThrow(/no tool reads or copies it/)
    expect(() => refuseProtectedPath(join(home, "loop", "x"))).toThrow(/no tool writes there/)
  })

  it("refuses every file the writer of the registry leaves, what repair put aside included", () => {
    mkdirSync(join(home, "access.broken-abc123"))
    for (const path of [
      "access/registry.copy.json",
      "access/registry.json.lock",
      "access/registry.broken-2026-01-01T00-00-00.000Z-abc123.json",
      "access/registry.copy-replaced-2026-01-01T00-00-00.000Z-abc123.json",
      "access.broken-abc123",
      "access.broken-abc123/registry.json",
    ]) {
      expect(refused(join(home, path))).toBe(true)
    }
  })

  // Windows has no such mode, and root lists any folder.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("refuses what repair put aside in a home it cannot list", () => {
    mkdirSync(join(home, "access.broken-abc123"))
    chmodSync(home, 0o300)
    try {
      expect(refused(join(home, "access.broken-abc123"))).toBe(true)
      expect(refused(join(home, "access.broken-abc123", "registry.json"))).toBe(true)
      expect(refused(join(home, "app-data", "note"))).toBe(false)
    } finally {
      chmodSync(home, 0o700)
    }
  })

  it("spells a home reached through a link by the link too", () => {
    const shortcut = link("shortcut", home)
    process.env.AGENTPROTO_HOME = shortcut
    // The temp folder may itself be behind a link: the followed one is spelled under its real parent.
    expect(protectedPathSpellings().some(path => path.endsWith("/work/shortcut"))).toBe(true)
  })

  it("closes what a link moved aside leads to, like any linked entry no one names", () => {
    symlinkSync(join(root, "work"), join(home, "access.broken-abc123"))
    expect(refused(join(root, "work", "note"))).toBe(true)
  })

  it("refuses to remove or move a folder that holds a link on the way to them", () => {
    const holder = join(root, "work", "holder")
    mkdirSync(holder)
    symlinkSync(home, join(holder, "state-link"))
    process.env.AGENTPROTO_HOME = join(holder, "state-link")
    for (const path of [holder, join(holder, "state-link"), join(root, "work")]) expect(refused(path, true)).toBe(true)
    expect(refused(join(holder, "note"), true)).toBe(false)
    expect(refused(holder)).toBe(false)
  })

  it("refuses them before they exist", () => {
    rmSync(join(home, "access"), { recursive: true })
    rmSync(join(home, "config.json"))
    rmSync(join(home, "logs"), { recursive: true })
    for (const path of ["access", "access/registry.json", "config.json", "logs/access-audit.jsonl"]) expect(refused(join(home, path))).toBe(true)
  })

  it("follows links to a folder, to a file, and to nothing yet", () => {
    expect(refused(join(link("to-home", home), "config.json"))).toBe(true)
    expect(refused(join(link("to-access", join(home, "access")), "x"))).toBe(true)
    expect(refused(link("to-config", join(home, "config.json")))).toBe(true)
    rmSync(join(home, "config.json"))
    expect(refused(link("dangling", join(home, "config.json")))).toBe(true)
    expect(refused(link("relative", "../home/state/config.json.lock"))).toBe(true)
  })

  it("follows a link that is itself in the path of the home", () => {
    process.env.AGENTPROTO_HOME = link("home-alias", home)
    expect(refused(join(home, "config.json"))).toBe(true)
  })

  it("applies `..` both on the text and after the link before it", () => {
    expect(refused(`${root}/work/../home/state/config.json`)).toBe(true)
    // `deep` leads inside access, so `deep/..` is access for the system, and `work` for the text.
    mkdirSync(join(home, "access", "inner"))
    link("deep", join(home, "access", "inner"))
    expect(refused(`${root}/work/deep/../x`)).toBe(true)
    // `out` leads away from the home, so only the text reading of `out/..` is the home.
    symlinkSync(join(root, "work"), join(home, "out"))
    expect(refused(`${home}/out/../config.json`)).toBe(true)
  })

  it("ignores the case of a name, as the usual disks do", () => {
    expect(refused(join(home, "Config.JSON"))).toBe(true)
    expect(refused(join(home, "ACCESS", "registry.json"))).toBe(true)
    rmSync(join(home, "access"), { recursive: true })
    expect(refused(join(home, "Access", "registry.json"))).toBe(true)
  })

  it("knows a hard link to a protected file", () => {
    const other = join(root, "work", "innocent")
    linkSync(join(home, "config.json"), other)
    expect(refused(other)).toBe(true)
  })

  it("refuses to remove or move a folder that contains them, not to write beside them", () => {
    for (const folder of [home, dirname(home), root, join(home, "logs"), link("up", dirname(home))]) {
      expect(refused(folder, true), basename(folder)).toBe(true)
    }
    expect(refused(home)).toBe(false)
    expect(refused(join(root, "work"), true)).toBe(false)
    expect(readdirSync(home)).toContain("config.json")
  })

  it("refuses a link that loops", () => {
    link("loop", join(root, "work", "loop"))
    expect(refused(join(root, "work", "loop", "x"))).toBe(true)
  })
})

const unreadable = (path: string, subtree = false): boolean => {
  try {
    refuseSecretRead(path, { subtree })
    return false
  } catch (err) {
    if (err instanceof ProtectedPathError) return true
    throw err
  }
}

describe("the secrets", () => {
  it.each(["config.json", "operator-credential", "keys/app_link_hmac", "daemons/x.json", "adapter-config/sess_x/mcp.json", "pairings.json", "tunnel-creds/x.json"])(
    "%s is neither read nor written",
    path => {
      mkdirSync(join(home, "tunnel-creds"), { recursive: true })
      expect(unreadable(join(home, path))).toBe(true)
      expect(refused(join(home, path))).toBe(true)
    },
  )

  it.each([
    "new-file",
    "config.json.bak-x",
    "config.json.avant-1",
    "sentinels.json.tmp.1.2",
    "providers.json.bak",
    "local.env",
    "backups/config.json",
    "upgrade-backup-2026/a",
    "chrome-profile-2/Cookies",
    "camofox-profiles-old/a",
    "keys-old/key",
    "old-creds-copy/a",
  ])("%s is not read either, known or not", path => {
    expect(unreadable(join(home, path))).toBe(true)
  })

  it.each([
    "agents",
    "app-data",
    "app-state",
    "apps",
    "branch-gc",
    "installed-releases",
    "packs",
    "plans",
    "reports",
    "review-packs",
    "reviews",
    "roles",
    "runs",
    "scratch",
    "skills",
    "user-skills",
    "workflow-runs",
    "workflows",
    "worktrees",
  ])("%s is read", folder => {
    expect(unreadable(join(home, folder, "a"))).toBe(false)
  })

  it.each([
    "an-unknown-folder/a",
    "sessions/a.jsonl",
    "conversations/c",
    "logs/daemon.log",
    "workspaces/w/sessions.json",
    "tools/t/TOOL.md",
    "drivers/d/DRIVER.md",
    "memory/m",
    "access/registry.json",
    "owner-opening/a",
  ])("%s is not read: nothing names its folder as open", path => {
    expect(unreadable(join(home, path))).toBe(true)
  })

  it("closes an unknown folder and an unknown file alike", () => {
    mkdirSync(join(home, "something"))
    writeFileSync(join(home, "other"), "")
    expect(unreadable(join(home, "something"))).toBe(true)
    expect(unreadable(join(home, "other"))).toBe(true)
  })

  it("closes every named secret, also reached through a link that left the home", () => {
    for (const [n, name] of SECRETS.entries()) {
      expect(unreadable(join(home, name)), name).toBe(true)
      expect(refused(join(home, name)), name).toBe(true)
      // The same name, moved out of the home with a link left behind.
      const moved = join(root, "work", `moved-${n}`)
      mkdirSync(dirname(join(home, name)), { recursive: true })
      rmSync(join(home, name), { recursive: true, force: true })
      symlinkSync(moved, join(home, name))
      expect(unreadable(moved), name).toBe(true)
    }
  })

  it("a file the home links to is closed where it really is", () => {
    const real = join(root, "work", "dotfile")
    writeFileSync(real, "x")
    symlinkSync(real, join(home, "local.env"))
    expect(unreadable(real)).toBe(true)
    expect(refused(real)).toBe(true)
  })

  it("does not spell the worktrees of a home for gc to hold, whatever else the home holds", () => {
    const worktree = join(home, "worktrees", "t")
    mkdirSync(worktree, { recursive: true })
    for (let i = 0; i < 50; i++) writeFileSync(join(home, `config.json.bak-${i}`), "")
    const spellings = protectedPathSpellings()
    expect(spellings.filter(path => path.includes(`${join("state", "worktrees")}`))).toEqual([])
    expect(spellings.filter(path => path.includes("config.json.bak-"))).toEqual([])
  })

  it.each(["apps.json", "workspaces.json", "cron-jobs.json"])("%s is read but not written", path => {
    expect(unreadable(join(home, path))).toBe(false)
    expect(refused(join(home, path))).toBe(true)
  })

  it("are found through a link, and in a folder that is read whole", () => {
    expect(unreadable(link("shortcut", join(home, "config.json")))).toBe(true)
    expect(unreadable(root)).toBe(false)
    expect(unreadable(root, true)).toBe(true)
    expect(unreadable(join(root, "work"), true)).toBe(false)
  })
})

describe("a folder a home links elsewhere", () => {
  /** `<home>/<name>` as a link to a folder outside the home. Returns both ways to it. */
  const linked = (name: string): string[] => {
    const target = join(root, "disk", name)
    mkdirSync(target, { recursive: true })
    rmSync(join(home, name), { recursive: true, force: true })
    symlinkSync(target, join(home, name))
    return [join(home, name), target]
  }
  const verdict = (path: string) => ({ read: !unreadable(path), write: !refused(path) })

  it.each(["worktrees", "runs", "app-data", "app-state", "apps", "scratch", "agents", "sessions", "workspaces", "an-unknown-folder"])(
    "judges %s as the plain folder of that name, by either way",
    name => {
      const plain = [`${name}/a`, `${name}/x/data/a`].map(path => verdict(join(home, path)))
      for (const way of linked(name)) expect([verdict(join(way, "a")), verdict(join(way, "x", "data", "a"))]).toEqual(plain)
      // Nothing beside the target closes.
      expect(verdict(join(root, "disk", "beside"))).toEqual({ read: true, write: true })
    },
  )

  it.each(["sessions", "workspaces"])("does not take whole a folder that holds where a linked %s leads", name => {
    linked(name)
    const parent = join(root, "disk")
    expect(refused(parent, true)).toBe(true)
    expect(unreadable(parent, true)).toBe(true)
    expect(refused(parent)).toBe(false)
  })

  it("leaves both homes open when one links to the other", () => {
    const before = process.env.HOME
    process.env.HOME = join(root, "user")
    try {
      mkdirSync(join(root, "user", ".agentproto"), { recursive: true })
      symlinkSync(home, join(root, "user", ".agentproto", "other"))
      for (const name of ["app-data", "worktrees"]) expect(verdict(join(home, name, "a"))).toEqual({ read: true, write: true })
      expect(refused(join(home, "worktrees"), true)).toBe(false)
    } finally {
      if (before === undefined) delete process.env.HOME
      else process.env.HOME = before
    }
  })

  it.each([
    ["WorkSpaces", { read: false, write: false }],
    ["WorkTrees", { read: true, write: true }],
  ])("judges a link named %s whatever its case", (name, expected) => {
    for (const way of linked(name)) expect(verdict(join(way, "a"))).toEqual(expected)
  })

  it("keeps the rules below runs and app-state", () => {
    for (const way of linked("runs")) {
      mkdirSync(join(way, "done"), { recursive: true })
      writeFileSync(join(way, "done", "journal.json"), "[]")
      expect(refused(join(way, "done", "journal.json"))).toBe(true)
      expect(refused(join(way, "done"), true)).toBe(true)
    }
    for (const way of linked("app-state")) expect(refused(join(way, "a", "events.jsonl"))).toBe(true)
  })

  it("closes what two links name differently, when either verdict is closed", () => {
    const [, target] = linked("worktrees")
    symlinkSync(target!, join(home, "sessions"))
    for (const way of [join(home, "worktrees"), join(home, "sessions"), target!]) {
      expect(verdict(join(way, "a"))).toEqual({ read: false, write: false })
    }
  })

  it("closes what links that loop name, and nothing else", () => {
    symlinkSync(join(home, "b"), join(home, "a"))
    symlinkSync(join(home, "a"), join(home, "b"))
    expect(verdict(join(home, "a", "x"))).toEqual({ read: false, write: false })
    expect(verdict(join(root, "work", "x"))).toEqual({ read: true, write: true })
  })

  it("does not close what is around a home for a link that leads above it", () => {
    symlinkSync(dirname(home), join(home, "up"))
    expect(verdict(join(dirname(home), "note"))).toEqual({ read: true, write: true })
    expect(verdict(join(home, "app-data", "note"))).toEqual({ read: true, write: true })
  })
})

describe("the older place of an app's ledger", () => {
  it("is left to the ledger itself", () => {
    const path = join(home, "app-data", "a", "state", "events.jsonl")
    expect(refused(path)).toBe(true)
    expect(() => refuseProtectedPath(path, { ownLedger: true })).not.toThrow()
    expect(refused(join(home, "app-data", "a", "state", "other"))).toBe(false)
    expect(refused(join(home, "app-data", "a", "state"), true)).toBe(false)
  })
})

describe("a ledger below a nested root", () => {
  it.each(["app-state/nested/a/events.jsonl", "app-data/nested/a/state/events.jsonl"])("%s is left to the ledger itself", path => {
    expect(refused(join(home, path))).toBe(true)
    expect(() => refuseProtectedPath(join(home, path), { ownLedger: true })).not.toThrow()
  })
})

describe("single conditions", () => {
  it("does not take a folder for the file whose name it has", () => {
    mkdirSync(join(home, "apps.json"))
    expect(unreadable(join(home, "apps.json"))).toBe(true)
  })

  it("judges by the innermost home when the default home is the inner one", () => {
    const before = process.env.HOME
    process.env.HOME = join(home, "worktrees", "u")
    try {
      expect(refused(join(homedir(), ".agentproto", "a-new-file"))).toBe(true)
    } finally {
      if (before === undefined) delete process.env.HOME
      else process.env.HOME = before
    }
  })

  it("reads a run whole, journal included", () => {
    mkdirSync(join(home, "runs", "done"), { recursive: true })
    writeFileSync(join(home, "runs", "done", "journal.json"), "[]")
    expect(unreadable(join(home, "runs", "done"), true)).toBe(false)
  })
})
