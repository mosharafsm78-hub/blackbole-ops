// Website visitor behaviour: the theme script (assets/bb26-track.js) sends anonymous per-visit numbers here.
import { v } from "convex/values"
import { httpAction, query } from "./_generated/server"
import { internalMutation } from "./metaWrap"
import { internal } from "./_generated/api"
import { currentStaff } from "./lib"
import { hasPerm } from "./rules"

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" }
const H = 3600000
const num = (x: unknown, max: number) => { const n = Number(x); return Number.isFinite(n) ? Math.max(0, Math.min(max, Math.round(n))) : 0 }
const str = (x: unknown, n: number) => (typeof x === "string" ? x : "").slice(0, n).replace(/[\r\n]/g, " ")
function rec(x: unknown, maxKeys: number, maxVal: number): Record<string, number> {
  const out: Record<string, number> = {}
  if (!x || typeof x !== "object") return out
  for (const [k, val] of Object.entries(x as Record<string, unknown>).slice(0, maxKeys)) {
    const key = str(k, 60).replace(/[^A-Za-z0-9:_\- ]/g, "")
    if (key) out[key] = num(val, maxVal)
  }
  return out
}

export const upsert = internalMutation({
  args: { d: v.any() },
  handler: async (ctx, { d }) => {
    const sid = str(d.sid ?? d.id, 40)
    if (sid.length < 8) return
    const now = Date.now()
    const t0 = Math.min(now, Math.max(now - 12 * H, num(d.t0, 4e12)))
    const sections = rec(d.sec, 60, 6 * H)
    const events = rec(d.ev, 40, 12 * H)
    const products = (Array.isArray(d.pv) ? d.pv : []).slice(0, 25).map((x: unknown) => str(x, 80)).filter(Boolean)
    const base = {
      lastAt: now,
      activeMs: num(d.ms, 12 * H),
      pages: num(d.pg, 500),
      maxScroll: Math.min(100, num(d.sc, 100)),
      exitSection: str(d.ex, 60) || undefined,
      exitPage: str(d.ep, 20) || undefined,
      products,
    }
    const ord = d.ord ? { orderedAt: num(d.ord, 12 * H), orderActiveMs: num(d.oa, 12 * H), orderValue: num(d.ov, 1e7), orderMethod: str(d.om, 12) || "cod" } : {}
    const row = await ctx.db.query("visitSessions").withIndex("by_sid", (q) => q.eq("sid", sid)).first()
    if (!row) {
      await ctx.db.insert("visitSessions", {
        sid, startedAt: t0, ...base, ...ord, sections, events,
        landing: str(d.land, 20) || "other", landingProduct: str(d.lp, 80) || undefined,
        source: str(d.src, 20) || "direct", campaign: str(d.cmp, 60) || undefined, device: d.dv === "mobile" ? "mobile" : "desktop",
      })
      return
    }
    // The script sends running totals, so keep the larger value for every number
    const mergedSec = { ...row.sections }
    for (const [k, val] of Object.entries(sections)) mergedSec[k] = Math.max(mergedSec[k] ?? 0, val)
    const mergedEv = { ...row.events }
    for (const [k, val] of Object.entries(events)) mergedEv[k] = mergedEv[k] === undefined ? val : Math.min(mergedEv[k], val)
    await ctx.db.patch(row._id, {
      ...base,
      activeMs: Math.max(row.activeMs, base.activeMs),
      pages: Math.max(row.pages, base.pages),
      maxScroll: Math.max(row.maxScroll, base.maxScroll),
      products: [...new Set([...row.products, ...products])].slice(0, 25),
      sections: mergedSec,
      events: mergedEv,
      ...(row.orderedAt === undefined ? ord : {}),
    })
  },
})

export const trackHttp = httpAction(async (ctx, req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  try {
    const text = await req.text()
    if (text.length > 12000) return new Response("too big", { status: 413, headers: CORS })
    await ctx.runMutation(internal.visits.upsert, { d: JSON.parse(text) })
  } catch { /* never break the website */ }
  return new Response(null, { status: 204, headers: CORS })
})

