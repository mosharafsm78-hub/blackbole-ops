import { useEffect, useState } from "react"
import { Link, createFileRoute } from "@tanstack/react-router"
import { useAction, useMutation, useQuery } from "convex/react"
import { RefreshCw, X } from "lucide-react"
import { toast } from "sonner"
import { api } from "@/convex/_generated/api"
import type { Id } from "@/convex/_generated/dataModel"
import { Guard } from "@/components/app-shell"
import { Loading, PageHeader, Pill, Stat } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { dateTime, errMsg, taka } from "@/lib/format"
import { cn } from "@/lib/utils"

export const Route = createFileRoute("/_app/mission")({
  component: () => (
    <Guard perm="orders.view">
      <Mission />
    </Guard>
  ),
})

const bdToday = () => new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 10)
const fullDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
const dayName = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "2-digit", month: "short", timeZone: "UTC" })
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—")
const hourName = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "AM" : "PM"}`
function Fact({ k, v }: { k: string; v: React.ReactNode }) {
  return <div><span className="text-muted-foreground">{k}: </span><span className="font-medium tabular-nums">{v}</span></div>
}

function Mission() {
  const conf = useQuery(api.mission.config)
  const data = useQuery(api.mission.overview)
  const [setup, setSetup] = useState(false)
  const [login, setLogin] = useState(false)

  if (conf === undefined || data === undefined) return <Loading />
  if (conf === null || data === null) return <p className="text-sm text-muted-foreground">You don't have access to this page.</p>

  const p = conf.partner
  return (
    <div className="space-y-5">
      <PageHeader
        title={conf.cfg?.name ?? "Operation Delta Force"}
        sub={data.setUp ? `${conf.products.map((x) => x.name.replace(/^BlackBole\s+/i, "")).join(", ") || "no products yet"} · ships from ${conf.locationName ?? "—"}` : "Set up the mission to start tracking it."}
      >
        {data.setUp && !data.active && <Pill tone="gray">Paused</Pill>}
        {conf.canEdit && <Button variant="outline" size="sm" onClick={() => setSetup(true)}>Mission settings</Button>}
      </PageHeader>

      {/* Mission dates: one clear line */}
      {data.setUp && (() => {
        const today = bdToday(), days = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000)
        const total = data.endDay ? days(data.startDay, data.endDay) + 1 : null
        const n = days(data.startDay, today) + 1
        const where = today < data.startDay ? "Not started yet" : data.endDay && today > data.endDay ? "Ended" : total ? `Day ${n} of ${total}` : `Day ${n}`
        return (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 rounded-lg border bg-card px-4 py-3 text-sm">
            <span><span className="text-muted-foreground">Started </span><span className="font-semibold">{fullDay(data.startDay)}</span></span>
            <span><span className="text-muted-foreground">Ends </span><span className="font-semibold">{data.endDay ? fullDay(data.endDay) : "No end date"}</span></span>
            <Pill tone={where === "Ended" ? "gray" : "teal"}>{where}</Pill>
          </div>
        )
      })()}

      {/* Pathao account: one line, only while something needs doing */}
      {data.setUp && (!p || !p.ready) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-tone-amber/40 bg-tone-amber-bg px-4 py-3 text-sm">
          <span>
            {!p ? "The mission's own Pathao account isn't added yet." : !p.login ? "Connect the new Pathao account: paste its API keys once." : "Pick the Pathao pickup store for the mission."}
            {" "}Until then, mission orders use the Dhaka warehouse's usual Pathao.
          </span>
          {conf.canLogin && <Button size="sm" onClick={() => setLogin(true)}>Connect Pathao account</Button>}
        </div>
      )}

      {!data.setUp ? (
        conf.canEdit ? <Button onClick={() => setSetup(true)}>Set up the mission</Button> : null
      ) : (
        <Body data={data} canProfit={conf.canProfit} partnerName={p?.ready ? `${p.name} · ${p.login}` : null} onLogin={conf.canLogin ? () => setLogin(true) : undefined} />
      )}

      {setup && <SetupDialog conf={conf} onClose={() => setSetup(false)} />}
      {login && <LoginDialog partner={p} onClose={() => setLogin(false)} />}
    </div>
  )
}

type Overview = Extract<NonNullable<ReturnType<typeof useQuery<typeof api.mission.overview>>>, { setUp: true }>

function Body({ data, canProfit, partnerName, onLogin }: { data: Overview; canProfit: boolean; partnerName: string | null; onLogin?: () => void }) {
  const t = data.todayRow
  const r = data.rule
  return (
    <>
      <section>
        <h2 className="mb-2 text-sm font-semibold">Today</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Orders today" value={t.orders} hint={`${t.pairs} pairs · ${taka(t.value)}`} />
          <Stat label="Confirmed today" value={t.confirmed} hint={`${t.cancelled} cancelled · ${data.now.waiting} waiting now`} tone={data.now.waiting ? "amber" : undefined} />
          <Stat
            label="Confirmed within 5 min"
            value={r.orders ? pct(r.within5, r.orders) : "—"}
            hint={r.orders ? `${r.within5} of ${r.orders} orders since 10 AM${r.avgMinutes != null ? ` · avg ${r.avgMinutes} min` : ""}` : "Orders from 10 AM to midnight"}
            tone={r.orders && r.within5 < r.orders ? "red" : r.orders ? "green" : undefined}
          />
          <Stat label="Handed to Pathao today" value={data.now.shippedToday} hint={`${data.now.packed} packed, waiting for pickup · ${data.now.toPack} to pack`} />
        </div>
        {data.overdueCount > 0 && (
          <div className="mt-3 rounded-lg border border-tone-red/30 bg-card p-3 text-sm">
            <div className="mb-1 font-medium text-tone-red">{data.overdueCount} {data.overdueCount === 1 ? "order is" : "orders are"} waiting more than 5 minutes</div>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {data.overdue.map((o) => (
                <Link key={o.id} to="/order" search={{ id: o.id }} className="text-tone-blue hover:underline">
                  {o.invoice} · {o.customer} · {o.waitingMin < 120 ? `${o.waitingMin} min` : `${Math.round(o.waitingMin / 60)} h`}
                </Link>
              ))}
            </div>
          </div>
        )}
        {data.offAccountCount > 0 && (
          <div className="mt-2 rounded-lg border border-tone-amber/40 bg-card p-3 text-sm">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">{data.offAccountCount} mission {data.offAccountCount === 1 ? "order is" : "orders are"} not on the mission's Pathao account</span>
              {data.movable.length > 0 && <MoveButton ids={data.movable} />}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {data.offAccount.map((o) => (
                <Link key={o.id} to="/order" search={{ id: o.id }} className="text-tone-blue hover:underline">{o.invoice} · {o.why}</Link>
              ))}
            </div>
          </div>
        )}
        {data.now.bookFailed > 0 && (
          <p className="mt-2 text-sm text-tone-red">{data.now.bookFailed} mission {data.now.bookFailed === 1 ? "order" : "orders"} couldn't be booked on Pathao. Open Orders and filter by the error to retry.</p>
        )}
      </section>

      <DispatchLog d={data.dispatch} today={data.today} />

      <section>
        <h2 className="mb-2 text-sm font-semibold">Whole mission</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Orders" value={data.totals.orders} hint={`${data.totals.pairs} pairs · ${data.totals.confirmed} confirmed · ${data.totals.cancelled} cancelled`} />
          <Stat label="Delivered" value={data.totals.delivered} hint={`${data.totals.returned} returned · ${data.totals.inTransit} on the way${data.totals.deliveryRate != null ? ` · ${data.totals.deliveryRate}% delivered` : ""}`} tone="green" />
          <Stat
            label="Cash Pathao collected"
            value={taka(data.totals.codCollected)}
            hint={`From ${data.totals.delivered} delivered orders worth ${taka(data.totals.deliveredValue)}${data.totals.deliveredValue - data.totals.codCollected >= 1 ? ` (${taka(data.totals.deliveredValue - data.totals.codCollected)} was paid online before delivery)` : ""}`}
          />
          <Stat
            label="Paid to us by Pathao"
            value={taka(data.account ? data.account.paidAmount : data.totals.payout)}
            hint={data.account
              ? `${data.account.paid} payouts on BlackBole 2.0${data.account.fromParcels ? ` (${data.account.fromParcels} added up from Pathao's paid parcels, as Pathao doesn't share those sheets yet)` : ""}${data.account.lastPaidAt ? `, last on ${new Date(data.account.lastPaidAt + 6 * 3600000).toISOString().slice(8, 10)} Dec` : ""}${data.totals.unpaidParcels ? ` · not paid yet for ${data.totals.unpaidParcels} delivered (${taka(data.totals.unpaidCash)})` : ""}`
              : `${data.totals.paidParcels} parcels paid`}
          />
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          {partnerName ? <>Booked on {partnerName}.</> : <>Mission Pathao account not connected{onLogin ? <> — <button className="text-tone-blue hover:underline" onClick={onLogin}>connect it</button></> : null}.</>}
        </p>
      </section>

      {canProfit && <Profit names={Object.fromEntries(data.stock.map((x) => [x.productId, x.product]))} />}

      <section>
        <h2 className="mb-2 text-sm font-semibold">By product</h2>
        <div className="grid gap-3 xl:grid-cols-2">
          {data.stock.map((s) => {
            const real = s.sizes.reduce((x, z) => x + z.real, 0)
            const held = s.sizes.reduce((x, z) => x + z.reserved, 0)
            const a = s.all, td = s.today
            return (
              <div key={s.productId} className="rounded-lg border bg-card p-3">
                <div className="mb-2 flex items-baseline justify-between gap-2">
                  <div className="font-medium">{s.product.replace(/^BlackBole\s+/i, "")}</div>
                  <div className="text-xs text-muted-foreground">{taka(s.price)} · {real + held} pairs in the warehouse ({real} free to sell, {held} held for orders)</div>
                </div>
                <div className="mb-2 grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs sm:grid-cols-4">
                  <Fact k="Today" v={`${td.orders} orders · ${td.pairs} pairs`} />
                  <Fact k="Confirmed today" v={`${td.confirmed} · ${td.cancelled} cancelled`} />
                  <Fact k="Packed / sent" v={`${a.packed} / ${a.shipped}`} />
                  <Fact k="Waiting / to pack" v={`${a.waiting} / ${a.toPack}`} />
                  <Fact k="All orders" v={`${a.orders} · ${a.pairs} pairs`} />
                  <Fact k="Delivered" v={`${a.delivered} · ${a.returned} returned`} />
                  <Fact k="Cancelled" v={`${a.cancelled}`} />
                  <Fact k="Cash collected" v={taka(a.codCollected)} />
                </div>
                <table className="w-full text-sm tabular-nums">
                  <thead className="text-left text-xs text-muted-foreground">
                    <tr>{["Size", "Ordered", "Open", "Delivered", "Returned", "Cancelled", "Free to sell", "Fake", "Held for orders"].map((h, i) => <th key={h} className={cn("py-1 font-medium", i > 0 && "text-right")}>{h}</th>)}</tr>
                  </thead>
                  <tbody className="divide-y">
                    {s.sizes.map((z) => (
                      <tr key={z.sku}>
                        <td className="py-1">{z.label}</td>
                        <td className="py-1 text-right">{z.ordered || "—"}</td>
                        <td className="py-1 text-right">{z.open || "—"}</td>
                        <td className="py-1 text-right">{z.delivered || "—"}</td>
                        <td className="py-1 text-right">{z.returned || "—"}</td>
                        <td className="py-1 text-right">{z.cancelled || "—"}</td>
                        <td className={cn("py-1 text-right font-medium", z.real <= 0 && "text-tone-red")}>{z.real}</td>
                        <td className="py-1 text-right text-muted-foreground">{z.fake || "—"}</td>
                        <td className="py-1 text-right text-muted-foreground">{z.reserved || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          })}
        </div>
      </section>

      <div className="grid gap-3 lg:grid-cols-2">
        <section className="rounded-lg border bg-card p-3">
          <h2 className="mb-2 text-sm font-semibold">Today hour by hour</h2>
          {data.hours.length === 0 ? <p className="text-sm text-muted-foreground">No mission orders yet today.</p> : (
            <table className="w-full text-sm tabular-nums">
              <thead className="text-left text-xs text-muted-foreground"><tr>{["Hour", "Orders", "Confirmed", "In 5 min", "Cancelled"].map((h, i) => <th key={h} className={cn("py-1 font-medium", i > 0 && "text-right")}>{h}</th>)}</tr></thead>
              <tbody className="divide-y">
                {data.hours.map((h) => (
                  <tr key={h.hour}>
                    <td className="py-1">{hourName(h.hour)}</td>
                    <td className="py-1 text-right font-medium">{h.orders}</td>
                    <td className="py-1 text-right">{h.confirmed}</td>
                    <td className={cn("py-1 text-right", h.hour >= 10 && h.within5 < h.orders && "text-tone-red")}>{h.within5}</td>
                    <td className="py-1 text-right">{h.cancelled}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
        <section className="rounded-lg border bg-card p-3">
          <h2 className="mb-2 text-sm font-semibold">Why orders were cancelled</h2>
          {data.reasons.length === 0 ? <p className="text-sm text-muted-foreground">No cancelled mission orders.</p> : (
            <table className="w-full text-sm tabular-nums">
              <tbody className="divide-y">
                {data.reasons.map((r) => <tr key={r.reason}><td className="py-1">{r.reason}</td><td className="py-1 text-right font-medium">{r.n}</td></tr>)}
              </tbody>
            </table>
          )}
        </section>
      </div>

      <section>
        <h2 className="mb-2 text-sm font-semibold">Day by day</h2>
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-sm tabular-nums">
            <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>{["Day", "Orders", "Pairs", "Confirmed", "Cancelled", "Waiting", "Packed", "Sent", "Delivered", "Returned", "Value"].map((h, i) => <th key={h} className={cn("p-2 font-medium", i > 0 && "text-right")}>{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y">
              {data.days.map((d) => (
                <tr key={d.day} className={d.day === data.today ? "bg-muted/30" : undefined}>
                  <td className="p-2">{dayName(d.day)}</td>
                  <td className="p-2 text-right font-medium">{d.orders}</td>
                  <td className="p-2 text-right">{d.pairs}</td>
                  <td className="p-2 text-right">{d.confirmed}</td>
                  <td className="p-2 text-right">{d.cancelled}</td>
                  <td className="p-2 text-right">{d.waiting}</td>
                  <td className="p-2 text-right">{d.packed}</td>
                  <td className="p-2 text-right">{d.shipped}</td>
                  <td className="p-2 text-right">{d.delivered}</td>
                  <td className="p-2 text-right">{d.returned}</td>
                  <td className="p-2 text-right">{taka(d.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  )
}

function MoveButton({ ids }: { ids: Id<"orders">[] }) {
  const move = useMutation(api.mission.moveToMission)
  const [busy, setBusy] = useState(false)
  return (
    <Button size="sm" disabled={busy} onClick={async () => {
      setBusy(true)
      try {
        const r = await move({ ids })
        toast.success(`${r.moved.length} ${r.moved.length === 1 ? "order" : "orders"} now ship from Dhaka on the mission's Pathao account${r.skipped.length ? ` · ${r.skipped.length} left as they are (already booked or not editable)` : ""}`)
      } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
    }}>{busy ? "Moving…" : `Ship ${ids.length === 1 ? "it" : `these ${ids.length}`} from Dhaka`}</Button>
  )
}

