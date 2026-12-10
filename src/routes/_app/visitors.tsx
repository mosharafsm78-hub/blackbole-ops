import { useMemo, useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useQuery } from "convex/react"
import { api } from "@/convex/_generated/api"
import { Guard } from "@/components/app-shell"
import { Empty, Loading, PageHeader, Stat } from "@/components/bits"
import { cn } from "@/lib/utils"

export const Route = createFileRoute("/_app/visitors")({
  component: () => (
    <Guard perm="orders.view">
      <VisitorsPage />
    </Guard>
  ),
})

const RANGES = [{ d: 1, label: "Last 24 hours" }, { d: 7, label: "7 days" }, { d: 30, label: "30 days" }, { d: 90, label: "90 days" }]
const BD = 6 * 3600000
/** Bangladesh midnight (as a real timestamp) for a yyyy-mm-dd date */
const dayStart = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getTime() - BD
const ymdOf = (ms: number) => new Date(ms + BD).toISOString().slice(0, 10)
const PAGE_LABEL: Record<string, string> = { home: "Home page", product: "Product page", collection: "Collection", cart: "Cart", search: "Search", page: "Other pages", other: "Other" }

function dur(s: number | null | undefined) {
  if (s === null || s === undefined) return "–"
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`
}
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 1000) / 10}%` : "–")

