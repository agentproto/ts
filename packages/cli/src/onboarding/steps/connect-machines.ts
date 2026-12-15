import type { DeviceSnapshot, OnboardingStep, SetupAction, StepCheck, StepContext } from "../types.js"

export const CHECK_ID = "connect-machines.direction"
/** One line per direction, printed after the operator picks (apply + report). */
export function directionCommands(direction: "pilot" | "pilotable" | "skip", homeMachineLabel = "this machine"): string {
  switch (direction) {
    case "pilot":
      return (
        `Pilot other machines from ${homeMachineLabel}:\n` +
        `1. On the machine you want to pilot: agentproto pair offer\n` +
        `2. Back here: agentproto pair accept <offer-url> --name <machine-name>\n` +
        `3. On the machine running the daemon, compare the code with pair pending and run pair confirm <code> if prompted.\n` +
        `4. Back here: agentproto pair exec <machine-name> -- sessions start claude-code\n` +
        `This machine is the client. Agents run on the other machine.`
      )
    case "pilotable":
      return (
        `Let another machine drive ${homeMachineLabel}:\n` +
        `1. On THIS machine: agentproto pair offer\n` +
        `2. On the CONTROLLER machine: agentproto pair accept <offer-url> --name <machine-name>\n` +
        `3. On THIS machine, compare the code with pair pending and run pair confirm <code> if prompted.\n` +
        `4. On the CONTROLLER: agentproto pair exec <machine-name> -- sessions start claude-code\n` +
        `Agents run on this machine. The controller is the client.`
      )
    case "skip":
      return `Skip — no machines connected.`
  }
}

/** SetupChoice ids surfaced by this step's plan. */
export const DIRECTIONS = {
  pilot: "pilot-others",
  pilotable: "be-pilotable",
  skip: "skip",
} as const

export const connectMachinesStep: OnboardingStep = {
  id: "connect-machines",
  title: "Connect machines",
  required: false,
  async detect(ctx): Promise<StepCheck[]> {
    let devices: DeviceSnapshot[]
    try {
      devices = await ctx.sources.loadDevices()
    } catch (err) {
      return [
        { id: CHECK_ID, title: "Connect machines", status: "warn", detail: `not checked: ${String(err)}` },
      ]
    }
    if (devices.length > 0) {
      return [
        { id: CHECK_ID, title: "Connect machines", status: "ok", detail: `${devices.length} device(s) paired`, data: { count: devices.length } },
      ]
    }
    return [
      {
        id: CHECK_ID,
        title: "Connect machines",
        // warn (never fails, even though the step itself is optional): this is
        // the wizard's "propose" trigger — nothing is paired yet, and
        // connecting one is a manual choice the doctor just surfaces.
        status: "warn",
        detail: "no machines paired — connect one to drive this machine remotely, or keep it standalone",
        data: { count: 0 },
      },
    ]
  },
  async plan(checks, ctx): Promise<SetupAction[]> {
    const main = checks.find((c) => c.id === CHECK_ID)
    if (!main || main.status !== "warn") return []
    return [
      {
        id: "connect-machines.direction",
        title: "Where should the agent run? For example, to start an agent here from your laptop, choose “On this computer”.",
        default: true,
        singleChoice: true,
        choices: [
          {
            value: DIRECTIONS.pilot,
            label: "On another computer, started from here",
            hint: "Create the offer on the computer that will run the agent",
            default: false,
          },
          {
            value: DIRECTIONS.pilotable,
            label: "On this computer, started from another computer",
            hint: "Create the offer here and accept it on the other computer",
            default: false,
          },
          {
            value: DIRECTIONS.skip,
            label: "Skip pairing",
            default: true,
          },
        ],
        // Printing is the whole point — never applied unattended.
        async apply(io, selected = []) {
          const direction = selected.includes(DIRECTIONS.pilot)
            ? "pilot"
            : selected.includes(DIRECTIONS.pilotable)
              ? "pilotable"
              : "skip"
          const text = directionCommands(direction)
          if (direction !== "skip") {
            // The wizard prints the exact commands where the operator is
            // reading them; it never runs `pair offer/accept` itself.
            io.log.message(text)
            if (ctx.platform === "win32") io.log.info("In Windows PowerShell, use agentproto.cmd for these commands if script execution is blocked.")
          }
          return {
            ok: true,
            detail: direction === "skip" ? "skipped" : "commands printed above",
          }
        },
      },
    ]
  },
}