function DispatchLog({ d, today }: { d: Overview["dispatch"]; today: string }) {
  let run = 0
  return (
    <section>
      <h2 className="mb-2 text-sm font-semibold">Dispatch log</h2>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Parcels sent so far" value={d.sent} hint={d.target != null ? `Target ${d.target}` : "On BlackBole 2.0"} />
        {d.target != null && d.left === 0 ? (
          <Stat label="Target" value="Reached" hint={`${d.sent - d.target} parcels over the ${d.target} target`} tone="green" />
        ) : (
          <Stat label="Left to send" value={d.left ?? "—"} />
        )}
        <Stat label="Days left" value={d.daysLeft} />
        <Stat label="Average per day" value={(() => { const done = d.rows.filter((r) => r.day < today || (r.day === today && r.parcels > 0)); return done.length ? Math.round(done.reduce((x, r) => x + r.parcels, 0) / done.length) : "—" })()} hint={d.left ? `${d.perDay} a day needed to reach ${d.target}` : "parcels a day so far"} tone={d.left ? "amber" : undefined} />
      </div>
      <div className="mt-2 overflow-x-auto rounded-lg border bg-card">
        <table className="w-full text-sm tabular-nums">
          <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
            <tr>{["Day", "Parcels sent", "Pairs", "To collect", "Total so far"].map((h, i) => <th key={h} className={cn("p-2 font-medium", i > 0 && "text-right")}>{h}</th>)}</tr>
          </thead>
          <tbody className="divide-y">
            {d.rows.map((r) => {
              const future = r.day > today
              run += r.parcels
              return (
                <tr key={r.day} className={cn(r.day === today && "bg-muted/30", future && "text-muted-foreground")}>
                  <td className="p-2">{dayName(r.day)}{r.day === today ? " · today" : ""}</td>
                  <td className="p-2 text-right font-medium">{future ? "—" : r.parcels}</td>
                  <td className="p-2 text-right">{future ? "—" : r.pairs}</td>
                  <td className="p-2 text-right">{future ? "—" : taka(r.cod)}</td>
                  <td className="p-2 text-right">{future ? "—" : run}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Parcels on the BlackBole 2.0 Pathao account, by the day they went to In Transit, and the cash Pathao was asked to collect for them. Same as the Dispatch report's Delta Force option.
        {d.earlier ? ` ${d.earlier} of them are Fly-Knit orders placed before ${dayName(d.rows[0]?.day ?? today)}, so they aren't in the mission's order counts below.` : ""}
      </p>
    </section>
  )
}

function MetaSpend({ m, products, names }: { m: any; products: Record<string, any>; names: Record<string, string> }) {
  const nm = (id: string) => id === "other" ? "Other products in mixed orders" : (names[id] ?? "Removed product").replace(/^BlackBole\s+/i, "")
  const assumed = (m.accounts as any[]).filter((a) => a.rateAssumed)
  const failed = (m.accounts as any[]).filter((a) => a.error)
  return (
    <div className="mt-4">
      <h3 className="mb-2 text-sm font-semibold">Meta spend of the mission's campaigns</h3>
      {(assumed.length > 0 || failed.length > 0 || m.syncError) && (
        <div className="mb-3 rounded-lg border border-tone-amber/40 bg-tone-amber-bg px-4 py-2 text-sm">
          {assumed.map((a: any) => <div key={a.name}>{a.name} bills in {a.currency}, and no taka rate is saved in Settings → Meta Ads, so Ops uses ৳{a.rate} per {a.currency} for now. Save your bank's rate there to make the taka exact.</div>)}
          {failed.map((a: any) => <div key={a.name}>Ops couldn't read {a.name} from Meta just now: {a.error}</div>)}
          {m.syncError && <div>Couldn't read Meta just now ({m.syncError}); showing the last spend Ops has.</div>}
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Meta spend" value={taka(m.total)} hint={`${m.campaigns.length} mission ${m.campaigns.length === 1 ? "campaign" : "campaigns"} · ${m.orders} orders`} />
        <Stat label="Cost per order" value={m.perOrder == null ? "—" : taka(m.perOrder)} />
        <Stat label="Cost per delivered pair" value={m.perDeliveredPair == null ? "—" : taka(m.perDeliveredPair)} hint={`${m.deliveredPairs} pairs delivered`} />
        <Stat label="Read from Meta" value={m.syncedAt ? dateTime(m.syncedAt) : "—"} hint="Read again when this page opens, if older than 10 minutes" />
      </div>
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <MiniTable title="By day" head={["Day", "Orders", "Meta", "Per order"]} rows={(m.days as any[]).map((d) => [dayName(d.day), d.orders, taka(d.meta), d.orders ? taka(d.meta / d.orders) : "—"])} />
        <MiniTable title="By product" head={["Product", "Orders", "Meta", "Per order"]} rows={Object.entries(products).filter(([id]) => id !== "other").map(([id, x]: [string, any]) => [nm(id), x.orders, taka(x.metaAll), x.orders ? taka(x.metaAll / x.orders) : "—"])} />
      </div>
      <div className="mt-3">
        <MiniTable
          title="By campaign (as Meta reports it)"
          head={["Campaign", "Product", "Spend", "By day"]}
          rows={(m.campaigns as any[]).map((c) => [c.name, c.product ? nm(c.product) : "Both (shared by orders)", taka(c.spend), c.days.map((d: any) => `${dayName(d.day)} ${taka(d.spend)}`).join(" · ")])}
        />
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        Every campaign whose name holds the mission's product name counts, from the mission's first day. A campaign is charged to the product whose colour it names; an old "Blue" campaign counts for Black.
      </p>
    </div>
  )
}

function MiniTable({ title, head, rows }: { title: string; head: string[]; rows: React.ReactNode[][] }) {
  return (
    <div className="rounded-lg border bg-card p-3">
      <div className="mb-1 text-xs font-semibold">{title}</div>
      {rows.length === 0 ? <p className="text-sm text-muted-foreground">Nothing yet.</p> : (
        <table className="w-full text-sm tabular-nums">
          <thead className="text-left text-xs text-muted-foreground"><tr>{head.map((h, i) => <th key={h} className={cn("py-1 font-medium", i > 0 && "text-right")}>{h}</th>)}</tr></thead>
          <tbody className="divide-y">{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className={cn("py-1", j > 0 && "text-right")}>{c}</td>)}</tr>)}</tbody>
        </table>
      )}
    </div>
  )
}

function Profit({ names }: { names: Record<string, string> }) {
  const run = useAction(api.mission.profit)
  const [p, setP] = useState<any>(undefined)
  const [busy, setBusy] = useState(false)
  const load = () => { setBusy(true); run({}).then(setP).catch((e) => { setP(null); toast.error(errMsg(e)) }).finally(() => setBusy(false)) }
  useEffect(load, []) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <section>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Real profit</h2>
        <Button variant="ghost" size="sm" onClick={load} disabled={busy}><RefreshCw className={cn("size-4", busy && "animate-spin")} /></Button>
      </div>
      {p === undefined ? <Loading /> : !p ? null : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Profit so far" value={taka(p.profit)} tone={p.profit < 0 ? "red" : "green"} hint={`${p.delivered} delivered · ${p.returned} returned · ${p.cancelled} cancelled`} />
            <Stat label="Profit per delivered order" value={p.perDelivered == null ? "—" : taka(p.perDelivered)} />
            <Stat label="Meta spent" value={taka(p.meta)} hint="All of the mission's campaigns so far" />
            <Stat label="Still in progress" value={p.held.orders} hint="Their sales count once delivered" />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Sales {taka(p.revenue)} − products {taka(p.productCost)} − Pathao {taka(p.pathao)} − boxes {taka(p.packaging)} from finished orders, − all Meta spent {taka(p.meta)}. Fixed costs not included.
            {p.costMissing ? ` ${p.costMissing} delivered ${p.costMissing === 1 ? "order has" : "orders have"} no product cost in Ops, so profit there is too high.` : ""}
            {" "}Worked out {dateTime(p.builtAt)}.
          </p>
          {p.products && Object.keys(p.products).length > 0 && (
            <div className="mt-2 overflow-x-auto rounded-lg border bg-card">
              <table className="w-full text-sm tabular-nums">
                <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                  <tr>{["Product", "Delivered", "Returned", "Sales", "Products", "Pathao", "Boxes", "Meta", "Profit"].map((h, i) => <th key={h} className={cn("p-2 font-medium", i > 0 && "text-right")}>{h}</th>)}</tr>
                </thead>
                <tbody className="divide-y">
                  {Object.entries(p.products as Record<string, any>).map(([id, x]) => (
                    <tr key={id}>
                      <td className="p-2">{id === "other" ? "Other products in mixed orders" : (names[id] ?? "Removed product").replace(/^BlackBole\s+/i, "")}</td>
                      <td className="p-2 text-right">{x.delivered}</td>
                      <td className="p-2 text-right">{x.returned}</td>
                      <td className="p-2 text-right">{taka(x.revenue)}</td>
                      <td className="p-2 text-right">{taka(x.productCost)}</td>
                      <td className="p-2 text-right">{taka(x.pathao)}</td>
                      <td className="p-2 text-right">{taka(x.packaging)}</td>
                      <td className="p-2 text-right">{taka(x.meta)}</td>
                      <td className={cn("p-2 text-right font-medium", x.profit < 0 ? "text-tone-red" : "text-tone-green")}>{taka(x.profit)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t bg-muted/30 font-medium">
                  {(() => {
                    const xs = Object.values(p.products as Record<string, any>)
                    const sum = (k: string) => xs.reduce((t, x) => t + (x[k] ?? 0), 0)
                    const profit = sum("profit")
                    return (
                      <tr>
                        <td className="p-2">All mission orders</td>
                        <td className="p-2 text-right">{p.delivered}</td>
                        <td className="p-2 text-right">{p.returned}</td>
                        <td className="p-2 text-right">{taka(sum("revenue"))}</td>
                        <td className="p-2 text-right">{taka(sum("productCost"))}</td>
                        <td className="p-2 text-right">{taka(sum("pathao"))}</td>
                        <td className="p-2 text-right">{taka(sum("packaging"))}</td>
                        <td className="p-2 text-right">{taka(sum("meta"))}</td>
                        <td className={cn("p-2 text-right", profit < 0 ? "text-tone-red" : "text-tone-green")}>{taka(profit)}</td>
                      </tr>
                    )
                  })()}
                </tfoot>
              </table>
            </div>
          )}
          {p.metaSpend && <MetaSpend m={p.metaSpend} products={p.products} names={names} />}
        </>
      )}
    </section>
  )
}

function SetupDialog({ conf, onClose }: { conf: NonNullable<ReturnType<typeof useQuery<typeof api.mission.config>>>; onClose: () => void }) {
  const save = useMutation(api.mission.saveConfig)
  const ensure = useMutation(api.mission.ensurePartner)
  const locations = (useQuery(api.team.listLocations) ?? []).filter((l) => l.active && !l.isOutlet && !l.noCourier)
  const [name, setName] = useState(conf.cfg?.name ?? "Operation Delta Force")
  const [active, setActive] = useState(conf.cfg?.active ?? true)
  const [startDay, setStart] = useState(conf.cfg?.startDay ?? bdToday())
  const [endDay, setEnd] = useState(conf.cfg?.endDay ?? "")
  const [locationId, setLoc] = useState<string>(conf.cfg?.locationId ?? locations.find((l) => /dhaka/i.test(l.name))?._id ?? "")
  const [products, setProducts] = useState<{ id: string; name: string }[]>(conf.products.map((p) => ({ id: p.id, name: p.name })))
  const [q, setQ] = useState("")
  const found = useQuery(api.mission.findProducts, { q })
  const [busy, setBusy] = useState(false)

  async function submit() {
    setBusy(true)
    try {
      const r = await save({ name, active, startDay, endDay: endDay || undefined, locationId: (locationId || locations.find((l) => /dhaka/i.test(l.name))?._id) as Id<"locations">, productIds: products.map((p) => p.id as Id<"products">) })
      await ensure({})
      toast.success(`Saved. ${r.tagged} orders added to the mission${r.cleared ? `, ${r.cleared} taken off` : ""}.`)
      onClose()
    } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader><DialogTitle>Mission settings</DialogTitle></DialogHeader>
        <div className="grid gap-3">
          <div className="grid gap-1.5"><Label>Name</Label><Input value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5"><Label>Starts</Label><Input type="date" value={startDay} onChange={(e) => setStart(e.target.value)} /></div>
            <div className="grid gap-1.5"><Label>Ends (optional)</Label><Input type="date" value={endDay} onChange={(e) => setEnd(e.target.value)} /></div>
          </div>
          <div className="grid gap-1.5"><Label>Ships from</Label>
            <select className="h-9 rounded-md border bg-background px-2 text-sm" value={locationId} onChange={(e) => setLoc(e.target.value)}>
              <option value="">—</option>
              {locations.map((l) => <option key={l._id} value={l._id}>{l.name}</option>)}
            </select>
          </div>
          <div className="grid gap-1.5">
            <Label>Mission products</Label>
            <div className="flex flex-wrap gap-1">
              {products.map((p) => (
                <span key={p.id} className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs">
                  {p.name}<button onClick={() => setProducts((x) => x.filter((y) => y.id !== p.id))}><X className="size-3" /></button>
                </span>
              ))}
            </div>
            <Input placeholder="Add a product: type its name" value={q} onChange={(e) => setQ(e.target.value)} />
            {(found ?? []).filter((f) => !products.some((p) => p.id === f.id)).map((f) => (
              <button key={f.id} className="rounded px-2 py-1 text-left text-sm hover:bg-muted" onClick={() => { setProducts((x) => [...x, { id: f.id, name: f.name }]); setQ("") }}>{f.name}</button>
            ))}
          </div>
          <label className="flex items-center gap-2 text-sm"><Switch checked={active} onCheckedChange={setActive} /> Mission running</label>
          <p className="text-xs text-muted-foreground">Orders with only these products ship from the warehouse above on the mission's Pathao account. Exchanges and mixed orders keep their usual route.</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={busy || !products.length}>{busy ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function LoginDialog({ partner, onClose }: { partner: { id: Id<"deliveryPartners">; login: string | null; storeId: number | null } | null; onClose: () => void }) {
  const saveLogin = useMutation(api.mission.savePartnerLogin)
  const ensure = useMutation(api.mission.ensurePartner)
  const test = useAction(api.pathao.testConnection)
  const [f, setF] = useState({ clientId: "", clientSecret: "", username: "", password: "" })
  const [stores, setStores] = useState<{ id: number; name: string; active: boolean }[] | null>(null)
  const [store, setStore] = useState<number | null>(partner?.storeId ?? null)
  const [busy, setBusy] = useState(false)
  const set = (k: keyof typeof f, v: string) => setF((x) => ({ ...x, [k]: v }))

  async function connect() {
    setBusy(true)
    try {
      const id = partner?.id ?? (await ensure({}))
      const typed = Object.values(f).some((x) => x.trim())
      if (!typed && !partner?.login) throw new Error("Paste the new account's Client ID, Client secret, login email and password")
      if (typed) await saveLogin({ env: "production", ...f })
      const list = await test({ partnerId: id })
      setStores(list)
      if (list.length === 1) setStore(list[0].id)
      toast.success("Pathao account connected")
    } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
  }
  async function finish() {
    if (!store) return
    setBusy(true)
    try { await saveLogin({ pathaoStoreId: store }); toast.success("Mission orders will now go on this Pathao account"); onClose() }
    catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader><DialogTitle>Connect the mission's Pathao account</DialogTitle></DialogHeader>
        <div className="grid gap-2">
          <p className="text-xs text-muted-foreground">
            In the new Pathao account: Developers API → Merchant API Credentials. Copy the Client ID and Client secret, and use that account's login email and password.
            {partner?.login ? ` Saved: ${partner.login}. Leave the boxes empty to keep it.` : ""}
          </p>
          <Input placeholder="Client ID" autoComplete="off" data-1p-ignore value={f.clientId} onChange={(e) => set("clientId", e.target.value)} />
          <Input placeholder="Client secret" type="password" autoComplete="new-password" data-1p-ignore value={f.clientSecret} onChange={(e) => set("clientSecret", e.target.value)} />
          <Input placeholder="Pathao login email" autoComplete="off" data-1p-ignore value={f.username} onChange={(e) => set("username", e.target.value)} />
          <Input placeholder="Pathao login password" type="password" autoComplete="new-password" data-1p-ignore value={f.password} onChange={(e) => set("password", e.target.value)} />
          <Button onClick={connect} disabled={busy}>{busy ? "Checking…" : "Save and test"}</Button>
          {stores && (
            <div className="mt-2 grid gap-1">
              <Label>Pickup store</Label>
              {stores.length === 0 ? <p className="text-sm text-tone-red">This account has no pickup store yet. Add the Dhaka warehouse as a store in Pathao first.</p> : stores.map((s) => (
                <Button key={s.id} type="button" size="sm" variant={store === s.id ? "default" : "outline"} onClick={() => setStore(s.id)}>
                  {s.name} ({s.id}){s.active ? "" : " · not active"}
                </Button>
              ))}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Close</Button>
          <Button onClick={finish} disabled={busy || !store}>Use this account</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
