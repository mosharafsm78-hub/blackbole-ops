import { useMemo, useState } from "react"
import { Link, createFileRoute } from "@tanstack/react-router"
import { useAction, useQuery } from "convex/react"
import { Check, Download, RefreshCw, Search } from "lucide-react"
import { toast } from "sonner"
import { api } from "@/convex/_generated/api"
import { Guard } from "@/components/app-shell"
import { Loading, PageHeader, StatusPill } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { dateTime, errMsg, startOfDayBD, taka } from "@/lib/format"
import { usePolledAction } from "@/lib/use-polled-action"
import { cn } from "@/lib/utils"

export const Route = createFileRoute("/_app/profit")({
  component: () => (
    <Guard perm="reports.view">
      <ProfitPage />
    </Guard>
  ),
})

const DAY = 86400000
const bdDate = (t: number) => new Date(t + 6 * 3600000).toISOString().slice(0, 10)
const dayStart = (s: string) => Date.parse(`${s}T00:00:00+06:00`)
type Outcome = "delivered" | "returned" | "cancelled" | "open"
const OUTCOME: Record<Outcome, { label: string; dot: string; text: string; bg: string }> = {
  delivered: { label: "Delivered", dot: "bg-tone-green", text: "text-tone-green", bg: "bg-tone-green-bg" },
  returned: { label: "Returned", dot: "bg-tone-red", text: "text-tone-red", bg: "bg-tone-red-bg" },
  cancelled: { label: "Cancelled", dot: "bg-muted-foreground", text: "text-muted-foreground", bg: "bg-muted" },
  open: { label: "Still open", dot: "bg-tone-blue", text: "text-tone-blue", bg: "bg-tone-blue-bg" },
}
/** Money with a sign and colour: green profit, red loss. */
function Money({ n, sign = false, className }: { n: number | null | undefined; sign?: boolean; className?: string }) {
  if (n === null || n === undefined) return <span className={cn("text-muted-foreground", className)}>—</span>
  const r = Math.round(n)
  return <span className={cn("tabular-nums", sign && (r > 0 ? "text-tone-green" : r < 0 ? "text-tone-red" : ""), className)}>{sign && r > 0 ? "+" : r < 0 ? "−" : ""}{taka(Math.abs(r))}</span>
}

function presets(firstDay?: string | null) {
  const today = bdDate(Date.now())
  const now = new Date(Date.now() + 6 * 3600000)
  const monthStart = `${today.slice(0, 7)}-01`
  const lastStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10)
  const lastEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10)
  return [
    { label: "This month", from: monthStart, to: today },
    { label: "Last month", from: lastStart, to: lastEnd },
    { label: "Last 7 days", from: bdDate(Date.now() - 6 * DAY), to: today },
    { label: "Yesterday", from: bdDate(Date.now() - DAY), to: bdDate(Date.now() - DAY) },
    { label: "Today", from: today, to: today },
    ...(firstDay ? [{ label: "Till now", from: firstDay, to: today }] : []),
  ]
}

function ProfitPage() {
  const firstDay = useQuery(api.profit.firstDay)
  const P = presets(firstDay)
  const [fromD, setFromD] = useState(P[0].from)
  const [toD, setToD] = useState(P[0].to)
  const from = dayStart(fromD), to = dayStart(toD) + DAY - 1
  const valid = Number.isFinite(from) && Number.isFinite(to) && from <= to
  const [data, refetch] = usePolledAction(api.profit.report, { from: valid ? from : startOfDayBD(), to: valid ? to : startOfDayBD() + DAY - 1 }, 5 * 60000)
  const refresh = useAction(api.profit.refreshSpend)
  const [busy, setBusy] = useState(false)
  const doRefresh = async () => {
    setBusy(true)
    try { await refresh({ from, to }); refetch(); toast.success("Meta spend updated") } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
  }

  return (
    <div className="mx-auto max-w-[1400px] space-y-5">
      <PageHeader title="Profit" sub="Order by order: what each order earned or lost after product cost, Pathao, packaging and Meta ads.">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void doRefresh()}><RefreshCw className={cn("size-3.5", busy && "animate-spin")} /> Refresh from Meta</Button>
        {data && <Button size="sm" variant="outline" onClick={() => downloadCsv(data)}><Download className="size-3.5" /> Download</Button>}
      </PageHeader>

      <div className="flex flex-wrap items-center gap-2">
        {P.map((p) => (
          <button key={p.label} type="button" onClick={() => { setFromD(p.from); setToD(p.to) }} className={cn("rounded-full border px-3 py-1 text-xs font-medium", fromD === p.from && toD === p.to ? "border-foreground bg-foreground text-background" : "bg-card text-muted-foreground hover:bg-accent")}>{p.label}</button>
        ))}
        <span className="mx-1 h-5 w-px bg-border" />
        <input type="date" value={fromD} max={toD} onChange={(e) => setFromD(e.target.value)} className="rounded-md border bg-card px-2 py-1 text-xs" />
        <span className="text-xs text-muted-foreground">to</span>
        <input type="date" value={toD} min={fromD} onChange={(e) => setToD(e.target.value)} className="rounded-md border bg-card px-2 py-1 text-xs" />
      </div>

      {!data ? <Loading /> : <Report d={data} />}
    </div>
  )
}

