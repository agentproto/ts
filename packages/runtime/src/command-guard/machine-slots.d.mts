/** Types for `machine-slots.mjs` (plain JS so `scripts/gate.mjs` can import it unbuilt). */

export declare const DEFAULT_WAIT_TIMEOUT_MS: number
export declare const DEFAULT_POLL_MS: number

export interface MachineSlotInfo {
  pid?: number
  startedAt?: string
  cwd?: string
  token?: string
  slot?: number
  command?: string
  session?: string | null
  [key: string]: unknown
}

export interface MachineSlotKit {
  LOCK_INFO: string
  pidAlive(pid: unknown): boolean
  slotPaths(base: string, slots: number): string[]
  readInfo(dir: string): MachineSlotInfo | null
  tryAcquireSlot(
    dir: string,
    token: string,
    now: number,
    extra?: Record<string, unknown>,
  ): { held: boolean; info: MachineSlotInfo | null }
  acquireFirstFree(
    paths: string[],
    token: string,
    now: number,
    extra?: Record<string, unknown>,
  ): { index: number; path: string | null; info: MachineSlotInfo | null; holders: MachineSlotInfo[] }
  liveHolders(paths: string[], now: number): MachineSlotInfo[]
  releaseSlot(dir: string, token: string): void
  describeHolders(holders: MachineSlotInfo[]): string
}

export declare function machineSlotKit(
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
  groupHasLiveMembers?: (group: number) => boolean,
): MachineSlotKit
