import { useState } from "react"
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

const RANGES = [{ d: 1, label: "Today (24h)" }, { d: 7, label: "7 days" }, { d: 30, label: "30 days" }]
const PAGE_LABEL: Record<string, string> = { home: "Home page", product: "Product page", collection: "Collection", cart: "Cart", search: "Search", page: "Other pages", other: "Other" }

function dur(s: number | null | undefined) {
  if (s === null || s === undefined) return "–"
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`
}
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 1000) / 10}%` : "–")

function VisitorsPage() {
  const [days, setDays] = useState(7)
  const d = useQuery(api.visits.summary, { days })
  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <PageHeader title="Visitor behavior" sub="Anonymous numbers from blackbole.top: how long people stay, where they spend time, and what they do before ordering. Counts start from the day tracking went live.">
        <div className="flex gap-1.5">
          {RANGES.map((r) => (
            <button key={r.d} onClick={() => setDays(r.d)} className={cn("rounded-full border px-3 py-1 text-sm font-medium", days === r.d ? "border-foreground bg-foreground text-background" : "hover:bg-muted")}>{r.label}</button>
          ))}
        </div>
      </PageHeader>
      {d === undefined ? <Loading /> : d === null ? <Empty title="No access" /> : d.visits === 0 ? (
        <Empty title="No visits recorded yet">Data appears here a few minutes after the tracking script goes live on the website.</Empty>
      ) : (
        <>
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
            <h2 className="font-semibold">Best hours (Bangladesh time)</h2>
            <div className="mt-3 flex h-28 items-end gap-1">
              {d.byHour.map((h, i) => {
                const max = Math.max(1, ...d.byHour.map((x) => x.visits))
                return <div key={i} className="flex flex-1 flex-col items-center gap-1" title={`${i}:00 · ${h.visits} visits · ${h.orders} orders`}><div className={cn("w-full rounded-t", h.orders ? "bg-tone-green" : "bg-tone-blue")} style={{ height: `${Math.max(2, (h.visits / max) * 100)}%` }} /><span className="text-[10px] text-muted-foreground">{i}</span></div>
              })}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">Green hours had at least one order.</p>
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
