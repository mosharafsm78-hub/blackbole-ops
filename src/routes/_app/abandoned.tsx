import { useState } from "react"
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router"
import { useMutation, useQuery } from "convex/react"
import { Copy, Mail, MessageCircle, Pencil, PhoneCall, RotateCcw, ShoppingCart, ThumbsDown, Undo2 } from "lucide-react"
import { toast } from "sonner"
import { api } from "@/convex/_generated/api"
import type { Doc, Id } from "@/convex/_generated/dataModel"
import { Guard } from "@/components/app-shell"
import { ContactButtons, Empty, Loading, PageHeader, Pill } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { errMsg, startOfDayBD, taka } from "@/lib/format"
import { cn } from "@/lib/utils"
import { AbandonedModifyDialog } from "@/components/abandoned-modify-dialog"

type Tab = "new" | "followup" | "converted" | "ordered" | "lost" | "archived"
const TABS: { k: Tab; label: string; hint: string }[] = [
  { k: "new", label: "New — call now", hint: "Left the website without ordering. Nobody has called yet." },
  { k: "followup", label: "Follow-up", hint: "Called at least once. Due calls first." },
  { k: "converted", label: "Recovered", hint: "We made the order after calling." },
  { k: "ordered", label: "Ordered on website", hint: "The customer finished the order on the website by themselves." },
  { k: "lost", label: "Not interested", hint: "Closed — the customer does not want it." },
  { k: "archived", label: "Archived", hint: "Hidden duplicates and invalid entries. Nothing is deleted — restore any of them." },
]

// Day filter. Recovered, Ordered on website, Not interested and Archived start on Today (by the day the cart was
// closed); New and Follow-up start on All days so no call is ever hidden (they filter by the day the cart came in).
type Day = "today" | "yesterday" | "7d" | "30d" | "all" | "custom"
const DAYS: { k: Day; label: string }[] = [
  { k: "today", label: "Today" }, { k: "yesterday", label: "Yesterday" }, { k: "7d", label: "Last 7 days" },
  { k: "30d", label: "Last 30 days" }, { k: "all", label: "All days" }, { k: "custom", label: "Pick dates" },
]
const DAY_MS = 86400000
const isOpenTab = (t: Tab) => t === "new" || t === "followup"
const bdDate = (t: number) => new Date(t + 6 * 3600000).toISOString().slice(0, 10)
const fromInput = (s: string) => new Date(`${s}T00:00:00+06:00`).getTime()
const isDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s)
/** Inclusive [from, to] in Dhaka days, or null for All days. */
function dayRange(day: Day, from?: string, to?: string): { from: number; to: number } | null {
  const sod = startOfDayBD()
  switch (day) {
    case "today": return { from: sod, to: sod + DAY_MS - 1 }
    case "yesterday": return { from: sod - DAY_MS, to: sod - 1 }
    case "7d": return { from: sod - 6 * DAY_MS, to: sod + DAY_MS - 1 }
    case "30d": return { from: sod - 29 * DAY_MS, to: sod + DAY_MS - 1 }
    case "custom": {
      const a = isDate(from) ? fromInput(from) : sod
      const b = isDate(to) ? fromInput(to) : a
      return { from: Math.min(a, b), to: Math.max(a, b) + DAY_MS - 1 }
    }
    default: return null
  }
}

export const Route = createFileRoute("/_app/abandoned")({
  validateSearch: (s: Record<string, unknown>): { tab: Tab; day?: Day; from?: string; to?: string } => ({
    tab: (TABS.some((t) => t.k === s.tab) ? s.tab : "new") as Tab,
    ...(DAYS.some((d) => d.k === s.day) ? { day: s.day as Day } : {}),
    ...(isDate(s.from) ? { from: s.from } : {}),
    ...(isDate(s.to) ? { to: s.to } : {}),
  }),
  component: () => (
    <Guard perm="orders.view">
      <AbandonedPage />
    </Guard>
  ),
})

