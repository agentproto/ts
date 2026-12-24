// Shared by the run scripts. Dependency-free.
export function appDataDir() {
  const dir = process.env.AGENTPROTO_APP_DATA_DIR
  if (!dir) {
    console.error("AGENTPROTO_APP_DATA_DIR is not set: the host did not pass the app data directory.")
    process.exit(2)
  }
  return dir
}

/** Value following `name` in `args`, or undefined. */
export function flag(args, name) {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}

/** Runs `fn`, prints its result as JSON, exits 1 with the message on error. */
export async function main(fn) {
  try {
    process.stdout.write(JSON.stringify(await fn()))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