function Report({ d }: { d: any }) {
  const o = d.outcomes
  const deliveredCount = o.delivered.orders
  const lossReturns = o.returned.profit
  const lossCancels = o.cancelled.profit
  const beforeFixed = d.totals.finishedProfit - d.meta.unlinked
  const metaOk = Math.abs(d.meta.onOrders + d.meta.unlinked - d.meta.total) < 1
  const syncAcc = d.sync?.accounts?.[0]
  const accs: any[] = d.sync?.accounts ?? []
  const accBad = accs.filter((a) => a.error)
  const accNames = accs.filter((a) => !a.error).map((a) => a.name).join(" + ")
  const pend = d.pending

  return (
    <>
      {/* ---------- headline ---------- */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Hero label={d.manager ? "Net profit" : "Profit before fixed costs"} tone={(d.manager ? d.totals.netProfit : beforeFixed) >= 0 ? "green" : "red"}
          value={<Money n={d.manager ? d.totals.netProfit : beforeFixed} sign />}
          hint={<>{d.manager ? "finished orders, after every cost, Meta and fixed costs" : "finished orders, after product, Pathao, packaging and Meta"}{d.totals.costMissing > 0 && <span className="block text-tone-amber">{d.totals.costMissing} delivered orders have no purchase price in Ops, so their cost counts as ৳0</span>}</>} />
        <Hero label="Delivered sales" value={<Money n={o.delivered.revenue} />} hint={`${deliveredCount} orders delivered · ${d.totals.orders} orders in total`} />
        <Hero label="Meta spend" value={<Money n={d.meta.total} />}
          hint={<span className="inline-flex flex-wrap items-center gap-1">{metaOk && !accBad.length && <Check className="size-3 text-tone-green" />}Same as Meta Ads Manager{accNames ? ` · ${accNames}` : ""}{accBad.length > 0 && <span className="text-tone-red">· {accBad.map((a) => a.name).join(", ")} couldn&apos;t be read</span>}</span>} />
        <Hero label="Meta per delivered order" value={<Money n={deliveredCount ? d.meta.total / deliveredCount : 0} />}
          hint={`profit per delivered order: ${taka(Math.round(deliveredCount ? beforeFixed / deliveredCount : 0))}`} />
      </div>

      <div className="grid gap-4 lg:grid-cols-5">
        {/* ---------- where the money went ---------- */}
        <section className="rounded-xl border bg-card p-5 lg:col-span-3">
          <h2 className="text-sm font-semibold">Where the money went</h2>
          <p className="mb-3 text-xs text-muted-foreground">Orders placed {d.fromDay} to {d.toDay}. An order counts once it is delivered, returned or cancelled; orders still in progress are shown below and counted when they finish.</p>
          <div className="divide-y text-sm">
            <Line label="Delivered sales" sub={`${deliveredCount} orders, money customers paid incl. delivery charge`} n={o.delivered.revenue} />
            <Line label="Product cost" sub="purchase price of the pairs delivered" n={-o.delivered.productCost} />
            <Line label="Pathao on delivered" sub="Pathao's fee per parcel (delivery + COD)" n={-o.delivered.courier} />
            <Line label="Packaging" sub={`${taka(d.packaging)} per parcel`} n={-o.delivered.packaging} />
            <Line label="Meta on delivered orders" sub={`${taka(Math.round(deliveredCount ? o.delivered.meta / deliveredCount : 0))} per order`} n={-o.delivered.meta} />
            <Line label="Profit on delivered orders" n={o.delivered.profit} total />
            <Line label="Returned orders" sub={`${o.returned.orders} orders: Pathao ${taka(o.returned.courier)} + packaging ${taka(o.returned.packaging)} + Meta ${taka(o.returned.meta)}${o.returned.revenue ? ` − return charge paid ${taka(o.returned.revenue)}` : ""}`} n={lossReturns} />
            <Line label="Cancelled orders" sub={`${o.cancelled.orders} orders: Meta spent to bring them`} n={lossCancels} />
            {d.meta.unlinked > 0.5 && <Line label="Meta spend on days with no orders" sub="ads ran but no order came that day" n={-d.meta.unlinked} />}
            <Line label="Profit before fixed costs" n={beforeFixed} total />
            {d.manager && d.fixed && (
              <>
                <Line label="Fixed costs" sub={fixedSub(d)} n={-d.fixed.period} />
                <Line label="Net profit" n={d.totals.netProfit} total big />
              </>
            )}
          </div>
          {pend && pend.orders > 0 && (
            <p className="mt-2 rounded-lg bg-tone-blue-bg/50 p-2.5 text-[11px] text-muted-foreground">
              Not in this profit yet: {pend.orders} orders still in progress. Their {pend.pairs} pairs are stock ({taka(Math.round(pend.productCost))} at cost) and the {taka(Math.round(pend.metaHeld))} Meta already spent on them is held until they are delivered, returned or cancelled.
            </p>
          )}
        </section>

        {/* ---------- Meta check ---------- */}
        <section className="rounded-xl border bg-card p-5 lg:col-span-2">
          <h2 className="text-sm font-semibold">Meta spend, checked against Meta</h2>
          <p className="mb-3 text-xs text-muted-foreground">Every taka Meta charged in these days, and where it went.</p>
          <div className="space-y-2 text-sm">
            {(["delivered", "returned", "cancelled", "open"] as Outcome[]).map((k) => (
              <div key={k} className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2"><span className={cn("size-2 rounded-full", OUTCOME[k].dot)} />{OUTCOME[k].label} orders <span className="text-xs text-muted-foreground">({o[k].orders})</span></span>
                <Money n={o[k].meta} />
              </div>
            ))}
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2"><span className="size-2 rounded-full bg-tone-amber" />Days with no orders</span>
              <Money n={d.meta.unlinked} />
            </div>
            <div className="flex items-center justify-between gap-2 border-t pt-2 font-semibold">
              <span>Total = Meta Ads Manager</span><Money n={d.meta.total} />
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-lg border p-2.5"><div className="text-muted-foreground">Exact campaign</div><div className="mt-0.5 text-sm font-semibold"><Money n={d.meta.onCampaign} /></div><div className="text-muted-foreground">{d.meta.campaignOrders} orders with the ad in their link</div></div>
            <div className="rounded-lg border p-2.5"><div className="text-muted-foreground">Shared that day</div><div className="mt-0.5 text-sm font-semibold"><Money n={d.meta.onOrders - d.meta.onCampaign} /></div><div className="text-muted-foreground">{d.meta.sharedOrders} orders with no ad in their link</div></div>
          </div>
          <div className="mt-3 rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
            <p>Every order comes from Meta. A website order with the ad campaign in its link gets that campaign's spend for the day, shared equally between that campaign's orders. The rest of the day's spend is shared equally by that day's other orders: website orders without a campaign ({d.meta.websiteNoCampaign}) and Messenger, WhatsApp, Facebook and phone orders ({d.meta.chatOrders}).</p>
            <p className="mt-1.5">Meta data updated {d.sync?.at ? dateTime(d.sync.at) : "—"}{accs.length <= 1 && syncAcc?.timezone ? ` · account time ${syncAcc.timezone}` : ""}.</p>
            {accs.length > 1 && accs.map((a) => (
              <p key={a.id} className={cn("mt-1", a.error && "text-tone-red")}>
                {a.name}: {a.error ? `couldn't be read (${a.error}). Its spend from earlier reads is kept.` : a.currency && a.currency !== "BDT" ? `${a.currency} ${a.total?.toLocaleString("en-US")} at ৳${a.rate} per ${a.currency === "USD" ? "$1" : a.currency}${a.rateAssumed ? " (Ops' usual rate; set the real one in Settings → Meta Ads)" : ""} = ${taka(Math.round(a.taka ?? 0))}` : `${taka(Math.round(a.taka ?? a.total ?? 0))}`}{a.timezone ? ` · account time ${a.timezone}` : ""}
              </p>
            ))}
          </div>
          {d.meta.unlinkedCampaigns.length > 0 && (
            <details className="mt-3 text-xs">
              <summary className="cursor-pointer font-medium">Spend on days with no orders ({d.meta.unlinkedCampaigns.length} campaigns)</summary>
              <ul className="mt-2 space-y-1">
                {d.meta.unlinkedCampaigns.map((c: any) => <li key={c.id} className="flex justify-between gap-3"><span className="truncate" title={c.name}>{c.name}</span><Money n={c.spend} /></li>)}
              </ul>
            </details>
          )}
        </section>
      </div>

      {d.cash && <CashFlow d={d} beforeFixed={beforeFixed} />}

      {/* ---------- by outcome ---------- */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {(["delivered", "returned", "cancelled", "open"] as Outcome[]).map((k) => {
          const x = o[k]
          return (
            <div key={k} className="rounded-xl border bg-card p-4">
              <div className="flex items-center justify-between">
                <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-semibold", OUTCOME[k].bg, OUTCOME[k].text)}><span className={cn("size-1.5 rounded-full", OUTCOME[k].dot)} />{OUTCOME[k].label}</span>
                <span className="text-xl font-semibold tabular-nums">{x.orders}</span>
              </div>
              <dl className="mt-3 space-y-1 text-xs">
                <Row k="Meta spent" v={<Money n={x.meta} />} />
                <Row k="Meta per order" v={<Money n={x.orders ? x.meta / x.orders : 0} />} />
                <Row k="Pathao" v={<Money n={x.courier} />} />
                <Row k={k === "open" ? "Profit" : k === "delivered" ? "Profit" : "Loss"} v={k === "open" ? <span className="text-muted-foreground">when finished</span> : <Money n={x.profit} sign className="font-semibold" />} />
                {k === "open" && pend?.expectedProfit != null && <Row k="Likely, if they go like the rest" v={<Money n={pend.expectedProfit} sign />} />}
              </dl>
            </div>
          )
        })}
      </div>

      {pend && pend.orders > 0 && <InProgress p={pend} />}
      <LosingMoney rows={d.products} />
      <Products rows={d.products} />
      <Orders rows={d.orders} total={d.ordersTotal} />
    </>
  )
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
/** Where the fixed costs come from: the Accounts book for months recorded there, the Settings estimate for the rest. */
function fixedSub(d: any) {
  const months: string[] = []
  for (let m = d.fromDay.slice(0, 7); m <= d.toDay.slice(0, 7);) {
    months.push(m)
    const [y, mo] = m.split("-").map(Number)
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`
  }
  const booked = months.filter((m) => d.fixed.booked?.[m] != null), est = months.filter((m) => d.fixed.booked?.[m] == null)
  const names = (ms: string[]) => ms.length > 3 ? `${ms.length} months` : ms.map((m) => MON[Number(m.slice(5)) - 1]).join(", ")
  if (!est.length) return "salary, rent and other, as recorded in the Accounts book"
  const e = `${taka(d.fixed.month)} a month from Settings (estimate)`
  return booked.length ? `Accounts book for ${names(booked)}; ${e} for ${names(est)}` : `salary, rent and other: ${e}, for these ${Math.round((d.to - d.from) / DAY)} days`
}

/** Money that really came in and went out in these days (cash), next to the profit, and what makes them differ. */
function CashFlow({ d, beforeFixed }: { d: any; beforeFixed: number }) {
  const c = d.cash, b = c.bridge
  const fixed = d.manager && d.fixed ? d.fixed.period : 0
  const net = d.manager ? c.net : c.netBeforeFixed
  const usd = (d.sync?.accounts ?? []).find((a: any) => a.currency && a.currency !== "BDT" && !a.error)
  return (
    <section className="rounded-xl border bg-card p-5">
      <h2 className="text-sm font-semibold">Cash in and out</h2>
      <p className="mb-3 text-xs text-muted-foreground">Money that actually came in and left the business from {d.fromDay} to {d.toDay}, including stock bought and every taka of Meta.</p>
      <div className="grid gap-x-8 lg:grid-cols-2">
        <div className="divide-y text-sm">
          <Line label="Pathao paid us" sub={`${c.pathao.payouts} payouts, ${c.pathao.parcels} parcels, after Pathao's fees of ${taka(Math.round(c.pathao.fees))}`} n={c.pathao.received} />
          <Line label="Paid in advance" sub="bKash and card payments on these days' orders" n={c.prepaid} />
          <Line label="Outlet sales" sub={`${c.outlet.pairs} pairs sold at the outlets`} n={c.outlet.revenue} />
          <Line label="Paid to suppliers" sub={`${c.suppliers.payments} payments for stock`} n={-c.suppliers.paid} />
          <Line label="Meta, all of it" sub={`incl. orders still in progress and pre-orders${usd ? `; dollars at ৳${usd.rate} per $1` : ""}`} n={-c.meta} />
          <Line label="Packaging" sub={`${taka(d.packaging)} for every parcel sent (estimate)`} n={-c.packaging} />
          {fixed > 0 && <Line label="Fixed costs" sub={fixedSub(d)} n={-fixed} />}
          <Line label="Net cash" n={net} total big />
        </div>
        <div className="mt-4 lg:mt-0">
          <div className="text-xs font-medium text-muted-foreground">Why cash and profit differ</div>
          <div className="mt-1 divide-y text-xs">
            <Line label={d.manager ? "Net profit" : "Profit before fixed costs"} n={d.manager ? d.totals.netProfit : beforeFixed} total />
            <Line label="Pairs bought, not sold yet" sub="paid to suppliers minus the cost of pairs sold; still stock" n={b.stockNotSold} />
            <Line label="Meta on orders not finished" sub="in progress and pre-orders; counted in profit when they finish" n={b.metaHeld} />
            <Line label="Outlet sales" sub="profit on outlet sales; the profit above is online orders" n={b.outletProfit} />
            <Line label="Boxes on parcels still on the way" n={b.packOnTheWay} />
            <Line label="Pathao payout timing" sub="Pathao pays a few days after delivery, so some payouts are for earlier orders" n={b.salesTiming} />
            <Line label="Net cash" n={net} total />
          </div>
          <p className="mt-2 text-[11px] text-muted-foreground">
            Pathao still owes {taka(Math.round(c.pathao.owed))} on {c.pathao.owedInvoices} unpaid invoices. Purchases made in these days: {taka(Math.round(c.purchases.total))}, {taka(Math.round(c.purchases.due))} still to pay suppliers.
          </p>
        </div>
      </div>
    </section>
  )
}

/** Orders not finished yet: nothing here is profit. What is tied up in them, by where they are. */
function InProgress({ p }: { p: any }) {
  const STAGE: [string, string, string][] = [["waiting", "Not shipped yet", "pending, approved, on hold"], ["preorder", "Pre-orders", "waiting for the pairs to arrive"], ["shipped", "With Pathao", "on the way to the customer"]]
  const pct = (n: number | null) => (n == null ? "—" : `${Math.round(n * 100)}%`)
  return (
    <section className="rounded-xl border bg-card p-5">
      <h2 className="text-sm font-semibold">Still in progress: not profit yet</h2>
      <p className="mb-3 text-xs text-muted-foreground">Pairs in these orders are still stock. Meta already spent on them is held here and moves into profit or loss when each order is delivered, returned or cancelled.</p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr className="border-b text-right"><th className="py-2 text-left font-medium">Where</th><th className="px-3 py-2 font-medium">Orders</th><th className="px-3 py-2 font-medium">Pairs</th><th className="px-3 py-2 font-medium">Order value</th><th className="px-3 py-2 font-medium">Pairs at cost</th><th className="py-2 font-medium">Meta held</th></tr>
          </thead>
          <tbody>
            {STAGE.filter(([k]) => p.stages[k]).map(([k, label, sub]) => {
              const x = p.stages[k]
              return (
                <tr key={k} className="border-b text-right">
                  <td className="py-2 text-left"><div>{label}</div><div className="text-[11px] text-muted-foreground">{sub}</div></td>
                  <td className="px-3 py-2 tabular-nums">{x.orders}</td><td className="px-3 py-2 tabular-nums">{x.pairs}</td>
                  <td className="px-3 py-2"><Money n={x.value} /></td><td className="px-3 py-2"><Money n={x.productCost} /></td><td className="py-2"><Money n={x.meta} /></td>
                </tr>
              )
            })}
            <tr className="text-right font-semibold">
              <td className="py-2 text-left">Total</td><td className="px-3 py-2 tabular-nums">{p.orders}</td><td className="px-3 py-2 tabular-nums">{p.pairs}</td>
              <td className="px-3 py-2"><Money n={p.value} /></td><td className="px-3 py-2"><Money n={p.productCost} /></td><td className="py-2"><Money n={p.metaHeld} /></td>
            </tr>
          </tbody>
        </table>
      </div>
      {p.preorderCancelled?.orders > 0 && (
        <p className="mt-3 text-xs text-muted-foreground">Pre-orders include {p.preorderCancelled.orders} cancelled before the pairs arrived: no pairs or sale, and their <Money n={p.preorderCancelled.meta} /> Meta counts as a loss only once the pairs arrive.</p>
      )}
      <p className="mt-3 text-xs text-muted-foreground">
        {p.expectedProfit == null
          ? "Too few finished orders in these days to say what these are likely to leave."
          : <>If they finish the way this period&apos;s finished orders did ({pct(p.basis.deliveredShare)} of parcels delivered, {pct(p.basis.cancelledShare)} of orders cancelled), they are likely to leave <Money n={p.expectedProfit} sign className="font-semibold" /> after product, Pathao, packaging and the Meta held. This is an estimate, not profit.</>}
      </p>
    </section>
  )
}

function Hero({ label, value, hint, tone }: { label: string; value: React.ReactNode; hint?: React.ReactNode; tone?: "green" | "red" }) {
  return (
    <div className={cn("rounded-xl border bg-card p-4", tone === "green" && "border-tone-green/30 bg-tone-green-bg/40", tone === "red" && "border-tone-red/30 bg-tone-red-bg/40")}>
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-semibold tracking-tight">{value}</div>
      {hint && <div className="mt-1 text-[11px] text-muted-foreground">{hint}</div>}
    </div>
  )
}
function Line({ label, sub, n, total, big }: { label: string; sub?: string; n: number; total?: boolean; big?: boolean }) {
  return (
    <div className={cn("flex items-center justify-between gap-4 py-2", total && "font-semibold", big && "text-base")}>
      <div className="min-w-0"><div>{label}</div>{sub && <div className="truncate text-[11px] font-normal text-muted-foreground">{sub}</div>}</div>
      <Money n={n} sign={total} className={cn(!total && n < 0 && "text-foreground/80")} />
    </div>
  )
}
const Row = ({ k, v }: { k: string; v: React.ReactNode }) => <div className="flex justify-between gap-2"><dt className="text-muted-foreground">{k}</dt><dd>{v}</dd></div>

// ---------- losing money ----------
/** The one thing that costs this product the most money in these days, in plain words. */
function whyLosing(p: any): { text: string; n: number } {
  const parcels = p.delivered + p.returned
  const beforeMeta = (p.deliveredProfit ?? 0) + (p.deliveredMeta ?? 0)
  const parts: { text: string; n: number }[] = []
  if ((p.deliveredProfit ?? 0) < 0) {
    const perPair = p.delivered ? (p.deliveredRevenue ?? 0) / p.delivered : 0
    parts.push(p.delivered && beforeMeta < 0
      ? { text: perPair < 200 ? "Delivered for ৳0 or almost nothing: check for exchange or gift orders" : `Price too low: ${taka(Math.round(perPair))} a pair doesn't cover cost, Pathao and box`, n: p.deliveredProfit }
      : { text: `High Meta: ${taka(Math.round(p.deliveredMeta / Math.max(1, p.delivered)))} per delivered pair, more than the ${taka(Math.round(beforeMeta / Math.max(1, p.delivered)))} a pair leaves`, n: p.deliveredProfit })
  }
  if ((p.returnLoss ?? 0) < 0) parts.push({ text: `High returns: ${p.returned} of ${parcels} parcels came back (${Math.round((p.returned / Math.max(1, parcels)) * 100)}%)`, n: p.returnLoss })
  if ((p.cancelLoss ?? 0) < 0) parts.push({ text: `Cancels: ${p.cancelled} cancelled, Meta spent on them`, n: p.cancelLoss })
  parts.sort((a, b) => a.n - b.n)
  return parts[0] ?? { text: "", n: 0 }
}

function LosingMoney({ rows }: { rows: any[] }) {
  const [all, setAll] = useState(false)
  const losers = useMemo(() => rows.filter((p) => p.profit < 0).sort((a, b) => a.profit - b.profit), [rows])
  if (!losers.length) return null
  const shown = all ? losers : losers.slice(0, 8)
  const lost = losers.reduce((t, p) => t + p.profit, 0)
  return (
    <section className="rounded-xl border bg-card">
      <div className="border-b px-5 py-3">
        <h2 className="text-sm font-semibold">Losing money</h2>
        <p className="text-xs text-muted-foreground">{losers.length} products lost <Money n={-lost} /> on finished orders in these days. Biggest loss first, with what costs each one most.</p>
      </div>
      <div className="divide-y text-sm">
        {shown.map((p) => {
          const why = whyLosing(p)
          return (
            <div key={p.name} className="flex items-center justify-between gap-4 px-5 py-2">
              <div className="min-w-0">
                <div className="truncate" title={p.name}>{p.name}</div>
                <div className="truncate text-[11px] text-muted-foreground">{why.text ? `${why.text}: ${taka(Math.round(-why.n))}` : ""} · {p.delivered} delivered, {p.returned} returned, {p.cancelled} cancelled</div>
              </div>
              <Money n={p.profit} sign className="shrink-0 font-semibold" />
            </div>
          )
        })}
      </div>
      {losers.length > 8 && <button type="button" onClick={() => setAll(!all)} className="w-full border-t py-2 text-xs font-medium text-primary hover:bg-muted/30">{all ? "Show top 8" : `Show all ${losers.length}`}</button>}
    </section>
  )
}

// ---------- products ----------
function Products({ rows }: { rows: any[] }) {
  const [sort, setSort] = useState<"profit" | "loss" | "sold">("profit")
  const [all, setAll] = useState(false)
  const sorted = useMemo(() => [...rows].sort((a, b) => sort === "profit" ? b.profit - a.profit : sort === "loss" ? a.profit - b.profit : b.delivered - a.delivered), [rows, sort])
  const shown = all ? sorted : sorted.slice(0, 15)
  return (
    <section className="rounded-xl border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3">
        <div><h2 className="text-sm font-semibold">By product</h2><p className="text-xs text-muted-foreground">An order's costs are shared between its pairs by price. Pairs in progress aren&apos;t in the money yet.</p></div>
        <div className="flex rounded-md border p-0.5 text-xs">
          {([["profit", "Most profit"], ["loss", "Most loss"], ["sold", "Most sold"]] as const).map(([k, l]) => (
            <button key={k} type="button" onClick={() => setSort(k)} className={cn("rounded px-2 py-0.5", sort === k ? "bg-foreground text-background" : "text-muted-foreground")}>{l}</button>
          ))}
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr className="border-b text-right">
              <th className="px-5 py-2 text-left font-medium">Product</th>
              <th className="px-3 py-2 font-medium">Delivered</th><th className="px-3 py-2 font-medium">Returned</th><th className="px-3 py-2 font-medium">Cancelled</th><th className="px-3 py-2 font-medium" title="pairs in orders still in progress: not in profit yet">In progress</th>
              <th className="px-3 py-2 font-medium">Sales</th><th className="px-3 py-2 font-medium">Product cost</th><th className="px-3 py-2 font-medium">Pathao + box</th>
              <th className="px-3 py-2 font-medium">Meta</th><th className="px-3 py-2 font-medium">Profit</th><th className="px-5 py-2 font-medium">Per delivered pair</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.name} className="border-b last:border-0 text-right hover:bg-muted/30">
                <td className="max-w-[320px] truncate px-5 py-2 text-left" title={p.name}>{p.name}</td>
                <td className="px-3 py-2 tabular-nums text-tone-green">{p.delivered || "—"}</td>
                <td className="px-3 py-2 tabular-nums text-tone-red">{p.returned || "—"}</td>
                <td className="px-3 py-2 tabular-nums text-muted-foreground">{p.cancelled || "—"}</td>
                <td className="px-3 py-2 tabular-nums text-tone-blue">{p.open || "—"}</td>
                <td className="px-3 py-2"><Money n={p.revenue} /></td>
                <td className="px-3 py-2"><Money n={p.productCost} /></td>
                <td className="px-3 py-2"><Money n={p.courier + p.packaging} /></td>
                <td className="px-3 py-2"><Money n={p.meta} /></td>
                <td className="px-3 py-2 font-semibold"><Money n={p.profit} sign /></td>
                <td className="px-5 py-2"><Money n={p.delivered ? p.profit / p.delivered : null} sign /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > 15 && <button type="button" onClick={() => setAll(!all)} className="w-full border-t py-2 text-xs font-medium text-primary hover:bg-muted/30">{all ? "Show top 15" : `Show all ${rows.length} products`}</button>}
    </section>
  )
}

// ---------- orders ----------
function Orders({ rows, total }: { rows: any[]; total?: number }) {
  const [tab, setTab] = useState<"all" | Outcome>("all")
  const [from, setFrom] = useState<"all" | "ads" | "chat">("all")
  const [q, setQ] = useState("")
  const [page, setPage] = useState(0)
  const filtered = useMemo(() => {
    const w = q.trim().toLowerCase()
    return rows.filter((r) => (tab === "all" || r.outcome === tab)
      && (from === "all" || (from === "ads" ? !!r.campaign : !r.campaign))
      && (!w || `${r.invoice} ${r.customer} ${r.items.join(" ")} ${r.campaign ?? ""}`.toLowerCase().includes(w)))
  }, [rows, tab, from, q])
  const per = 50
  const shown = filtered.slice(page * per, page * per + per)
  const count = (k: "all" | Outcome) => k === "all" ? rows.length : rows.filter((r) => r.outcome === k).length
  const sum = (k: string) => filtered.reduce((t, r) => t + (r[k] ?? 0), 0)

  return (
    <section className="rounded-xl border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3">
        <div><h2 className="text-sm font-semibold">Order by order</h2><p className="text-xs text-muted-foreground">Pathao's own fee, the purchase price of each size, and the Meta spend of the campaign that brought the order.</p>{total != null && total > rows.length && <p className="text-xs text-tone-amber">Showing the newest {rows.length.toLocaleString("en-US")} of {total.toLocaleString("en-US")} orders (totals above use all of them). Pick shorter dates to list or download every order.</p>}</div>
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
          <input value={q} onChange={(e) => { setQ(e.target.value); setPage(0) }} placeholder="Order, customer, product, campaign" className="w-full rounded-md border bg-background py-1.5 pl-8 pr-2 text-sm" />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-b px-5 py-2.5">
        {(["all", "delivered", "returned", "cancelled", "open"] as const).map((k) => (
          <button key={k} type="button" onClick={() => { setTab(k); setPage(0) }} className={cn("rounded-full border px-2.5 py-0.5 text-xs", tab === k ? "border-foreground bg-foreground text-background" : "text-muted-foreground hover:bg-accent")}>
            {k === "all" ? "All" : OUTCOME[k].label} <span className="opacity-70">{count(k)}</span>
          </button>
        ))}
        <span className="mx-1 h-4 w-px bg-border" />
        {([["all", "Any source"], ["ads", "Exact campaign"], ["chat", "Shared from the day"]] as const).map(([k, l]) => (
          <button key={k} type="button" onClick={() => { setFrom(k); setPage(0) }} className={cn("rounded-full border px-2.5 py-0.5 text-xs", from === k ? "border-foreground bg-foreground text-background" : "text-muted-foreground hover:bg-accent")}>{l}</button>
        ))}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr className="border-b text-right">
              <th className="px-5 py-2 text-left font-medium">Order</th><th className="px-3 py-2 text-left font-medium">Products</th><th className="px-3 py-2 text-left font-medium">Came from</th>
              <th className="px-3 py-2 text-left font-medium">Status</th><th className="px-3 py-2 font-medium">Sales</th><th className="px-3 py-2 font-medium">Product</th>
              <th className="px-3 py-2 font-medium">Pathao</th><th className="px-3 py-2 font-medium">Box</th><th className="px-3 py-2 font-medium">Meta</th><th className="px-5 py-2 font-medium">Profit</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id} className="border-b align-top last:border-0 text-right hover:bg-muted/30">
                <td className="whitespace-nowrap px-5 py-2 text-left">
                  <Link to="/order" search={{ id: r.id }} className="font-semibold text-tone-blue hover:underline">{r.invoice}</Link>
                  <div className="text-[11px] text-muted-foreground">{dateTime(r.createdAt)}</div>
                </td>
                <td className="max-w-[260px] px-3 py-2 text-left">
                  {r.items.map((i: string, k: number) => <div key={k} className="truncate" title={i}>{i}</div>)}
                  <div className="text-[11px] text-muted-foreground">{r.customer}</div>
                </td>
                <td className="max-w-[200px] px-3 py-2 text-left text-xs">
                  {r.campaign ? <><div className="truncate font-medium" title={r.campaign}>{r.campaign}</div><div className="text-muted-foreground">Meta ad</div></>
                    : <><div>{r.source}</div><div className="text-muted-foreground">{r.meta > 0 ? "Meta · shared from the day" : r.source === "Website" ? "no campaign in link" : "typed in by team"}</div></>}
                </td>
                <td className="px-3 py-2 text-left"><StatusPill status={r.status} /></td>
                <td className="px-3 py-2"><Money n={r.outcome === "delivered" || r.revenue ? r.revenue : null} />{r.outcome !== "delivered" && <div className="text-[11px] text-muted-foreground">order {taka(r.value)}</div>}</td>
                <td className="px-3 py-2">{r.cogs ? <Money n={r.cogs} /> : <span className="text-muted-foreground">{r.outcome === "returned" ? "back in stock" : "—"}</span>}{r.costMissing && <div className="text-[11px] text-tone-amber">price missing</div>}</td>
                <td className="px-3 py-2">{r.courier ? <Money n={r.courier} /> : <span className="text-muted-foreground">—</span>}{r.courierNote === "booked" && <div className="text-[11px] text-tone-amber">not invoiced yet</div>}</td>
                <td className="px-3 py-2">{r.packaging ? <Money n={r.packaging} /> : <span className="text-muted-foreground">—</span>}</td>
                <td className="px-3 py-2">{r.meta ? <Money n={r.meta} /> : <span className="text-muted-foreground">৳0</span>}</td>
                <td className="px-5 py-2 font-semibold">{r.profit === null ? <span className="text-xs font-normal text-muted-foreground">open</span> : <Money n={r.profit} sign />}</td>
              </tr>
            ))}
            {shown.length === 0 && <tr><td colSpan={10} className="px-5 py-8 text-center text-sm text-muted-foreground">No orders here.</td></tr>}
          </tbody>
          {filtered.length > 0 && (
            <tfoot>
              <tr className="border-t bg-muted/40 text-right text-xs font-semibold">
                <td className="px-5 py-2 text-left" colSpan={4}>{filtered.length} orders</td>
                <td className="px-3 py-2"><Money n={sum("revenue")} /></td><td className="px-3 py-2"><Money n={sum("cogs")} /></td>
                <td className="px-3 py-2"><Money n={sum("courier")} /></td><td className="px-3 py-2"><Money n={sum("packaging")} /></td>
                <td className="px-3 py-2"><Money n={sum("meta")} /></td><td className="px-5 py-2"><Money n={sum("profit")} sign /></td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {filtered.length > per && (
        <div className="flex items-center justify-between border-t px-5 py-2 text-xs">
          <span className="text-muted-foreground">{page * per + 1}–{Math.min(filtered.length, page * per + per)} of {filtered.length}</span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
            <Button size="sm" variant="outline" disabled={(page + 1) * per >= filtered.length} onClick={() => setPage(page + 1)}>Next</Button>
          </div>
        </div>
      )}
    </section>
  )
}

function downloadCsv(d: any) {
  const head = ["Order", "Date", "Customer", "Products", "Source", "Campaign", "Status", "Order value", "Sales", "Product cost", "Pathao", "Packaging", "Meta", "Profit"]
  const esc = (x: unknown) => `"${String(x ?? "").replace(/"/g, '""')}"`
  const lines = d.orders.map((r: any) => [r.invoice, bdDate(r.createdAt), r.customer, r.items.join(" | "), r.source, r.campaign ?? "", r.status, r.value, r.revenue, r.cogs, r.courier, r.packaging, r.meta, r.profit ?? ""].map(esc).join(","))
  const blob = new Blob([[head.map(esc).join(","), ...lines].join("\n")], { type: "text/csv" })
  const a = document.createElement("a")
  a.href = URL.createObjectURL(blob)
  a.download = `profit-${d.fromDay}-to-${d.toDay}.csv`
  a.click()
}