const OUTCOMES = ["Will order later", "No answer", "Busy / call later", "Switched off", "Wrong number", "Price too high", "Asked for a different size / item"]
const LOST_REASONS = ["Price too high", "Changed their mind", "Found it cheaper elsewhere", "Wrong size / out of stock", "Already ordered elsewhere", "Not needed anymore", "No longer reachable", "Other"]
const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h ago`
  return `${Math.round(h / 24)} days ago`
}
const when = (t: number) => new Date(t).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })

/** How many "Not interested" carts gave each reason (from lastNote, which the Not-interested dialog sets to one
 *  of LOST_REASONS or a custom note) — most common first, dropping carts closed before this existed (no note). */
const reasonCounts = (rows: Row[]) => {
  const by = new Map<string, number>()
  for (const r of rows) { const k = r.lastNote?.trim(); if (k) by.set(k, (by.get(k) ?? 0) + 1) }
  return [...by.entries()].sort((a, b) => b[1] - a[1])
}

type Row = NonNullable<ReturnType<typeof useQuery<typeof api.checkouts.list>>>[number]

function AbandonedPage() {
  const search = Route.useSearch()
  const { tab } = search
  const navigate = useNavigate({ from: Route.fullPath })
  // An explicit pick applies to every tab; with none, each tab uses its own start (see DAYS above).
  const day: Day = search.day ?? (isOpenTab(tab) ? "all" : "today")
  const closedDay: Day = search.day ?? "today"
  const openDay: Day = search.day ?? "all"
  const closedRange = dayRange(closedDay, search.from, search.to)
  const openRange = dayRange(openDay, search.from, search.to)
  const range = isOpenTab(tab) ? openRange : closedRange
  const rows = useQuery(api.checkouts.list, { tab, ...(range ?? {}) })
  const counts = useQuery(api.checkouts.counts, { ...(closedRange ?? {}), ...(openRange ? { openFrom: openRange.from, openTo: openRange.to } : {}) })
  const pickDay = (d: Day) => navigate({ search: (s) => ({ ...s, day: d, ...(d === "custom" ? { from: s.from ?? bdDate(startOfDayBD()), to: s.to ?? bdDate(startOfDayBD()) } : { from: undefined, to: undefined }) }) })
  const emailStats = useQuery(api.abandonedEmail.stats)
  const [callFor, setCallFor] = useState<Row | null>(null)
  const [orderFor, setOrderFor] = useState<Row | null>(null)
  const [modifyFor, setModifyFor] = useState<Row | null>(null)
  const [lostFor, setLostFor] = useState<Row | null>(null)
  const close = useMutation(api.checkouts.close)
  const unarchive = useMutation(api.checkouts.unarchive)
  // Why the "Not interested" carts said no, most common first — a quick read on the list currently on screen.
  const lostReasons = tab === "lost" && rows ? reasonCounts(rows) : null

  return (
    <div className="space-y-4">
      <PageHeader
        title="Abandoned carts"
        sub="Customers who filled in the website checkout or the COD form but did not order. Call them, then make the order here — it goes straight to Approved."
      />

      <div className="grid gap-3 sm:grid-cols-3">
        <Kpi label="To call now" value={counts ? String(counts.new) : "…"} tone="red" />
        <Kpi label="Follow-ups due" value={counts ? String(counts.followupDue) : "…"} tone="amber" sub={counts ? `${counts.followup} in follow-up` : undefined} />
        <Kpi label="Recovered (30 days)" value={counts ? taka(counts.recoveredValue30d) : "…"} tone="green" sub={counts ? `${counts.recovered30d} orders won back` : undefined} />
      </div>

      {emailStats && (
        <div className="grid gap-3 rounded-xl border bg-card p-3 sm:grid-cols-5" data-testid="email-stats">
          <div><div className="text-xs text-muted-foreground">Automatic emails sent</div><div className="text-xl font-semibold tabular-nums">{emailStats.emails}</div><div className="text-xs text-muted-foreground">to {emailStats.carts} customers</div></div>
          <div><div className="text-xs text-muted-foreground">Sent today</div><div className="text-xl font-semibold tabular-nums">{emailStats.today}</div></div>
          <div><div className="text-xs text-muted-foreground">Waiting to be sent</div><div className="text-xl font-semibold tabular-nums">{emailStats.waiting}</div></div>
          <div><div className="text-xs text-muted-foreground">Ordered after an email</div><div className="text-xl font-semibold tabular-nums text-tone-green">{emailStats.won}</div></div>
          <div><div className="text-xs text-muted-foreground">Failed</div><div className={cn("text-xl font-semibold tabular-nums", emailStats.failed > 0 && "text-tone-red")}>{emailStats.failed}</div></div>
        </div>
      )}

      <div className="flex flex-wrap gap-2 rounded-xl border bg-card p-2">
        {TABS.map((t) => (
          <button
            key={t.k} type="button" onClick={() => navigate({ search: (s) => ({ ...s, tab: t.k }) })} data-testid={`cart-tab-${t.k}`}
            className={cn("rounded-lg px-3 py-1.5 text-sm font-medium", tab === t.k ? "bg-foreground text-background" : "hover:bg-accent")}
          >
            {t.label}
            {counts ? <span className="ml-1.5 tabular-nums opacity-80">{(() => {
              const n = (counts.tabs as Record<string, number | null>)[t.k] ?? 0
              return n >= 1000 ? "999+" : n
            })()}</span> : null}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1.5" data-testid="cart-days">
        {DAYS.map((d) => (
          <button
            key={d.k} type="button" onClick={() => pickDay(d.k)} data-testid={`cart-day-${d.k}`}
            className={cn("rounded-full border px-3 py-1 text-xs", day === d.k ? "border-tone-blue bg-tone-blue-bg font-semibold text-tone-blue" : "bg-background hover:bg-accent")}
          >
            {d.label}
          </button>
        ))}
        {day === "custom" && (
          <span className="flex items-center gap-1.5">
            <Input type="date" className="h-7 w-36 text-xs" value={search.from ?? ""} onChange={(e) => isDate(e.target.value) && navigate({ search: (s) => ({ ...s, day: "custom", from: e.target.value }) })} data-testid="cart-day-from" />
            <span className="text-xs text-muted-foreground">to</span>
            <Input type="date" className="h-7 w-36 text-xs" value={search.to ?? ""} onChange={(e) => isDate(e.target.value) && navigate({ search: (s) => ({ ...s, day: "custom", to: e.target.value }) })} data-testid="cart-day-to" />
          </span>
        )}
        {tab === "converted" && counts && counts.tabs.recoveredValue !== null && (
          <span className="ml-auto text-xs font-medium text-tone-green" data-testid="cart-day-recovered">
            {counts.tabs.converted} recovered · {taka(counts.tabs.recoveredValue)}
          </span>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{TABS.find((t) => t.k === tab)?.hint}</p>

      {lostReasons && lostReasons.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3 text-xs" data-testid="lost-reasons">
          <span className="font-semibold text-muted-foreground">Why they said no:</span>
          {lostReasons.map(([reason, n]) => (
            <span key={reason} className="rounded-full bg-muted px-2.5 py-1 font-medium">{reason} <span className="tabular-nums text-muted-foreground">× {n}</span></span>
          ))}
        </div>
      )}

      {rows === undefined || rows === null ? <Loading /> : rows.length === 0 ? (
        <Empty title={tab === "new" ? "No new abandoned carts" : tab === "archived" ? "Nothing archived" : "Nothing here"}>
          {tab === "new" ? "When a customer leaves the website checkout without ordering, they show up here after 5 minutes. Call them within 15 minutes." : tab === "archived" ? "Carts you archive as duplicates or invalid entries are kept here." : null}
        </Empty>
      ) : (
        <div className="space-y-2">
          {rows.map((c) => (
            <CartRow
              key={c._id} c={c} tab={tab}
              onCall={() => setCallFor(c)} onOrder={() => setOrderFor(c)} onModify={() => setModifyFor(c)}
              onLost={() => setLostFor(c)}
              onReopen={async () => { try { await close({ id: c._id, status: "open" }); toast.success("Back in the call list") } catch (e) { toast.error(errMsg(e)) } }}
              onAlreadyOrdered={async () => { try { await close({ id: c._id, status: "ordered", orderId: c.laterOrder?.id }); toast.success("Marked as ordered") } catch (e) { toast.error(errMsg(e)) } }}
              onRestore={async () => { try { await unarchive({ id: c._id }); toast.success("Restored to the queue") } catch (e) { toast.error(errMsg(e)) } }}
            />
          ))}
        </div>
      )}

      {callFor && <CallDialog c={callFor} onClose={() => setCallFor(null)} onConfirmed={() => { const c = callFor; setCallFor(null); setOrderFor(c) }} />}
      {orderFor && <OrderDialog c={orderFor} onClose={() => setOrderFor(null)} />}
      {modifyFor && <AbandonedModifyDialog cart={modifyFor} onClose={() => setModifyFor(null)} />}
      {lostFor && (
        <LostDialog
          c={lostFor} onClose={() => setLostFor(null)}
          onConfirm={async (reason) => { try { await close({ id: lostFor._id, status: "lost", note: reason }); toast.success("Moved to Not interested"); setLostFor(null) } catch (e) { toast.error(errMsg(e)) } }}
        />
      )}
    </div>
  )
}

function Kpi({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone: "red" | "amber" | "green" }) {
  return (
    <div className={cn("rounded-xl border border-t-[3px] bg-card px-4 py-3", tone === "red" ? "border-t-tone-red" : tone === "amber" ? "border-t-tone-amber" : "border-t-tone-green")}>
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="text-2xl font-semibold tabular-nums">{value}</div>
      {sub && <div className="text-[11px] text-muted-foreground">{sub}</div>}
    </div>
  )
}

function CartRow({ c, tab, onCall, onOrder, onModify, onLost, onReopen, onAlreadyOrdered, onRestore }: {
  c: Row; tab: Tab; onCall: () => void; onOrder: () => void; onModify: () => void; onLost: () => void; onReopen: () => void; onAlreadyOrdered: () => void; onRestore: () => void
}) {
  const open = tab === "new" || tab === "followup"
  const sendEmail = useMutation(api.abandonedEmail.sendNow)
  const archived = tab === "archived"
  const due = c.followUpAt && c.followUpAt <= Date.now()
  const waText = `Assalamu Alaikum ${c.customerName || ""}, this is BlackBole. You left some items in your cart. ${c.recoveryUrl ? `You can finish your order here: ${c.recoveryUrl}` : "Shall we confirm the order for you?"}`
  return (
    <div className={cn("grid gap-3 rounded-xl border bg-card p-4 md:grid-cols-[1.2fr_1.4fr_auto]", due && "border-tone-amber bg-tone-amber/5")} data-testid="cart-row">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">{c.customerName || "No name given"}</span>
          <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-semibold", c.kind === "codform" ? "bg-tone-amber/15 text-tone-amber" : c.kind === "draft" ? "bg-tone-violet/10 text-tone-violet" : "bg-tone-blue/10 text-tone-blue")}>
            {c.kind === "codform" ? "COD form · left without ordering" : c.kind === "draft" ? `COD form${c.shopName ? ` ${c.shopName}` : ""}` : "Website checkout"}
          </span>
          <span className="text-xs text-muted-foreground">{ago(c.shopUpdatedAt)}</span>
          {tab === "new" && Date.now() - c.shopUpdatedAt < 30 * 60000 && <span className="rounded bg-tone-green/15 px-1.5 py-0.5 text-[10px] font-semibold text-tone-green" data-testid="cart-fresh">Fresh · call now</span>}
        </div>
        {c.phone ? (
          <div className="mt-1 flex items-center gap-2"><span className="tabular-nums">{c.phone}</span><ContactButtons phone={c.phone} /></div>
        ) : (
          <div className="mt-1 text-sm text-tone-red">No phone number</div>
        )}
        {c.email && (
          <div className="mt-1 flex items-center gap-2 text-sm">
            <span className="min-w-0 truncate" data-testid="cart-email">{c.email}</span>
            <a href={`mailto:${c.email}`} title="Send email" className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border bg-background hover:bg-accent"><Mail className="size-3.5" /></a>
            <button type="button" title="Copy email" className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border bg-background hover:bg-accent" onClick={() => { void navigator.clipboard?.writeText(c.email!); toast.success("Email copied") }}><Copy className="size-3.5" /></button>
          </div>
        )}
        {c.email && (
          <div className={cn("mt-1 text-xs", c.emailError ? "text-tone-red" : c.emailSentAt ? "text-tone-green" : "text-muted-foreground")} data-testid="cart-email-status">
            {c.emailError ? `Email failed: ${c.emailError}` : c.emailSentAt ? `Email sent ${ago(c.emailSentAt)}${(c.emailCount ?? 0) > 1 ? ` (${c.emailCount} times)` : ""}` : "Email not sent yet (goes out automatically)"}
            {open && <button type="button" className="ml-2 underline" onClick={() => void sendEmail({ id: c._id }).then(() => toast.success("Email is being sent")).catch((e) => toast.error(errMsg(e)))}>{c.emailSentAt ? "Send again" : "Send now"}</button>}
          </div>
        )}
        {c.address && <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">{c.address}</div>}
        {c.recoveryStatus && (
          <div className="mt-1.5 inline-flex rounded bg-tone-violet/10 px-1.5 py-0.5 text-[10px] font-semibold text-tone-violet">{c.recoveryStatus}</div>
        )}
        {c.notes && <div className="mt-1 line-clamp-2 text-xs italic text-muted-foreground">Note: {c.notes}</div>}
        {c.discountCodes && c.discountCodes.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {c.discountCodes.map((code) => (
              <span key={code} className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold">{code}</span>
            ))}
          </div>
        )}
        {archived && (
          <div className="mt-1.5 text-xs text-muted-foreground">
            Archived{c.archivedBy ? ` by ${c.archivedBy}` : ""}{c.archivedAt ? ` · ${when(c.archivedAt)}` : ""}
            {c.archiveReason ? ` — ${c.archiveReason}` : ""}
          </div>
        )}
        {c.laterOrder && open && (
          <div className="mt-2 inline-flex items-center gap-2 rounded-md bg-tone-green/10 px-2 py-1 text-xs font-medium text-tone-green">
            Ordered later: <Link to="/order" search={{ id: c.laterOrder.id }} className="underline">{c.laterOrder.invoice}</Link>
            <button type="button" className="underline" onClick={onAlreadyOrdered}>mark done</button>
          </div>
        )}
      </div>

      <div className="min-w-0 text-sm">
        {c.items.map((i, k) => (
          <div key={k} className={cn(!i.variantId && "text-tone-red")}>{i.qty} × {i.name}{i.attrs ? ` · ${i.attrs}` : ""}</div>
        ))}
        <div className="mt-1 font-semibold">{taka(c.total)}</div>
        {c.callCount > 0 && (
          <div className="mt-2 rounded-md bg-muted/60 px-2 py-1 text-xs">
            <b>{c.callCount} call{c.callCount > 1 ? "s" : ""}</b> · {c.lastOutcome}{c.lastNote ? ` — ${c.lastNote}` : ""}{c.lastCallBy ? ` · ${c.lastCallBy}` : ""}
            {c.followUpAt && <div className={cn("font-semibold", due ? "text-tone-red" : "text-tone-amber")}>Call again {when(c.followUpAt)}</div>}
          </div>
        )}
        {/* Why they said no, shown even with no prior logged call — closing as "Not interested" asks for this. */}
        {tab === "lost" && c.callCount === 0 && c.lastNote && (
          <div className="mt-2 rounded-md bg-muted/60 px-2 py-1 text-xs"><b>Reason:</b> {c.lastNote}{c.closedBy ? ` · ${c.closedBy}` : ""}</div>
        )}
        {c.orderInvoice && c.orderId && (
          <div className="mt-2 text-xs">Order: <Link to="/order" search={{ id: c.orderId }} className="font-semibold text-tone-blue hover:underline">{c.orderInvoice}</Link>{c.closedBy ? ` · by ${c.closedBy}` : ""}</div>
        )}
      </div>

      <div className="flex flex-wrap items-start gap-2 md:flex-col md:items-stretch">
        {archived ? (
          <Button size="sm" variant="outline" onClick={onRestore}><RotateCcw className="size-4" /> Restore</Button>
        ) : open ? (
          <>
            <Button size="sm" onClick={onCall} disabled={!c.phone}><PhoneCall className="size-4" /> Log call</Button>
            <Button size="sm" variant="outline" className="border-tone-green text-tone-green" onClick={onOrder} disabled={!c.phone}><ShoppingCart className="size-4" /> Make order</Button>
            <Button size="sm" variant="outline" onClick={onModify}><Pencil className="size-4" /> Modify</Button>
            {c.phone && (
              <Button size="sm" variant="outline" asChild>
                <a href={`https://wa.me/88${c.phone}?text=${encodeURIComponent(waText)}`} target="_blank" rel="noreferrer"><MessageCircle className="size-4 text-tone-green" /> WhatsApp</a>
              </Button>
            )}
            {c.recoveryUrl && (
              <Button size="sm" variant="ghost" onClick={() => { navigator.clipboard.writeText(c.recoveryUrl!); toast.success("Checkout link copied") }}><Copy className="size-4" /> Cart link</Button>
            )}
            <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={onLost}><ThumbsDown className="size-4" /> Not interested</Button>
          </>
        ) : tab === "lost" ? (
          <div className="flex flex-col gap-2">
            <Button size="sm" variant="outline" onClick={onReopen}><Undo2 className="size-4" /> Call again</Button>
            <Button size="sm" variant="ghost" onClick={onModify}><Pencil className="size-4" /> Modify</Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <Pill tone={tab === "converted" ? "green" : "blue"}>{tab === "converted" ? "Recovered" : "Ordered"}</Pill>
            <Button size="sm" variant="ghost" onClick={onModify}><Pencil className="size-4" /> Modify</Button>
          </div>
        )}
      </div>
    </div>
  )
}