const SEC_LABEL: Record<string, string> = {
  "product:gallery": "Photos", "product:sizes": "Size picker", "product:buy": "Price & buy buttons", "product:details": "Details & description",
  "product:reviews": "Reviews", "product:related": "More products", "product:stage": "Photos",
}

export const summary = query({
  args: { from: v.number(), to: v.number() },
  handler: async (ctx, { from, to }) => {
    const s = await currentStaff(ctx)
    if (!s || !hasPerm(s.perms, "orders.view")) return null
    const rows = await ctx.db.query("visitSessions").withIndex("by_startedAt", (q) => q.gte("startedAt", from).lte("startedAt", to)).take(30000)
    const n = rows.length
    const sec = (ms: number) => Math.round(ms / 1000)
    const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0)
    const med = (a: number[]) => { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)] }
    const bounced = (r: typeof rows[number]) => r.pages <= 1 && r.activeMs < 10000
    const buyers = rows.filter((r) => r.orderedAt !== undefined)
    const real = rows.filter((r) => !bounced(r))

    const funnelKeys: [string, string][] = [["pdp", "Viewed a product"], ["size", "Picked a size"], ["add", "Tapped Add to bag"], ["cod_click", "Tapped Cash on delivery"], ["cod_open", "Order form opened"], ["cod_phone", "Typed a phone number"], ["cod_addr", "Typed an address"], ["cod_submit", "Pressed Confirm order"], ["adv_click", "Tapped Pay in advance"]]
    const funnel = [{ key: "visits", label: "Visits", n }, ...funnelKeys.map(([k, label]) => ({ key: k, label, n: rows.filter((r) => r.events[k] !== undefined).length })), { key: "ordered", label: "Placed an order (COD)", n: buyers.length }]

    // time on each part of the site: average seconds among visits that saw it, buyers vs others
    const keys = new Map<string, { seen: number; total: number; buyTotal: number; buySeen: number; othTotal: number; othSeen: number }>()
    for (const r of rows) {
      for (const [k, ms] of Object.entries(r.sections)) {
        if (ms < 1500 || /:(main|product)$/.test(k)) continue // wrappers that contain the other parts
        const e = keys.get(k) ?? { seen: 0, total: 0, buyTotal: 0, buySeen: 0, othTotal: 0, othSeen: 0 }
        e.seen++; e.total += ms
        if (r.orderedAt !== undefined) { e.buySeen++; e.buyTotal += ms } else { e.othSeen++; e.othTotal += ms }
        keys.set(k, e)
      }
    }
    const sections = [...keys.entries()].map(([k, e]) => ({
      key: k, label: SEC_LABEL[k] ?? k.replace(/^[a-z]+:/, "").replace(/[-_]/g, " "), page: k.split(":")[0],
      seen: e.seen, avgSec: sec(e.total / e.seen), totalMin: Math.round(e.total / 60000),
      buyerAvgSec: e.buySeen ? sec(e.buyTotal / e.buySeen) : null, otherAvgSec: e.othSeen ? sec(e.othTotal / e.othSeen) : null,
    })).sort((a, b) => b.totalMin - a.totalMin).slice(0, 25)

    const group = (f: (r: typeof rows[number]) => string) => {
      const m = new Map<string, { n: number; orders: number; ms: number }>()
      for (const r of rows) { const k = f(r); const e = m.get(k) ?? { n: 0, orders: 0, ms: 0 }; e.n++; e.ms += r.activeMs; if (r.orderedAt !== undefined) e.orders++; m.set(k, e) }
      return [...m.entries()].map(([k, e]) => ({ key: k, visits: e.n, orders: e.orders, avgSec: sec(e.ms / e.n) })).sort((a, b) => b.visits - a.visits)
    }
    const exits = new Map<string, number>()
    for (const r of rows) if (r.orderedAt === undefined && r.exitSection) exits.set(r.exitSection, (exits.get(r.exitSection) ?? 0) + 1)
    const prod = new Map<string, { views: number; orders: number }>()
    for (const r of rows) for (const p of r.products) { const e = prod.get(p) ?? { views: 0, orders: 0 }; e.views++; if (r.orderedAt !== undefined && r.products[r.products.length - 1] === p) e.orders++; prod.set(p, e) }

    const byHour = Array.from({ length: 24 }, () => ({ visits: 0, orders: 0 }))
    for (const r of rows) { const h = (new Date(r.startedAt + 6 * H).getUTCHours()); byHour[h].visits++; if (r.orderedAt !== undefined) byHour[h].orders++ } // Bangladesh time (UTC+6)

    return {
      visits: n, bounced: rows.filter(bounced).length, engaged: real.length,
      avgSec: sec(avg(rows.map((r) => r.activeMs))), medianSec: sec(med(rows.map((r) => r.activeMs))),
      avgEngagedSec: sec(avg(real.map((r) => r.activeMs))),
      orders: buyers.length, orderValue: buyers.reduce((a, r) => a + (r.orderValue ?? 0), 0),
      avgSecToOrder: buyers.length ? sec(avg(buyers.map((r) => r.orderActiveMs ?? r.activeMs))) : null,
      medianSecToOrder: buyers.length ? sec(med(buyers.map((r) => r.orderActiveMs ?? r.activeMs))) : null,
      avgPagesBuyers: buyers.length ? Math.round(avg(buyers.map((r) => r.pages)) * 10) / 10 : null,
      avgScroll: Math.round(avg(rows.map((r) => r.maxScroll))),
      funnel, sections,
      devices: group((r) => r.device), sources: group((r) => r.source).slice(0, 8), landings: group((r) => r.landing).slice(0, 8),
      topExit: [...exits.entries()].map(([k, c]) => ({ key: k, count: c })).sort((a, b) => b.count - a.count).slice(0, 8),
      products: [...prod.entries()].map(([handle, e]) => ({ handle, ...e })).sort((a, b) => b.views - a.views).slice(0, 15),
      byHour, lastAt: rows.reduce((m, r) => Math.max(m, r.lastAt), 0),
    }
  },
})

