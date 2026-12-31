import { readFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import type { createHostGithubProfiles } from "@agentproto/runtime"

const usage = `agentproto github connect <profile> --app-id <id> --installation-id <id> --owner <login> --key-file <path>
agentproto github list
agentproto github verify <profile>
agentproto github remove <profile>`

type GithubProfiles = Pick<ReturnType<typeof createHostGithubProfiles>, "connect" | "list" | "verify" | "remove">

export async function runGithub(argv: string[], profiles: GithubProfiles): Promise<number> {
  const [command, ...args] = argv
  if (command === undefined || command === "help" || command === "--help") {
    console.log(usage)
    return 0
  }
  try {
    const parsed = parseArgs({
      args, allowPositionals: true, options: {
        "app-id": { type: "string" },
        "installation-id": { type: "string" },
        owner: { type: "string" },
        "key-file": { type: "string" },
        json: { type: "boolean" },
      },
    })
    const [ref] = parsed.positionals
    const values = parsed.values
    if (!["connect", "list", "verify", "remove"].includes(command) ||
      parsed.positionals.length !== (command === "list" ? 0 : 1) ||
      (!ref && command !== "list")) {
      console.error(usage)
      return 2
    }
    switch (command) {
      case "connect": {
        const appId = Number(values["app-id"])
        const installationId = Number(values["installation-id"])
        if (!values.owner || !values["key-file"] || !Number.isSafeInteger(appId) || appId <= 0 ||
          !Number.isSafeInteger(installationId) || installationId <= 0) {
          console.error(usage)
          return 2
        }
        let pem: string
        try {
          pem = await readFile(values["key-file"], "utf8")
        } catch {
          console.error("Could not read the GitHub App private key file.")
          return 1
        }
        console.log(JSON.stringify(await profiles.connect({
          ref: ref!, appId, installationId, owner: values.owner,
        }, pem)))
        return 0
      }
      case "list":
        console.log(JSON.stringify(await profiles.list()))
        return 0
      case "verify":
        console.log(JSON.stringify(await profiles.verify(ref!)))
        return 0
      case "remove":
        console.log(JSON.stringify({ removed: await profiles.remove(ref!) }))
        return 0
    }
  } catch {
    // Unexpected file, keychain, and client errors can contain credential input.
    console.error("The GitHub App profile operation failed.")
    return 1
  }
  return 2
}