function CallDialog({ c, onClose, onConfirmed }: { c: Row; onClose: () => void; onConfirmed: () => void }) {
  const log = useMutation(api.checkouts.logCall)
  const [outcome, setOutcome] = useState(OUTCOMES[0])
  const [note, setNote] = useState("")
  const toLocal = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
  const at = (days: number, hour: number) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return toLocal(d) }
  const [followUp, setFollowUp] = useState(at(1, 11))
  const needsFollow = ["Will order later", "No answer", "Busy / call later", "Switched off"].includes(outcome)
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>Call {c.customerName || c.phone}</DialogTitle></DialogHeader>
        <div className="space-y-4">
          <Button className="w-full bg-tone-green text-white hover:bg-tone-green/90" onClick={onConfirmed}>Customer confirmed — make the order</Button>
          <div className="flex flex-wrap gap-2">
            {OUTCOMES.map((o) => (
              <button key={o} type="button" onClick={() => setOutcome(o)}
                className={cn("rounded-full border px-3 py-1.5 text-sm", outcome === o ? "border-foreground bg-foreground text-background" : "hover:bg-accent")}>{o}</button>
            ))}
          </div>
          {needsFollow && (
            <div className="space-y-1.5 rounded-lg border border-tone-amber/40 bg-tone-amber/5 p-3">
              <Label>Call again on</Label>
              <div className="flex flex-wrap gap-1.5">
                {[["In 2 hours", toLocal(new Date(Date.now() + 2 * 3600000))], ["This evening", at(0, 19)], ["Tomorrow", at(1, 11)], ["In 2 days", at(2, 11)]].map(([l, v]) => (
                  <button key={l} type="button" onClick={() => setFollowUp(v)}
                    className={cn("rounded-md border px-2.5 py-1 text-xs", followUp === v ? "border-foreground bg-foreground text-background" : "bg-background hover:bg-accent")}>{l}</button>
                ))}
              </div>
              <input type="datetime-local" value={followUp} onChange={(e) => setFollowUp(e.target.value)} className="h-9 w-full rounded-md border bg-background px-2 text-sm" />
            </div>
          )}
          <div className="space-y-1.5"><Label>Note</Label><Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="What did the customer say?" /></div>
        </div>
        <DialogFooter>
          <Button disabled={busy} onClick={async () => {
            setBusy(true)
            try {
              await log({ id: c._id, outcome, note, followUpAt: needsFollow && followUp ? new Date(followUp).getTime() : undefined })
              toast.success("Call saved"); onClose()
            } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
          }}>Save call</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Why the customer isn't interested — a quick reason pick (or a custom note) before closing the cart, so the
 *  "Not interested" list and the reason breakdown above it say something besides "lost". */
