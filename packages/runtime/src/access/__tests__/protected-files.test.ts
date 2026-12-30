import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ProtectedPathError, protectedPathSpellings, refuseProtectedPath, refuseSecretRead } from "../protected-files.js"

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

  it.each(["new-file", "new-folder/x", "sessions.json", "config.json.bak", "accessories/a", "logs/other.log", "apps.json", "apps/x/src/a.ts"])(
    "refuses %s, which nothing names as open",
    path => {
      expect(refused(join(home, path))).toBe(true)
    },
  )

  it.each(["app-data/x/config.json", "app-state/x/a", "runs/r/out.md", "workspaces/w/a", "worktrees/t/a", "apps/x/data/a", "apps/x/sub/data/a", "apps/x/data.migrated-1/a"])(
    "leaves %s open to write",
    path => {
      expect(refused(join(home, path))).toBe(false)
      expect(unreadable(join(home, path))).toBe(false)
    },
  )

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

  it("does not take what a link moved aside points to for protected", () => {
    symlinkSync(join(root, "work"), join(home, "access.broken-abc123"))
    expect(refused(join(root, "work", "note"))).toBe(false)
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

  it.each(["sessions/a.jsonl", "logs/daemon.log", "skills/x/SKILL.md", "an-unknown-folder/a"])("%s is read", path => {
    expect(unreadable(join(home, path))).toBe(false)
  })

  it("an unknown folder is read as a folder, and a file of the same place is not", () => {
    mkdirSync(join(home, "something"))
    writeFileSync(join(home, "other"), "")
    expect(unreadable(join(home, "something"))).toBe(false)
    expect(unreadable(join(home, "other"))).toBe(true)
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

  it.each(["access/registry.json", "apps.json", "workspaces.json", "owner-opening/a", "cron-jobs.json"])("%s is read but not written", path => {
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
