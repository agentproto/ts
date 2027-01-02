/**
 * Swap / available-RAM parsers shared by `host_load` (host-load.ts,
 * process-stats.ts) and the command guard shim (command-guard-shim.ts).
 *
 * {@link hostMemoryParsers} is SELF-CONTAINED on purpose: it references
 * nothing outside its own body, because the command guard shim embeds its
 * source text (`hostMemoryParsers.toString()`) into a standalone program. The
 * runtime calls the very same function, so there is one parser, not two.
 */

/**
 * Memory-pressure limits. On Linux the host is out of memory when swap is at
 * least `swapPercent` used AND available RAM is at most `memAvailablePercent`
 * of the total, at the same moment.
 *
 * On macOS swap grows on demand and stays high long after a spike, so swap is
 * only reported there: low free memory (`memory_pressure` free percentage at
 * most `memAvailablePercent`) decides, alongside the load average.
 * `agentproto host health` grades its `mem pressure` check CRIT on these, and
 * the command guard counts the host as saturated on them.
 */
export const HOST_MEM_PRESSURE_LIMITS = {
  swapPercent: 95,
  memAvailablePercent: 5,
} as const

export interface HostMemoryParsers {
  /** `5674M`, `12G`, `160K`, `1.5G+` to bytes. */
  sizeToBytes(raw: string): number | undefined
  /** `sysctl vm.swapusage` (with or without the `vm.swapusage:` prefix). */
  swapUsage(text: string): { totalBytes: number; usedBytes: number } | undefined
  /** macOS `vm_stat`: free + inactive + speculative + purgeable, in bytes. */
  vmStatAvailable(text: string): number | undefined
  /** macOS `memory_pressure`: `System-wide memory free percentage: 41%`. */
  memoryPressureFreePercent(text: string): number | undefined
  /** Linux `/proc/meminfo`. `availableBytes` falls back to free + cached. */
  meminfo(text: string):
    | { totalBytes: number; freeBytes: number; cachedBytes: number; availableBytes: number; swapTotalBytes?: number; swapUsedBytes?: number }
    | undefined
  /** True when the platform's memory-pressure limits are met. On darwin swap is ignored (may be null); elsewhere both swap and available RAM must trip. */
  memoryExhausted(
    swapPercent: number | null,
    memAvailablePercent: number,
    limits: { swapPercent: number; memAvailablePercent: number },
    platform?: string,
  ): boolean
}

export function hostMemoryParsers(): HostMemoryParsers {
  const UNIT: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }
  function sizeToBytes(raw: string): number | undefined {
    const m = /^([\d.]+)\s*([BKMGT])?/i.exec(raw.trim())
    if (!m) return undefined
    const n = Number(m[1])
    return Number.isFinite(n) ? Math.round(n * (UNIT[(m[2] ?? "B").toUpperCase()] ?? 1)) : undefined
  }
  function swapUsage(text: string): { totalBytes: number; usedBytes: number } | undefined {
    const field = (k: string): number | undefined => {
      const m = new RegExp(`${k}\\s*=\\s*([\\d.]+\\s*[BKMGT]?)`, "i").exec(text)
      return m ? sizeToBytes(m[1]!) : undefined
    }
    const total = field("total")
    const used = field("used")
    return total === undefined || used === undefined ? undefined : { totalBytes: total, usedBytes: used }
  }
  function vmStatAvailable(text: string): number | undefined {
    const size = /page size of (\d+) bytes/.exec(text)
    if (!size) return undefined
    const pages = (label: string): number => {
      const m = new RegExp(`^Pages ${label}:\\s+(\\d+)`, "m").exec(text)
      return m ? Number(m[1]) : 0
    }
    return (pages("free") + pages("inactive") + pages("speculative") + pages("purgeable")) * Number(size[1])
  }
  function memoryPressureFreePercent(text: string): number | undefined {
    const m = /System-wide memory free percentage:\s*([\d.]+)\s*%/i.exec(text)
    if (!m) return undefined
    const n = Number(m[1])
    return Number.isFinite(n) ? n : undefined
  }
  function meminfo(text: string): ReturnType<HostMemoryParsers["meminfo"]> {
    const kb = (k: string): number | undefined => {
      const m = new RegExp(`^${k}:\\s+(\\d+)\\s*kB`, "m").exec(text)
      return m ? Number(m[1]) * 1024 : undefined
    }
    const total = kb("MemTotal")
    if (total === undefined) return undefined
    const free = kb("MemFree") ?? 0
    const cached = (kb("Cached") ?? 0) + (kb("Buffers") ?? 0)
    const swapTotal = kb("SwapTotal")
    const swapFree = kb("SwapFree")
    return {
      totalBytes: total,
      freeBytes: free,
      cachedBytes: cached,
      availableBytes: kb("MemAvailable") ?? free + cached,
      ...(swapTotal !== undefined && swapFree !== undefined
        ? { swapTotalBytes: swapTotal, swapUsedBytes: swapTotal - swapFree }
        : {}),
    }
  }
  function memoryExhausted(
    swapPercent: number | null,
    memAvailablePercent: number,
    limits: { swapPercent: number; memAvailablePercent: number },
    platform?: string,
  ): boolean {
    if (platform === "darwin") return memAvailablePercent <= limits.memAvailablePercent
    return swapPercent !== null && swapPercent >= limits.swapPercent && memAvailablePercent <= limits.memAvailablePercent
  }
  return { sizeToBytes, swapUsage, vmStatAvailable, memoryPressureFreePercent, meminfo, memoryExhausted }
}