/** When customers really order: every order in Ops (not only tracked visits), by Bangladesh hour and weekday. Exact. */
export const orderTiming = query({
  args: { from: v.number(), to: v.number() },
  handler: async (ctx, { from, to }) => {
    const s = await currentStaff(ctx)
    if (!s || !hasPerm(s.perms, "orders.view")) return null
    const rows = await ctx.db.query("orders").withIndex("by_created", (q) => q.gte("createdAt", from).lte("createdAt", to)).take(40000)
    const live = rows.filter((o) => !o.deletedAt && !o.isExchange)
    const hours = Array.from({ length: 24 }, () => ({ orders: 0, sales: 0 }))
    const dows = Array.from({ length: 7 }, () => ({ orders: 0, sales: 0 })) // 0 = Sunday
    const grid = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0))
    for (const o of live) {
      const t = new Date(o.createdAt + 6 * H) // Bangladesh time (UTC+6)
      const h = t.getUTCHours(), w = t.getUTCDay()
      hours[h].orders++; hours[h].sales += o.total
      dows[w].orders++; dows[w].sales += o.total
      grid[w][h]++
    }
    // trend: per hour when the period is 2 days or less, otherwise per day (Bangladesh time)
    const hourly = to - from <= 2 * 24 * H + 1
    const step = hourly ? H : 24 * H
    const bd = (ms: number) => ms + 6 * H
    const start = Math.floor(bd(from) / step) * step
    const nb = Math.min(400, Math.floor((bd(to) - start) / step) + 1)
    const trend = Array.from({ length: nb }, (_, i) => ({ at: start + i * step - 6 * H, orders: 0, sales: 0 }))
    for (const o of live) { const i = Math.floor((bd(o.createdAt) - start) / step); if (trend[i]) { trend[i].orders++; trend[i].sales += o.total } }
    return { from, to, hourly, trend, orders: live.length, sales: live.reduce((a, o) => a + o.total, 0), hours, dows, grid }
  },
})