function LostDialog({ c, onClose, onConfirm }: { c: Row; onClose: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState(c.lastNote && LOST_REASONS.includes(c.lastNote) ? c.lastNote : LOST_REASONS[0])
  const [custom, setCustom] = useState(c.lastNote && !LOST_REASONS.includes(c.lastNote) ? c.lastNote : "")
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>Not interested — {c.customerName || c.phone}</DialogTitle></DialogHeader>
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            {LOST_REASONS.map((r) => (
              <button key={r} type="button" onClick={() => setReason(r)}
                className={cn("rounded-full border px-3 py-1.5 text-sm", reason === r ? "border-foreground bg-foreground text-background" : "hover:bg-accent")}>{r}</button>
            ))}
          </div>
          {reason === "Other" && (
            <div className="space-y-1.5"><Label>What did they say?</Label><Textarea value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Reason, in their own words" /></div>
          )}
        </div>
        <DialogFooter>
          <Button
            disabled={busy || (reason === "Other" && !custom.trim())}
            onClick={async () => { setBusy(true); try { await onConfirm(reason === "Other" ? custom.trim() : reason) } finally { setBusy(false) } }}
          >
            {busy ? "Saving…" : "Close as Not interested"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function OrderDialog({ c, onClose }: { c: Row; onClose: () => void }) {
  const convert = useMutation(api.checkouts.convert)
  const navigate = useNavigate()
  const [name, setName] = useState(c.customerName)
  const [phone, setPhone] = useState(c.phone)
  const [address, setAddress] = useState(c.address)
  const [fee, setFee] = useState(c.deliveryFee || 90)
  const [status, setStatus] = useState<"approved" | "pending">("approved")
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  const [picks, setPicks] = useState<Record<number, Id<"variants">>>({})
  const unmatched = c.items.map((i, k) => (!i.variantId ? k : -1)).filter((k) => k >= 0)
  const allPicked = unmatched.every((k) => !!picks[k])
  const itemsTotal = c.items.reduce((s, i) => s + i.price * i.qty - i.discount, 0) - c.discount
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>Make order from this cart</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="rounded-lg border bg-muted/40 p-3 text-sm">
            {c.items.map((i, k) => <div key={k} className={cn(!i.variantId && "text-tone-red")}>{i.qty} × {i.name}{i.attrs ? ` · ${i.attrs}` : ""} — {taka(i.price * i.qty - i.discount)}</div>)}
            {unmatched.length > 0 && <div className="mt-1 text-xs text-tone-red">Pick the colour and size for each red item before making the order.</div>}
            {unmatched.map((k) => (
              <SizePick key={k} name={c.items[k].name.split(" · ")[0]} value={picks[k]} onPick={(id) => setPicks((x) => ({ ...x, [k]: id }))} />
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5"><Label>Name</Label><Input value={name} onChange={(e) => setName(e.target.value)} /></div>
            <div className="space-y-1.5"><Label>Phone</Label><Input value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
          </div>
          <div className="space-y-1.5"><Label>Address</Label><Textarea value={address} onChange={(e) => setAddress(e.target.value)} /></div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5"><Label>Delivery fee</Label><Input type="number" value={fee} onChange={(e) => setFee(Number(e.target.value) || 0)} /></div>
            <div className="space-y-1.5">
              <Label>Put the order in</Label>
              <div className="flex overflow-hidden rounded-md border text-sm">
                <button type="button" onClick={() => setStatus("approved")} className={cn("flex-1 px-3 py-2", status === "approved" ? "bg-foreground text-background" : "")}>Approved</button>
                <button type="button" onClick={() => setStatus("pending")} className={cn("flex-1 px-3 py-2", status === "pending" ? "bg-foreground text-background" : "")}>Pending</button>
              </div>
            </div>
          </div>
          <div className="space-y-1.5"><Label>Note for the team (optional)</Label><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. customer wants delivery after 5 pm" /></div>
          <div className="text-right text-sm">Total to collect: <b>{taka(itemsTotal + fee)}</b></div>
        </div>
        <DialogFooter>
          <Button disabled={busy || !allPicked} onClick={async () => {
            setBusy(true)
            try {
              const r = await convert({ id: c._id as Id<"checkouts">, customerName: name, phone, address, deliveryFee: fee, status, note, picks: unmatched.map((k) => ({ index: k, variantId: picks[k] })) })
              toast.success(`Order BB-${r.invoiceNo} created`)
              onClose()
              navigate({ to: "/order", search: { id: r.orderId } })
            } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
          }}>{busy ? "Creating…" : "Create order"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Colour + size for a cart line that isn't matched to one of our sizes: the sizes of the product it names. */
function SizePick({ name, value, onPick }: { name: string; value?: Id<"variants">; onPick: (id: Id<"variants">) => void }) {
  const found = useQuery(api.catalog.searchVariants, { q: name.replace(/^BlackBole\s+/i, "") })
  return (
    <div className="mt-2 flex items-center gap-2 text-xs">
      <span className="min-w-0 flex-1 truncate">{name}</span>
      <select className="h-8 rounded-md border bg-background px-2 text-sm" value={value ?? ""} onChange={(e) => e.target.value && onPick(e.target.value as Id<"variants">)}>
        <option value="">{found === undefined ? "Loading…" : found.length ? "Pick colour and size" : "No match, search in New order"}</option>
        {(found ?? []).map((r) => <option key={r._id} value={r._id}>{r.productName.replace(/^BlackBole\s+/i, "")} · {r.title} ({r.available} in stock)</option>)}
      </select>
    </div>
  )
}

export type { Doc }
