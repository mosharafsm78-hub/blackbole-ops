// Read-only health check for the push-week watch (Dec 2026). GET /health
// Answers CPU, memory and disk of the server plus how long a typical page read takes, and a status word.
// It holds no business data (no orders, names, phone numbers or money), so a scheduled check can call it without a
// sign-in or a secret. One answer is kept for 30 seconds, so repeated calls cost the server almost nothing.
import { v } from "convex/values"
import { httpAction, internalQuery } from "./_generated/server"
import { internal } from "./_generated/api"

/** Warning levels. warn = keep an eye on it; alert = pages will feel slow or the server is close to full. */
export const LEVELS = {
  load5PerCore: { warn: 0.8, alert: 1.5 }, // 5-minute load per core (1.0 = every core busy)
  memUsedPercent: { warn: 92, alert: 96 }, // normal nights sit around 70–87%
  diskUsedPercent: { warn: 80, alert: 90 },
  sampleQueryMs: { warn: 1500, alert: 5000 }, // the Orders page read; normally ~100–200 ms
}

type Sample = { cpuPercent: number | null; cores: number; load5: number; memUsedPercent: number | null; diskUsedPercent: number | null }

export function healthStatus(s: Sample, sampleQueryMs: number | null) {
  const reasons: string[] = []
  let status: "ok" | "warn" | "alert" = "ok"
  const check = (name: string, value: number | null, lv: { warn: number; alert: number }) => {
    if (value === null || !Number.isFinite(value)) return
    if (value >= lv.alert) { status = "alert"; reasons.push(`${name} ${value}`) }
    else if (value >= lv.warn) { if (status === "ok") status = "warn"; reasons.push(`${name} ${value}`) }
  }
  check("load5PerCore", s.cores > 0 ? Math.round((s.load5 / s.cores) * 100) / 100 : null, LEVELS.load5PerCore)
  check("memUsedPercent", s.memUsedPercent, LEVELS.memUsedPercent)
  check("diskUsedPercent", s.diskUsedPercent, LEVELS.diskUsedPercent)
  if (sampleQueryMs === null) { status = "alert"; reasons.push("sampleQuery failed") }
  else check("sampleQueryMs", sampleQueryMs, LEVELS.sampleQueryMs)
  return { status: status as "ok" | "warn" | "alert", reasons }
}

/** A read like the Orders page's first list. Returns only a count; the nonce keeps it from being served from cache. */
export const probe = internalQuery({
  args: { nonce: v.number() },
  handler: async (ctx) => {
    const rows = await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", "pending")).order("desc").take(100)
    return rows.length
  },
})

const CACHE_KEY = "health:last"
const CACHE_MS = 30_000

export const healthHttp = httpAction(async (ctx) => {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }
  const hit = await ctx.runQuery(internal.dashboard.readCacheSystem, { key: CACHE_KEY })
  if (hit && Date.now() - hit.at < CACHE_MS) return new Response(JSON.stringify({ ...hit.value, cachedSeconds: Math.round((Date.now() - hit.at) / 1000) }), { status: 200, headers })
  const started = Date.now()
  let sampleQueryMs: number | null = null
  try {
    const t0 = Date.now()
    await ctx.runQuery(internal.health.probe, { nonce: t0 + Math.random() })
    sampleQueryMs = Date.now() - t0
  } catch { sampleQueryMs = null }
  const s = await ctx.runAction(internal.healthNode.sample, {})
  const { status, reasons } = healthStatus(s, sampleQueryMs)
  const body = { status, reasons, at: new Date().toISOString(), ...s, sampleQueryMs, tookMs: Date.now() - started, levels: LEVELS }
  try { await ctx.runMutation(internal.dashboard.writeCache, { key: CACHE_KEY, value: body }) } catch { /* answer anyway */ }
  return new Response(JSON.stringify({ ...body, cachedSeconds: 0 }), { status: 200, headers })
})
