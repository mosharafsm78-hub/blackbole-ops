"use node"
// Server health numbers for the push-week watch (Dec 2026): CPU, memory and disk of the machine Ops runs on.
// Read-only, and it holds no business data. Called only by health.ts's /health route.
import os from "node:os"
import { readFile, statfs } from "node:fs/promises"
import { internalAction } from "./_generated/server"

const round1 = (n: number) => Math.round(n * 10) / 10

function cpuTimes() {
  let idle = 0, total = 0
  for (const c of os.cpus()) {
    const t = c.times
    idle += t.idle
    total += t.user + t.nice + t.sys + t.idle + t.irq
  }
  return { idle, total }
}

export const sample = internalAction({
  args: {},
  handler: async () => {
    // CPU: share of time busy over one second, across all cores
    const a = cpuTimes()
    await new Promise((r) => setTimeout(r, 1000))
    const b = cpuTimes()
    const dt = b.total - a.total
    const cpuPercent = dt > 0 ? round1(100 * (1 - (b.idle - a.idle) / dt)) : null
    const cores = os.cpus().length
    const [load1, load5, load15] = os.loadavg()

    // Memory: "available" (what Linux can hand out without swapping), not just "free"
    let memTotal = os.totalmem(), memAvailable = os.freemem()
    try {
      const info = await readFile("/proc/meminfo", "utf8")
      const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(info)?.[1] ?? NaN) * 1024
      if (Number.isFinite(kb("MemTotal"))) memTotal = kb("MemTotal")
      if (Number.isFinite(kb("MemAvailable"))) memAvailable = kb("MemAvailable")
    } catch { /* not Linux: fall back to os numbers */ }

    // Disk: the file system Ops' data sits on
    let diskTotalGb: number | null = null, diskUsedPercent: number | null = null
    try {
      const fs = await statfs("/")
      const total = fs.blocks * fs.bsize, avail = fs.bavail * fs.bsize, free = fs.bfree * fs.bsize
      diskTotalGb = round1(total / 1e9)
      diskUsedPercent = total > 0 ? round1((100 * (total - free)) / (total - free + avail)) : null
    } catch { /* unknown */ }

    return {
      cpuPercent,
      cores,
      load1: round1(load1), load5: round1(load5), load15: round1(load15),
      memTotalGb: round1(memTotal / 1e9),
      memUsedPercent: memTotal > 0 ? round1(100 * (1 - memAvailable / memTotal)) : null,
      diskTotalGb,
      diskUsedPercent,
      uptimeHours: round1(os.uptime() / 3600),
    }
  },
})