function VisitorsPage() {
  const [days, setDays] = useState<number | "custom">(7)
  const [cFrom, setCFrom] = useState(() => ymdOf(Date.now() - 6 * 86400000))
  const [cTo, setCTo] = useState(() => ymdOf(Date.now()))
  const range = useMemo(() => {
    const now = Math.floor(Date.now() / 60000) * 60000
    if (days === "custom") {
      const f = dayStart(cFrom), e = Math.min(dayStart(cTo) + 86400000 - 1, now)
      return e > f ? { from: f, to: e } : { from: f, to: f + 86400000 - 1 }
    }
    return { from: now - days * 86400000, to: now }
  }, [days, cFrom, cTo])
  const d = useQuery(api.visits.summary, range)
  const t = useQuery(api.visits.orderTiming, range)
  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <PageHeader title="Visitor behavior" sub="Anonymous numbers from blackbole.top: how long people stay, where they spend time, and what they do before ordering. Counts start from the day tracking went live.">
        <div className="flex flex-wrap items-center gap-1.5">
          {RANGES.map((r) => (
            <button key={r.d} onClick={() => setDays(r.d)} className={cn("rounded-full border px-3 py-1 text-sm font-medium", days === r.d ? "border-foreground bg-foreground text-background" : "hover:bg-muted")}>{r.label}</button>
          ))}
          <button onClick={() => setDays("custom")} className={cn("rounded-full border px-3 py-1 text-sm font-medium", days === "custom" ? "border-foreground bg-foreground text-background" : "hover:bg-muted")}>Custom dates</button>
          {days === "custom" && (
            <span className="flex items-center gap-1.5 text-sm">
              <input type="date" value={cFrom} max={cTo} onChange={(e) => e.target.value && setCFrom(e.target.value)} className="rounded-md border bg-background px-2 py-1" />
              to
              <input type="date" value={cTo} min={cFrom} max={ymdOf(Date.now())} onChange={(e) => e.target.value && setCTo(e.target.value)} className="rounded-md border bg-background px-2 py-1" />
            </span>
          )}
        </div>
      </PageHeader>
      {t ? <Timing t={t} /> : null}
      {d === undefined ? <Loading /> : d === null ? <Empty title="No access" /> : d.visits === 0 ? (
        <Empty title="No visits recorded yet">Data appears here a few minutes after the tracking script goes live on the website.</Empty>
      ) : (
        <>
          <Insights d={d} />
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat label="Visits" value={d.visits.toLocaleString()} hint={`${d.engaged} stayed 10s+ or viewed 2+ pages`} />
            <Stat label="Average time on site" value={dur(d.avgSec)} hint={`Typical visit ${dur(d.medianSec)} · engaged ${dur(d.avgEngagedSec)}`} />
            <Stat label="Avg time before ordering" value={dur(d.avgSecToOrder)} hint={d.orders ? `Typical ${dur(d.medianSecToOrder)} · ${d.avgPagesBuyers} pages` : "No COD order tracked yet"} tone="green" />
            <Stat label="Ordered (COD)" value={d.orders} hint={`${pct(d.orders, d.visits)} of visits · Tk ${Math.round(d.orderValue).toLocaleString()}`} />
          </div>

          <section className="rounded-lg border bg-card p-4">
            <h2 className="font-semibold">Where visitors drop off</h2>
            <p className="mb-3 text-xs text-muted-foreground">Share of all visits that reached each step. Pay-in-advance orders finish on Shopify checkout, so they show as taps, not orders.</p>
            <div className="space-y-2">
              {d.funnel.map((f) => (
                <div key={f.key} className="flex items-center gap-3 text-sm">
                  <div className="w-44 shrink-0">{f.label}</div>
                  <div className="h-5 flex-1 overflow-hidden rounded bg-muted"><div className="h-full rounded bg-tone-blue" style={{ width: `${d.visits ? Math.max(1, (f.n / d.visits) * 100) : 0}%` }} /></div>
                  <div className="w-28 shrink-0 text-right tabular-nums">{f.n.toLocaleString()} <span className="text-muted-foreground">({pct(f.n, d.visits)})</span></div>
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-lg border bg-card p-4">
            <h2 className="font-semibold">Where they spend their time</h2>
            <p className="mb-3 text-xs text-muted-foreground">Sorted by total minutes. Average seconds are per visit that saw the part; compare buyers with people who left.</p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-muted-foreground"><tr><th className="py-1.5">Part of the site</th><th>Visits</th><th>Total min</th><th>Avg time</th><th>Buyers</th><th>Others</th></tr></thead>
                <tbody>
                  {d.sections.map((s) => (
                    <tr key={s.key} className="border-t">
                      <td className="py-1.5"><span className="font-medium capitalize">{s.label}</span> <span className="text-xs text-muted-foreground">· {PAGE_LABEL[s.page] ?? s.page}</span></td>
                      <td className="tabular-nums">{s.seen.toLocaleString()}</td><td className="tabular-nums">{s.totalMin.toLocaleString()}</td>
                      <td className="tabular-nums">{dur(s.avgSec)}</td><td className="tabular-nums">{dur(s.buyerAvgSec)}</td><td className="tabular-nums">{dur(s.otherAvgSec)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <div className="grid gap-4 md:grid-cols-2">
            <Breakdown title="Traffic source" rows={d.sources} />
            <Breakdown title="Phone vs computer" rows={d.devices} />
            <Breakdown title="First page they land on" rows={d.landings.map((r) => ({ ...r, key: PAGE_LABEL[r.key] ?? r.key }))} />
            <section className="rounded-lg border bg-card p-4">
              <h2 className="font-semibold">Where non-buyers were when they left</h2>
              <div className="mt-2 space-y-1 text-sm">
                {d.topExit.length === 0 ? <div className="text-muted-foreground">Not enough data yet.</div> : d.topExit.map((e) => (
                  <div key={e.key} className="flex justify-between"><span className="capitalize">{e.key.replace(":", " · ")}</span><span className="tabular-nums">{e.count.toLocaleString()}</span></div>
                ))}
              </div>
            </section>
          </div>

          <section className="rounded-lg border bg-card p-4">
            <h2 className="font-semibold">Most viewed products</h2>
            <p className="mb-2 text-xs text-muted-foreground">Visits that opened the product. Orders count only when it was the last product viewed.</p>
            <div className="space-y-1 text-sm">
              {d.products.map((p) => (
                <div key={p.handle} className="flex justify-between gap-3"><span className="truncate">{p.handle.replace(/^blackbole-/, "").replace(/-/g, " ")}</span><span className="shrink-0 tabular-nums">{p.views.toLocaleString()} views · {p.orders} orders</span></div>
              ))}
            </div>
          </section>

          <section className="rounded-lg border bg-card p-4">
            <h2 className="font-semibold">Visits by time of day (Bangladesh time)</h2>
            <p className="mb-2 text-xs text-muted-foreground">Blue = visits. Green = at least one tracked order in that hour.</p>
            {(() => {
              const max = Math.max(1, ...d.byHour.map((x) => x.visits))
              return (
                <>
                  <div className="flex items-end gap-1" style={{ height: 130 }}>
                    {d.byHour.map((h, i) => (
                      <div key={i} className="flex h-full flex-1 flex-col justify-end" title={`${i % 12 === 0 ? 12 : i % 12} ${i < 12 ? "am" : "pm"} · ${h.visits} visits · ${h.orders} orders`}>
                        <div className={cn("w-full rounded-t", h.orders ? "bg-tone-green" : "bg-tone-blue")} style={{ height: `${Math.max(2, (h.visits / max) * 115)}px` }} />
                      </div>
                    ))}
                  </div>
                  <div className="flex gap-1">{d.byHour.map((_, i) => <div key={i} className="flex-1 text-center text-[9px] leading-tight text-muted-foreground">{i % 12 === 0 ? 12 : i % 12}<br />{i < 12 ? "am" : "pm"}</div>)}</div>
                </>
              )
            })()}
          </section>
        </>
      )}
    </div>
  )
}

function Breakdown({ title, rows }: { title: string; rows: { key: string; visits: number; orders: number; avgSec: number }[] }) {
  return (
    <section className="rounded-lg border bg-card p-4">
      <h2 className="font-semibold">{title}</h2>
      <table className="mt-2 w-full text-sm">
        <thead className="text-left text-xs text-muted-foreground"><tr><th className="py-1">&nbsp;</th><th>Visits</th><th>Orders</th><th>Avg time</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.key} className="border-t"><td className="py-1 capitalize">{r.key}</td><td className="tabular-nums">{r.visits.toLocaleString()}</td><td className="tabular-nums">{r.orders}</td><td className="tabular-nums">{dur(r.avgSec)}</td></tr>)}</tbody>
      </table>
    </section>
  )
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const hr = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "am" : "pm"}`

function Timing({ t }: { t: { from: number; to: number; hourly: boolean; trend: { at: number; orders: number; sales: number }[]; orders: number; sales: number; hours: { orders: number; sales: number }[]; dows: { orders: number; sales: number }[]; grid: number[][] } }) {
  if (t.orders === 0) return null
  const maxH = Math.max(1, ...t.hours.map((x) => x.orders))
  const maxD = Math.max(1, ...t.dows.map((x) => x.orders))
  const hoursRank = t.hours.map((x, h) => ({ h, ...x })).sort((a, b) => b.orders - a.orders)
  const top3 = hoursRank.slice(0, 3)
  const topShare = Math.round((top3.reduce((a, x) => a + x.orders, 0) / t.orders) * 100)
  const quiet = [...t.hours.map((x, h) => ({ h, ...x }))].filter((x) => x.h >= 8).sort((a, b) => a.orders - b.orders)[0]
  const dRank = t.dows.map((x, w) => ({ w, ...x })).sort((a, b) => b.orders - a.orders)
  const night = t.hours.slice(0, 6).reduce((a, x) => a + x.orders, 0)
  return (
    <section className="rounded-lg border bg-card p-4">
      <h2 className="font-semibold">When customers order (Bangladesh time)</h2>
      <p className="mb-3 text-xs text-muted-foreground">All {t.orders.toLocaleString()} orders placed {fmtRange(t.from, t.to)}, Tk {Math.round(t.sales).toLocaleString()}. Exact, from every order in Ops.</p>
      <div className="mb-4 space-y-1 rounded-md bg-muted/50 p-3 text-sm">
        <div><b>Peak hours:</b> {top3.map((x) => `${hr(x.h)}–${hr((x.h + 1) % 24)} (${x.orders})`).join(", ")} bring {topShare}% of all orders. Put the most ad budget and your fastest confirmation calls here.</div>
        <div><b>Best day:</b> {DAYS[dRank[0].w]} ({dRank[0].orders} orders). Slowest: {DAYS[dRank[dRank.length - 1].w]} ({dRank[dRank.length - 1].orders}).</div>
        {quiet && <div><b>Quietest daytime hour:</b> {hr(quiet.h)} ({quiet.orders} orders). Lower ad spend here, or use it for retargeting.</div>}
        {night > 0 && <div><b>Midnight to 6am:</b> {night} orders ({Math.round((night / t.orders) * 100)}%). Make sure the order page and COD confirmation work all night.</div>}
      </div>
      <h3 className="mb-1 text-sm font-medium">{t.hourly ? "Orders hour by hour" : "Orders each day"}</h3>
      <TrendChart trend={t.trend} hourly={t.hourly} />
      <h3 className="mb-1 mt-5 text-sm font-medium">Orders by time of day (all days added together)</h3>
      <div className="flex items-end gap-1" style={{ height: 150 }}>
        {t.hours.map((x, h) => (
          <div key={h} className="flex h-full flex-1 flex-col justify-end" title={`${hr(h)} · ${x.orders} orders · Tk ${Math.round(x.sales).toLocaleString()}`}>
            <div className="text-center text-[9px] tabular-nums text-muted-foreground">{x.orders || ""}</div>
            <div className={cn("w-full rounded-t", x.orders === maxH ? "bg-tone-green" : "bg-tone-blue")} style={{ height: `${Math.max(2, (x.orders / maxH) * 110)}px` }} />
          </div>
        ))}
      </div>
      <div className="flex gap-1">{t.hours.map((_, h) => <div key={h} className="flex-1 text-center text-[9px] leading-tight text-muted-foreground">{h % 12 === 0 ? 12 : h % 12}<br />{h < 12 ? "am" : "pm"}</div>)}</div>
      <h3 className="mb-1 mt-4 text-sm font-medium">Orders by day</h3>
      <div className="space-y-1">
        {t.dows.map((x, w) => (
          <div key={w} className="flex items-center gap-2 text-sm">
            <div className="w-24 shrink-0">{DAYS[w]}</div>
            <div className="h-4 flex-1 overflow-hidden rounded bg-muted"><div className="h-full rounded bg-tone-blue" style={{ width: `${(x.orders / maxD) * 100}%` }} /></div>
            <div className="w-32 shrink-0 text-right tabular-nums">{x.orders} <span className="text-muted-foreground">· Tk {Math.round(x.sales).toLocaleString()}</span></div>
          </div>
        ))}
      </div>
    </section>
  )
}

type Sum = NonNullable<ReturnType<typeof useQuery<typeof api.visits.summary>>>

/** Plain-English "what to fix next", only from numbers with enough visits behind them. */
function Insights({ d }: { d: Sum }) {
  const out: string[] = []
  const f = (k: string) => d.funnel.find((x) => x.key === k)?.n ?? 0
  const visits = d.visits
  if (visits >= 30) {
    const bouncePct = Math.round((d.bounced / visits) * 100)
    if (bouncePct >= 40) out.push(`${bouncePct}% of visitors leave within 10 seconds on one page. The ad promise and the first screen they land on do not match well enough: test a new first photo or headline.`)
    const pdp = f("pdp"), size = f("size"), buy = f("cod_click") + f("adv_click")
    if (pdp >= 20 && size / pdp < 0.35) out.push(`Only ${Math.round((size / pdp) * 100)}% of people who open a product pick a size. Make the size picker more visible or add a "find my size" prompt higher up the page.`)
    if (size >= 15 && buy / size < 0.4) out.push(`${Math.round((1 - buy / size) * 100)}% of people who pick a size never tap a buy button. Look at price, delivery charge and trust signals near the buttons.`)
    if (f("cod_click") >= 10 && d.orders / f("cod_click") < 0.5) out.push(`Only ${Math.round((d.orders / f("cod_click")) * 100)}% of Cash on delivery taps become an order. The order form is losing people: shorten it or check it on phones.`)
  }
  const mob = d.devices.find((x) => x.key === "mobile"), desk = d.devices.find((x) => x.key === "desktop")
  if (mob && desk && mob.visits >= 30 && desk.visits >= 30) {
    const mc = mob.orders / mob.visits, dc = desk.orders / desk.visits
    if (dc > 0 && mc < dc * 0.6) out.push(`Phones convert ${(Math.round(mc * 1000) / 10)}% vs computers ${(Math.round(dc * 1000) / 10)}%. Most traffic is on phones, so fixing the phone experience is the biggest win.`)
  }
  const src = d.sources.filter((x) => x.visits >= 30)
  if (src.length >= 2) {
    const r = [...src].sort((a, b) => b.orders / b.visits - a.orders / a.visits)
    out.push(`Best traffic source: ${r[0].key} (${Math.round((r[0].orders / r[0].visits) * 1000) / 10}% of visits order). Weakest: ${r[r.length - 1].key} (${Math.round((r[r.length - 1].orders / r[r.length - 1].visits) * 1000) / 10}%).`)
  }
  const dead = d.products.filter((p) => p.views >= 30 && p.orders === 0).slice(0, 3)
  if (dead.length) out.push(`Many views, zero orders: ${dead.map((p) => `${p.handle.replace(/^blackbole-/, "").replace(/-/g, " ")} (${p.views})`).join(", ")}. Check the price, photos and sizes in stock for these.`)
  const sec = d.sections.find((x) => x.buyerAvgSec !== null && x.otherAvgSec !== null && x.buyerAvgSec >= x.otherAvgSec * 1.5 && x.seen >= 20)
  if (sec) out.push(`Buyers spend much longer on "${sec.label}" (${dur(sec.buyerAvgSec)} vs ${dur(sec.otherAvgSec)}). Move it higher on the page so more visitors see it.`)
  if (d.avgSecToOrder !== null && d.orders >= 5) out.push(`Buyers order after about ${dur(d.avgSecToOrder)} of active browsing. Anyone still undecided after that is likely to leave: a reminder or offer can win them.`)
  if (out.length === 0) return null
  return (
    <section className="rounded-lg border border-tone-green bg-tone-green-bg/40 p-4">
      <h2 className="font-semibold">What to do next</h2>
      <p className="mb-2 text-xs text-muted-foreground">Worked out automatically from the numbers below. Only shown when there are enough visits to trust it.</p>
      <ul className="list-disc space-y-1.5 pl-5 text-sm">{out.slice(0, 7).map((x, i) => <li key={i}>{x}</li>)}</ul>
    </section>
  )
}

const fmtRange = (from: number, to: number) => {
  const f = ymdOf(from), e = ymdOf(to)
  return f === e ? `on ${f}` : `from ${f} to ${e}`
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const dLabel = (at: number) => { const dt = new Date(at + BD); return `${dt.getUTCDate()} ${MON[dt.getUTCMonth()]}` }

function TrendChart({ trend, hourly }: { trend: { at: number; orders: number; sales: number }[]; hourly: boolean }) {
  const maxRaw = Math.max(1, ...trend.map((x) => x.orders))
  const step = maxRaw <= 10 ? 2 : maxRaw <= 40 ? 10 : maxRaw <= 100 ? 20 : 50
  const max = Math.ceil(maxRaw / step) * step
  const H = 160
  const label = (at: number) => {
    if (hourly) { const h = new Date(at + BD).getUTCHours(); return `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "am" : "pm"}` }
    return dLabel(at)
  }
  const every = Math.max(1, Math.ceil(trend.length / 10))
  const showNums = trend.length <= 31
  const total = trend.reduce((a, x) => a + x.orders, 0)
  const top = [...trend].sort((a, b) => b.orders - a.orders).slice(0, 3)
  const avg = trend.length ? Math.round((total / trend.length) * 10) / 10 : 0
  const ticks = Array.from({ length: max / step + 1 }, (_, i) => i * step)
  return (
    <div>
      <div className="flex">
        <div className="relative mr-2 w-8 shrink-0" style={{ height: H }}>
          {ticks.map((t) => <div key={t} className="absolute right-0 -translate-y-1/2 text-[10px] tabular-nums text-muted-foreground" style={{ bottom: `${(t / max) * H}px`, transform: "translateY(50%)" }}>{t}</div>)}
        </div>
        <div className="relative flex-1">
          {ticks.map((t) => <div key={t} className="absolute inset-x-0 border-t border-dashed border-border" style={{ bottom: `${(t / max) * H}px` }} />)}
          <div className="relative flex items-end gap-px" style={{ height: H }}>
            {trend.map((x, i) => (
              <div key={i} className="flex h-full flex-1 flex-col justify-end" title={`${hourly ? dLabel(x.at) + ", " : ""}${label(x.at)}: ${x.orders} orders, Tk ${Math.round(x.sales).toLocaleString()}`}>
                {showNums && x.orders > 0 && <div className="text-center text-[9px] tabular-nums text-muted-foreground">{x.orders}</div>}
                <div className={cn("w-full rounded-t", x === top[0] ? "bg-tone-blue" : "bg-tone-green")} style={{ height: `${(x.orders / max) * (H - (showNums ? 12 : 0))}px` }} />
              </div>
            ))}
          </div>
          <div className="mt-1 flex gap-px">{trend.map((x, i) => <div key={i} className="relative flex-1 whitespace-nowrap text-[10px] text-muted-foreground">{i % every === 0 ? <span className="absolute left-0">{label(x.at)}</span> : null}</div>)}</div>
          <div className="h-4" />
        </div>
      </div>
      <p className="text-sm">
        <b>Average:</b> {avg} orders per {hourly ? "hour" : "day"}. <b>Best:</b> {top.map((x) => `${hourly ? dLabel(x.at) + " " : ""}${label(x.at)} (${x.orders})`).join(", ")}.
      </p>
      <p className="text-xs text-muted-foreground">Each bar is one {hourly ? "hour" : "day"}. The number on the left is orders. The blue bar is the best one. Hover a bar for orders and sales.</p>
    </div>
  )
}
