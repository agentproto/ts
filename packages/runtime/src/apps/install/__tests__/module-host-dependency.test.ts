import { afterEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readLocalRequirements } from "../plan-tools.js"

describe("the install plan counts a module's host as a dependency", () => {
  let dir: string
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }) })

  async function appMd(frontmatter: string): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), "plan-module-"))
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "APP.md"), `---\nschema: app/v1\nid: "@acme/promo-videos"\nversion: 1.0.0\n${frontmatter}\n---\n`)
    return dir
  }

  it("a host that requires.apps lists as optional becomes a hard dependency once moduleOf names it", async () => {
    const d = await appMd(['requires:', '  apps:', '    - id: "@acme/studio"', '      version: "^1"', '      optional: true', 'moduleOf:', '  - app: "@acme/studio"', '    slot: video-type', '    descriptor: .agentproto/t.yaml', '    roles: { projects: p }'].join("\n"))
    const req = await readLocalRequirements(d)
    expect(req).toMatchObject({ dependencies: [{ id: "@acme/studio", version: "^1" }] })
    expect((req as unknown as { dependencies: object[] }).dependencies[0]).not.toHaveProperty("optional")
  })

  it("an optional dependency that is not a host stays optional, and a moduleOf host missing from requires.apps is added", async () => {
    const d = await appMd(['requires:', '  apps:', '    - id: "@acme/other"', '      optional: true', 'moduleOf:', '  - app: "@acme/studio"', '    slot: video-type', '    descriptor: .agentproto/t.yaml', '    roles: { projects: p }'].join("\n"))
    expect(await readLocalRequirements(d)).toMatchObject({ dependencies: [{ id: "@acme/other", optional: true }, { id: "@acme/studio" }] })
  })

  it("an app with no moduleOf plans exactly as before", async () => {
    const d = await appMd(['requires:', '  apps:', '    - id: "@acme/other"', '      optional: true'].join("\n"))
    expect(await readLocalRequirements(d)).toMatchObject({ dependencies: [{ id: "@acme/other", optional: true }] })
  })
})
