// Accounts book: double-entry bookkeeping — day book, general ledger, trial balance, P&L, balance sheet,
// cash-flow statement, loans and the chart of accounts. Backend: convex/ledger.ts, rules: convex/ledgerRules.ts.
import { useMemo, useState } from "react"
import { createFileRoute, useNavigate } from "@tanstack/react-router"
import { useMutation, useQuery } from "convex/react"
import { toast } from "sonner"
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, BookOpen, Check, FileText, Landmark, Lock, Paperclip, Plus, Trash2, X } from "lucide-react"
import { api } from "@/convex/_generated/api"
import type { Id } from "@/convex/_generated/dataModel"
import { Guard, useMe } from "@/components/app-shell"
import { Empty, Loading, PageHeader, Pill, Stat } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { dateTime, errMsg } from "@/lib/format"
import { ReportSheet, useReportSheet } from "@/components/report-export"
import { cn } from "@/lib/utils"
import { ACC_TYPE_LABEL, BUCKETS, JOURNAL_TYPE_LABEL, bdt, bdToday, isCashKind, toPoisha, type AccType, type BucketKey } from "@/convex/ledgerRules"
import { Bar, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"

const TABS = [
  { k: "overview", label: "Overview" },
  { k: "daybook", label: "Day book" },
  { k: "ledger", label: "Ledger" },
  { k: "trial", label: "Trial balance" },
  { k: "pl", label: "Profit & loss" },
  { k: "bs", label: "Balance sheet" },
  { k: "cf", label: "Cash flow" },
  { k: "loans", label: "Loans" },
  { k: "chart", label: "Chart of accounts" },
  { k: "audit", label: "Audit log" },
] as const
type Tab = (typeof TABS)[number]["k"]

export const Route = createFileRoute("/_app/books")({
  validateSearch: (s: Record<string, unknown>): { tab: Tab; acc?: string } => ({
    tab: (TABS.some((t) => t.k === s.tab) ? s.tab : "overview") as Tab,
    acc: typeof s.acc === "string" ? s.acc : undefined,
  }),
  component: () => (
    <Guard perm="books.view">
      <BooksPage />
    </Guard>
  ),
})

type Acc = { _id: Id<"glAccounts">; code: string; name: string; type: string; kind?: string; group: string; active: boolean; balance: number; bankName?: string; accountNo?: string; note?: string; cf?: string; system?: boolean; lender?: string }
type EntryKind = "receipt" | "payment" | "transfer" | "journal" | "opening"

const monthStart = (d: string) => d.slice(0, 8) + "01"
function shiftMonth(d: string, n: number) {
  const [y, m] = d.split("-").map(Number)
  const dt = new Date(Date.UTC(y, m - 1 + n, 1))
  return dt.toISOString().slice(0, 10)
}
const monthEnd = (d: string) => { const n = shiftMonth(d, 1); return new Date(Date.parse(n + "T00:00:00Z") - 86400000).toISOString().slice(0, 10) }
const jv = (n: number) => `JV-${String(n).padStart(6, "0")}`
const STATUS_TONE: Record<string, "amber" | "green" | "red" | "gray"> = { pending: "amber", posted: "green", rejected: "red", void: "gray" }

function BooksPage() {
  const { tab, acc } = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  const data = useQuery(api.ledger.accounts)
  const setup = useMutation(api.ledger.setup)
  const today = bdToday()
  const [from, setFrom] = useState(today.slice(0, 4) + "-01-01")
  const [to, setTo] = useState(today)
  const [entry, setEntry] = useState<{ kind: EntryKind; edit?: any } | null>(null)
  const [loanOpen, setLoanOpen] = useState(false)
  const [openJ, setOpenJ] = useState<Id<"journals"> | null>(null)
  const me = useMe()
  const nice = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
  const tabLabel = TABS.find((t) => t.k === tab)?.label ?? "Report"
  const ledgerName = tab === "ledger" && acc ? (data?.accounts as Acc[] | undefined)?.find((a) => a._id === acc) : undefined
  const reportTitle = ledgerName ? `Ledger — ${ledgerName.code} ${ledgerName.name}` : tabLabel
  const isAsOf = tab === "trial" || tab === "bs"
  const isPeriod = ["overview", "daybook", "ledger", "pl", "cf"].includes(tab)
  const reportPeriod = isAsOf ? `As at ${nice(to)}` : isPeriod ? `${nice(from)} – ${nice(to)}` : `As at ${nice(today)}`
  const sheet = useReportSheet({
    title: reportTitle, period: reportPeriod, by: me.name,
    fileBase: `BlackBole-${reportTitle.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "")}-${isAsOf ? to : isPeriod ? `${from}-to-${to}` : today}`,
  })

  if (data === undefined) return <Loading />
  if (data === null) return <Empty title="No access" />
  const can = data.can
  const accounts = data.accounts as Acc[]

  if (!accounts.length) {
    return (
      <div className="space-y-4">
        <PageHeader title="Accounts book" sub="Double-entry books: every taka in and out, with ledgers and statements." />
        <div className="rounded-xl border bg-card p-8 text-center">
          <BookOpen className="mx-auto size-8 text-muted-foreground" />
          <div className="mt-2 font-medium">Start the books</div>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">This creates a standard chart of accounts for a footwear e-commerce business (cash & bank, receivables, stock, loans, sales, cost of sales, ads, salaries, rent…). You can rename or add accounts after.</p>
          {(can.enter || can.admin) && <Button className="mt-4" onClick={async () => { try { await setup({}); toast.success("Chart of accounts created") } catch (e) { toast.error(errMsg(e)) } }}>Create chart of accounts</Button>}
        </div>
      </div>
    )
  }

  const periodTabs: Tab[] = ["overview", "daybook", "ledger", "pl", "cf"]
  const asOfTabs: Tab[] = ["trial", "bs"]

  return (
    <div className="space-y-4">
      <PageHeader title="Accounts book" sub="Every taka in and out, double-entry. A second person approves each entry; mistakes are voided, never edited.">
        {can.enter && (
          <div className="flex flex-wrap gap-2 no-print">
            <Button size="sm" onClick={() => setEntry({ kind: "receipt" })} data-testid="books-money-in"><ArrowDownLeft /> Money in</Button>
            <Button size="sm" variant="outline" onClick={() => setEntry({ kind: "payment" })} data-testid="books-money-out"><ArrowUpRight /> Money out</Button>
            <Button size="sm" variant="outline" onClick={() => setEntry({ kind: "transfer" })}><ArrowLeftRight /> Transfer</Button>
            <Button size="sm" variant="outline" onClick={() => setEntry({ kind: "journal" })}><FileText /> Journal</Button>
            <Button size="sm" variant="outline" onClick={() => setLoanOpen(true)}><Landmark /> New loan</Button>
          </div>
        )}
      </PageHeader>

      <div className="flex flex-wrap gap-1 rounded-xl border bg-card p-1 no-print">
        {TABS.map((t) => (
          <button key={t.k} type="button" onClick={() => navigate({ search: { tab: t.k } })}
            className={cn("rounded-lg px-3 py-1.5 text-sm font-medium", tab === t.k ? "bg-foreground text-background" : "hover:bg-accent")}>{t.label}</button>
        ))}
      </div>

      {(periodTabs.includes(tab) || asOfTabs.includes(tab)) && (
        <div className="flex flex-wrap items-end gap-2 no-print">
          {periodTabs.includes(tab) && (
            <div><Label className="text-xs">From</Label><Input type="date" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} className="h-8 w-40" /></div>
          )}
          <div><Label className="text-xs">{asOfTabs.includes(tab) ? "As at" : "To"}</Label><Input type="date" value={to} min={periodTabs.includes(tab) ? from : undefined} onChange={(e) => e.target.value && setTo(e.target.value)} className="h-8 w-40" /></div>
          {periodTabs.includes(tab) && (
            <div className="flex gap-1">
              <Button size="sm" variant="outline" onClick={() => { setFrom(monthStart(today)); setTo(today) }}>This month</Button>
              <Button size="sm" variant="outline" onClick={() => { const s = shiftMonth(today, -1); setFrom(s); setTo(monthEnd(s)) }}>Last month</Button>
              <Button size="sm" variant="outline" onClick={() => { setFrom(today.slice(0, 4) + "-01-01"); setTo(today) }}>This year</Button>
            </div>
          )}
          <div className="ml-auto">{sheet.toolbar}</div>
        </div>
      )}
      {!(periodTabs.includes(tab) || asOfTabs.includes(tab)) && tab !== "chart" && <div className="flex justify-end">{sheet.toolbar}</div>}

      <ReportSheet sheet={sheet}>

      {tab === "overview" && <Overview from={from} to={to} onPending={() => navigate({ search: { tab: "daybook" } })} />}
      {tab === "daybook" && <DayBook from={from} to={to} onOpen={setOpenJ} />}
      {tab === "ledger" && <LedgerView accounts={accounts} accId={acc} from={from} to={to} onPick={(id) => navigate({ search: { tab: "ledger", acc: id } })} onOpen={setOpenJ} />}
      {tab === "trial" && <TrialBalance asOf={to} onPick={(id) => navigate({ search: { tab: "ledger", acc: id } })} />}
      {tab === "pl" && <ProfitLoss from={from} to={to} />}
      {tab === "bs" && <BalanceSheet asOf={to} />}
      {tab === "cf" && <CashFlow from={from} to={to} />}
      {tab === "loans" && <Loans onOpen={setOpenJ} canEnter={can.enter} onNew={() => setLoanOpen(true)} />}
      {tab === "chart" && <Chart accounts={accounts} canAdmin={can.admin} lockedUntil={data.lockedUntil} onPick={(id) => navigate({ search: { tab: "ledger", acc: id } })} />}
      {tab === "audit" && <AuditLog onOpen={setOpenJ} />}
      </ReportSheet>

      {entry && <EntryDialog kind={entry.kind} edit={entry.edit} accounts={accounts} onClose={() => setEntry(null)} />}
      {loanOpen && <LoanDialog accounts={accounts} onClose={() => setLoanOpen(false)} />}
      {openJ && <JournalDialog id={openJ} can={can} onClose={() => setOpenJ(null)} onEdit={(j) => { setOpenJ(null); setEntry({ kind: j.type, edit: j }) }} />}
    </div>
  )
}

// ------------------------------------------------------------------ overview

const ADVICE: Partial<Record<BucketKey, string>> = {
  unrecorded: "Every taka that leaves the bank must have an entry. Match the bank statement with the books every week and ask the person who withdrew it.",
  loanOut: "Repayments are eating cash that should buy stock and ads. Stop new informal loans, list every lender with a payoff date, and pay the costliest first.",
  ads: "Ad spend is above the healthy share of sales. Cut ad sets with poor return and move budget to the best-selling products.",
  stock: "Stock is taking too much of sales. Buy in smaller batches of proven sellers and clear slow stock before new purchases.",
  people: "Salaries are high for current sales. Hold new hires until monthly sales grow, and link bonuses to sales targets.",
  premises: "Rent and utilities are heavy for current sales. Check every outlet pays more than its rent and commission.",
  running: "Small running costs add up. Review subscriptions, transport and office spending monthly.",
  refunds: "Refunds are high. Check sizing and product quality issues behind returns.",
  delivery: "Delivery and COD fees are high. Push prepaid orders and reduce returns.",
  owner: "Personal spending is coming from business money. Pay yourself a fixed monthly amount instead.",
  otherBiz: "Business money is funding other ventures. Keep those separate so BlackBole's cash isn't drained.",
}
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0)

function Overview({ from, to, onPending }: { from: string; to: string; onPending: () => void }) {
  const d = useQuery(api.ledger.insights, { from, to })
  const [showAccounts, setShowAccounts] = useState(false)
  if (d === undefined) return <Loading />
  if (!d || d.empty) return <Empty title="Nothing yet" />
  const t = d.totals as Record<string, number>
  const sales = t.sales ?? 0
  const outKeys = (Object.keys(BUCKETS) as BucketKey[]).filter((k) => BUCKETS[k].dir === "out")
  const spentBusiness = outKeys.filter((k) => k !== "loanOut" && k !== "assets").reduce((x, k) => x + (t[k] ?? 0), 0)
  const totalOut = outKeys.reduce((x, k) => x + (t[k] ?? 0), 0)
  const rows = outKeys.map((k) => ({ k, ...BUCKETS[k], amount: t[k] ?? 0, share: pct(t[k] ?? 0, sales) })).filter((r) => r.amount > 0).sort((a, b) => b.amount - a.amount)
  const issues = rows
    .filter((r) => r.max !== undefined && r.share > r.max)
    .map((r) => ({ ...r, over: r.share - (r.max ?? 0) }))
    .sort((a, b) => b.amount * (b.over + 1) - a.amount * (a.over + 1))
  const fine = rows.filter((r) => r.max !== undefined && r.share <= (r.max ?? 0))
  const chart = d.months.map((m: any) => ({
    month: new Date(m.month + "-01T00:00:00Z").toLocaleString("en", { month: "short", timeZone: "UTC" }),
    in: Math.round(((m.sales ?? 0) + (m.loanIn ?? 0) + (m.ownerIn ?? 0) + (m.otherIn ?? 0)) / 100),
    sales: Math.round((m.sales ?? 0) / 100),
    out: Math.round(outKeys.reduce((x, k) => x + (m[k] ?? 0), 0) / 100),
  }))
  const short = (p: number) => { const tk = p / 100; return Math.abs(tk) >= 100000 ? `৳${(tk / 100000).toFixed(tk >= 1000000 ? 1 : 2)} lakh` : bdt(p) }
  const net = sales - spentBusiness
  const max = Math.max(1, ...rows.map((r) => r.amount))
  return (
    <div className="space-y-4" data-testid="books-overview">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi label="Money in bank now" value={short(d.bankNow)} sub="EBL + Prime + bKash + cash" tone="blue" />
        <Kpi label="Sales collected" value={short(sales)} sub={`${from} → ${to}`} tone="green" />
        <Kpi label="Spent on the business" value={short(spentBusiness)} sub={`${pct(spentBusiness, sales)}% of sales · excludes loan repayments`} tone="red" />
        <Kpi label={net >= 0 ? "Left from sales" : "Short from sales"} value={short(Math.abs(net))} sub={net >= 0 ? "Sales minus business spending" : "Spending was more than sales"} tone={net >= 0 ? "green" : "red"} />
      </div>
      <div className="flex flex-wrap gap-2 text-sm">
        {d.suspense > 0 && <Chip label="Unexplained bank difference (all of 2026, under investigation)" value={short(d.suspense)} tone="amber" />}
        <Chip label="Loans still owed" value={short(d.loansOwed)} tone="orange" />
        <Chip label="New loans in period" value={short(t.loanIn ?? 0)} tone="orange" />
        <Chip label="Loans repaid in period" value={short(t.loanOut ?? 0)} tone="orange" />
        <button type="button" onClick={onPending}><Chip label="Waiting for approval" value={String(d.pending.count)} tone={d.pending.count ? "amber" : "gray"} /></button>
        <Chip label="Books closed up to" value={d.lockedUntil ?? "Open"} tone="gray" />
      </div>

      <div className="grid gap-4 lg:grid-cols-5">
        <div className="rounded-xl border bg-card p-4 lg:col-span-3">
          <div className="flex items-baseline justify-between">
            <div className="font-semibold">Where the money went</div>
            <div className="text-xs text-muted-foreground">% of sales · bar mark = healthy limit</div>
          </div>
          <div className="mt-3 space-y-2.5">
            {rows.map((r) => {
              const bad = r.max !== undefined && r.share > r.max
              return (
                <div key={r.k} title={r.hint}>
                  <div className="flex items-center gap-2 text-sm">
                    <span className="size-2.5 shrink-0 rounded-full" style={{ background: r.color }} />
                    <span className="min-w-0 flex-1 truncate">{r.label}</span>
                    <span className="tabular-nums font-medium">{short(r.amount)}</span>
                    <span className={cn("w-24 text-right tabular-nums text-xs", bad ? "font-semibold text-tone-red" : "text-muted-foreground")}>
                      {sales ? `${r.share}%` : "—"}{r.max !== undefined ? ` / ≤${r.max}%` : ""}
                    </span>
                  </div>
                  <div className="relative mt-1 h-1.5 rounded-full bg-muted">
                    <div className="h-1.5 rounded-full" style={{ width: `${(r.amount / max) * 100}%`, background: r.color }} />
                  </div>
                </div>
              )
            })}
          </div>
          <div className="mt-3 border-t pt-2 text-xs text-muted-foreground">Total money out {short(totalOut)} · Healthy limits are rules of thumb for a COD footwear brand on Meta ads.</div>
        </div>

        <div className="rounded-xl border bg-card p-4 lg:col-span-2">
          <div className="font-semibold">What to fix first</div>
          {issues.length === 0 ? <p className="mt-2 text-sm text-tone-green">Every cost is inside its healthy limit for this period.</p> : (
            <ol className="mt-3 space-y-3">
              {issues.slice(0, 5).map((r, i) => (
                <li key={r.k} className="text-sm">
                  <div className="flex items-baseline gap-2"><span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-tone-red-bg text-xs font-semibold text-tone-red">{i + 1}</span>
                    <span className="font-medium">{r.label}: {r.share}% of sales</span><span className="ml-auto text-xs text-muted-foreground">limit {r.max}%</span></div>
                  <p className="mt-0.5 pl-7 text-muted-foreground">{short(r.amount)} — about {short(Math.max(0, r.amount - (sales * (r.max ?? 0)) / 100))} above the limit. {ADVICE[r.k]}</p>
                </li>
              ))}
            </ol>
          )}
          {fine.length > 0 && <p className="mt-3 border-t pt-2 text-xs text-muted-foreground">Within limits: {fine.map((r) => r.label).join(", ")}.</p>}
        </div>
      </div>

      <div className="rounded-xl border bg-card p-4">
        <div className="flex items-baseline justify-between"><div className="font-semibold">Money in vs money out, by month</div><div className="text-xs text-muted-foreground">৳ · money in includes loans</div></div>
        <div className="mt-2 h-64">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={chart} margin={{ left: 8, right: 8, top: 8 }}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="month" tickLine={false} axisLine={false} fontSize={12} />
              <YAxis tickLine={false} axisLine={false} fontSize={11} tickFormatter={(v) => (Math.abs(v) >= 100000 ? `${(v / 100000).toFixed(1)}L` : `${Math.round(v / 1000)}k`)} />
              <Tooltip formatter={(v: any, n: any) => [`৳${Number(v).toLocaleString("en-IN")}`, n === "in" ? "Money in" : n === "out" ? "Money out" : "Sales"]} />
              <Legend formatter={(n) => (n === "in" ? "Money in" : n === "out" ? "Money out" : "Sales only")} />
              <Bar dataKey="in" fill="#16a34a" radius={[3, 3, 0, 0]} />
              <Bar dataKey="out" fill="#dc2626" radius={[3, 3, 0, 0]} />
              <Line dataKey="sales" stroke="#2563eb" strokeWidth={2} dot={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="rounded-xl border bg-card p-4">
        <div className="font-semibold">Biggest items inside each cost</div>
        <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {rows.slice(0, 9).map((r) => (
            <div key={r.k}>
              <div className="flex items-center gap-2 text-xs font-semibold text-muted-foreground"><span className="size-2 rounded-full" style={{ background: r.color }} />{r.label}</div>
              <ul className="mt-1 space-y-0.5 text-sm">
                {((d.top as any)[r.k] ?? []).map((x: any) => <li key={x.code + x.name} className="flex gap-2"><span className="min-w-0 flex-1 truncate">{x.name}</span><span className="tabular-nums">{short(x.amount)}</span></li>)}
              </ul>
            </div>
          ))}
        </div>
      </div>

      <div>
        <Button size="sm" variant="outline" onClick={() => setShowAccounts((x) => !x)}>{showAccounts ? "Hide" : "Show"} bank accounts & details</Button>
        {showAccounts && <div className="mt-3"><AccountsDetail from={from} to={to} onPending={onPending} /></div>}
      </div>
    </div>
  )
}

function Kpi({ label, value, sub, tone }: { label: string; value: string; sub: string; tone: "blue" | "green" | "red" }) {
  return (
    <div className="rounded-xl border bg-card p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("mt-1 text-2xl font-semibold tabular-nums", tone === "blue" && "text-tone-blue", tone === "green" && "text-tone-green", tone === "red" && "text-tone-red")}>{value}</div>
      <div className="mt-1 text-xs text-muted-foreground">{sub}</div>
    </div>
  )
}
function Chip({ label, value, tone }: { label: string; value: string; tone: "orange" | "amber" | "gray" }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-3 py-1", tone === "orange" && "border-tone-orange/30", tone === "amber" && "border-tone-amber/40 bg-tone-amber-bg")}>
      <span className="text-xs text-muted-foreground">{label}</span><span className="font-semibold tabular-nums">{value}</span>
    </span>
  )
}

function AccountsDetail({ from, to, onPending }: { from: string; to: string; onPending: () => void }) {
  const o = useQuery(api.ledger.overview, { from, to })
  if (o === undefined) return <Loading />
  if (!o || o.empty) return <Empty title="Nothing yet" />
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Stat label="Cash & bank now" value={bdt(o.totalCash)} tone="blue" />
        <Stat label="Money in (period)" value={bdt(o.cashIn)} tone="green" hint="Transfers between own accounts excluded" />
        <Stat label="Money out (period)" value={bdt(o.cashOut)} tone="red" />
        <Stat label="Net cash flow (period)" value={bdt(o.cashIn - o.cashOut)} tone={o.cashIn - o.cashOut >= 0 ? "green" : "red"} />
        <button type="button" onClick={onPending} className="text-left"><Stat label="Waiting for approval" value={String(o.pending.count)} hint={o.pending.count ? `${bdt(o.pending.amount)} not counted yet` : "All entries approved"} tone={o.pending.count ? "amber" : "gray"} /></button>
      </div>
      <div className="rounded-xl border bg-card">
        <div className="border-b px-4 py-2 text-sm font-semibold">Cash, bank & bKash accounts</div>
        {o.cash.length === 0 ? <div className="p-4 text-sm text-muted-foreground">No bank accounts yet. Add your bank accounts in Chart of accounts (type Asset, kind Bank), then record their opening balance.</div> : (
          <table className="w-full text-sm">
            <tbody>
              {o.cash.map((c) => (
                <tr key={c.id} className={cn("border-b last:border-0", !c.active && "opacity-50")}>
                  <td className="px-4 py-2 tabular-nums text-muted-foreground">{c.code}</td>
                  <td className="px-4 py-2 font-medium">{c.name}{c.bankName && <span className="ml-2 text-xs text-muted-foreground">{c.bankName}{c.accountNo ? ` · ${c.accountNo}` : ""}</span>}</td>
                  <td className={cn("px-4 py-2 text-right font-semibold tabular-nums", c.balance < 0 && "text-tone-red")}>{bdt(c.balance)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr className="border-t bg-muted/40 font-semibold"><td /><td className="px-4 py-2">Total</td><td className="px-4 py-2 text-right tabular-nums">{bdt(o.totalCash)}</td></tr></tfoot>
          </table>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Stat label="Loans still owed" value={bdt(o.loansOwed)} tone="orange" />
        <Stat label="Books closed up to" value={o.lockedUntil ?? "Open"} hint="Nothing can be posted on or before this date" />
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ day book

function DayBook({ from, to, onOpen }: { from: string; to: string; onOpen: (id: Id<"journals">) => void }) {
  const [status, setStatus] = useState("")
  const [type, setType] = useState("")
  const [q, setQ] = useState("")
  const d = useQuery(api.ledger.journals, { from, to, status: status || undefined, type: type || undefined })
  const rows = useMemo(() => {
    if (!d) return []
    const term = q.trim().toLowerCase()
    return term ? d.rows.filter((j) => `${jv(j.no)} ${j.memo} ${j.party ?? ""} ${j.reference ?? ""}`.toLowerCase().includes(term)) : d.rows
  }, [d, q])
  if (d === undefined) return <Loading />
  if (!d) return <Empty title="No access" />
  const accName = (id: string) => { const a = (d.accounts as any)[id]; return a ? a.name : "?" }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="h-8 rounded-md border bg-background px-2 text-sm">
          <option value="">All statuses</option><option value="pending">Pending approval</option><option value="posted">Posted</option><option value="rejected">Rejected</option><option value="void">Void</option>
        </select>
        <select value={type} onChange={(e) => setType(e.target.value)} className="h-8 rounded-md border bg-background px-2 text-sm">
          <option value="">All types</option>{Object.entries(JOURNAL_TYPE_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search narration, party, JV no…" className="h-8 w-64" />
        {d.pendingAll > 0 && <button type="button" onClick={() => setStatus("pending")}><Pill tone="amber">{d.pendingAll} waiting for approval</Pill></button>}
        <span className="ml-auto text-xs text-muted-foreground">{rows.length} entries</span>
      </div>
      {rows.length === 0 ? <Empty title="No entries in this period" /> : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full text-sm" data-testid="daybook">
            <thead className="border-b bg-muted/40 text-xs text-muted-foreground"><tr>
              <th className="px-3 py-2 text-left">Date</th><th className="px-3 py-2 text-left">Voucher</th><th className="px-3 py-2 text-left">Type</th>
              <th className="px-3 py-2 text-left">Narration</th><th className="px-3 py-2 text-left">Accounts</th>
              <th className="px-3 py-2 text-right">Money in</th><th className="px-3 py-2 text-right">Money out</th><th className="px-3 py-2 text-right">Amount</th>
              <th className="px-3 py-2 text-left">Status</th>
            </tr></thead>
            <tbody>
              {rows.map((j) => (
                <tr key={j._id} onClick={() => onOpen(j._id)} className={cn("cursor-pointer border-b last:border-0 hover:bg-accent/50", (j.status === "void" || j.status === "rejected") && "text-muted-foreground line-through decoration-1")}>
                  <td className="px-3 py-2 tabular-nums whitespace-nowrap">{j.date}</td>
                  <td className="px-3 py-2 tabular-nums whitespace-nowrap">{jv(j.no)}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{JOURNAL_TYPE_LABEL[j.type] ?? j.type}</td>
                  <td className="px-3 py-2">{j.memo}{j.party && <div className="text-xs text-muted-foreground">{j.party}</div>}</td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">{[...new Set(j.lines.map((l) => accName(l.accountId)))].join(" · ")}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-tone-green">{j.cashIn ? bdt(j.cashIn) : ""}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-tone-red">{j.cashOut ? bdt(j.cashOut) : ""}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{bdt(j.total)}</td>
                  <td className="px-3 py-2"><Pill tone={STATUS_TONE[j.status] ?? "gray"}>{j.status}</Pill></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ ledger

function AccountSelect({ accounts, value, onChange, filter, placeholder, className }: { accounts: Acc[]; value: string; onChange: (id: string) => void; filter?: (a: Acc) => boolean; placeholder?: string; className?: string }) {
  const list = accounts.filter((a) => (filter ? filter(a) : true))
  const types = (["asset", "liability", "equity", "income", "expense"] as AccType[]).filter((t) => list.some((a) => a.type === t))
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={cn("h-9 w-full rounded-md border bg-background px-2 text-sm", className)}>
      <option value="">{placeholder ?? "Choose account…"}</option>
      {types.map((t) => (
        <optgroup key={t} label={ACC_TYPE_LABEL[t]}>
          {list.filter((a) => a.type === t).map((a) => <option key={a._id} value={a._id} disabled={!a.active}>{a.code} · {a.name}{a.active ? "" : " (inactive)"}</option>)}
        </optgroup>
      ))}
    </select>
  )
}

function LedgerView({ accounts, accId, from, to, onPick, onOpen }: { accounts: Acc[]; accId?: string; from: string; to: string; onPick: (id: string) => void; onOpen: (id: Id<"journals">) => void }) {
  const valid = accounts.find((a) => a._id === accId)
  const d = useQuery(api.ledger.ledger, valid ? { accountId: valid._id, from, to } : "skip")
  return (
    <div className="space-y-3">
      <div className="max-w-md no-print"><AccountSelect accounts={accounts} value={accId ?? ""} onChange={onPick} placeholder="Pick an account to see its ledger…" /></div>
      {!valid ? <Empty title="Pick an account">The ledger shows every posted entry for one account with its running balance.</Empty> : d === undefined ? <Loading /> : !d ? <Empty title="Not found" /> : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <div className="border-b px-4 py-2"><span className="font-semibold">{d.account.code} · {d.account.name}</span><span className="ml-2 text-xs text-muted-foreground">{ACC_TYPE_LABEL[d.account.type as AccType]} · {from} to {to}</span></div>
          <table className="w-full text-sm" data-testid="ledger">
            <thead className="border-b bg-muted/40 text-xs text-muted-foreground"><tr>
              <th className="px-3 py-2 text-left">Date</th><th className="px-3 py-2 text-left">Voucher</th><th className="px-3 py-2 text-left">Narration</th><th className="px-3 py-2 text-left">Against</th>
              <th className="px-3 py-2 text-right">Debit</th><th className="px-3 py-2 text-right">Credit</th><th className="px-3 py-2 text-right">Balance</th>
            </tr></thead>
            <tbody>
              <tr className="border-b bg-muted/20 font-medium"><td className="px-3 py-2" colSpan={6}>Opening balance</td><td className="px-3 py-2 text-right tabular-nums">{bdt(d.opening)}</td></tr>
              {d.lines.map((l: any, i: number) => (
                <tr key={i} onClick={() => onOpen(l.journalId)} className="cursor-pointer border-b hover:bg-accent/50">
                  <td className="px-3 py-2 tabular-nums whitespace-nowrap">{l.date}</td>
                  <td className="px-3 py-2 tabular-nums whitespace-nowrap">{jv(l.no)}</td>
                  <td className="px-3 py-2">{l.memo}{l.party && <div className="text-xs text-muted-foreground">{l.party}</div>}</td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">{l.against}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{l.debit ? bdt(l.debit) : ""}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{l.credit ? bdt(l.credit) : ""}</td>
                  <td className={cn("px-3 py-2 text-right tabular-nums", l.balance < 0 && "text-tone-red")}>{bdt(l.balance)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr className="border-t bg-muted/40 font-semibold">
              <td className="px-3 py-2" colSpan={4}>Closing balance</td>
              <td className="px-3 py-2 text-right tabular-nums">{bdt(d.debits)}</td><td className="px-3 py-2 text-right tabular-nums">{bdt(d.credits)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{bdt(d.closing)}</td>
            </tr></tfoot>
          </table>
        </div>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ statements

function TrialBalance({ asOf, onPick }: { asOf: string; onPick: (id: string) => void }) {
  const d = useQuery(api.ledger.trialBalance, { asOf })
  if (d === undefined) return <Loading />
  if (!d) return <Empty title="No access" />
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <div className="flex items-center gap-2 border-b px-4 py-2"><span className="font-semibold">Trial balance as at {asOf}</span>
        {d.balanced ? <Pill tone="green">Balanced</Pill> : <Pill tone="red">Not balanced — check entries</Pill>}</div>
      <table className="w-full text-sm" data-testid="trial-balance">
        <thead className="border-b bg-muted/40 text-xs text-muted-foreground"><tr><th className="px-3 py-2 text-left">Code</th><th className="px-3 py-2 text-left">Account</th><th className="px-3 py-2 text-left">Type</th><th className="px-3 py-2 text-right">Debit</th><th className="px-3 py-2 text-right">Credit</th></tr></thead>
        <tbody>{d.rows.map((r) => (
          <tr key={r.id} onClick={() => onPick(r.id)} className="cursor-pointer border-b hover:bg-accent/50">
            <td className="px-3 py-2 tabular-nums">{r.code}</td><td className="px-3 py-2">{r.name}</td><td className="px-3 py-2 text-xs text-muted-foreground">{ACC_TYPE_LABEL[r.type as AccType]}</td>
            <td className="px-3 py-2 text-right tabular-nums">{r.debit ? bdt(r.debit) : ""}</td><td className="px-3 py-2 text-right tabular-nums">{r.credit ? bdt(r.credit) : ""}</td>
          </tr>))}</tbody>
        <tfoot><tr className="border-t bg-muted/40 font-semibold"><td className="px-3 py-2" colSpan={3}>Total</td><td className="px-3 py-2 text-right tabular-nums">{bdt(d.debit)}</td><td className="px-3 py-2 text-right tabular-nums">{bdt(d.credit)}</td></tr></tfoot>
      </table>
    </div>
  )
}

type GroupBlock = { groups: { group: string; total: number; rows: { id: string; code: string; name: string; amount: number }[] }[]; total: number }

function Section({ title, block, totalLabel }: { title: string; block: GroupBlock; totalLabel: string }) {
  return (
    <>
      <tr className="bg-muted/40"><td className="px-4 py-2 font-semibold" colSpan={2}>{title}</td></tr>
      {block.groups.length === 0 && <tr><td className="px-6 py-1.5 text-muted-foreground" colSpan={2}>—</td></tr>}
      {block.groups.map((g) => (
        <GroupRows key={g.group} g={g} />
      ))}
      <tr className="border-b font-semibold"><td className="px-4 py-2">{totalLabel}</td><td className="px-4 py-2 text-right tabular-nums">{bdt(block.total)}</td></tr>
    </>
  )
}
function GroupRows({ g }: { g: GroupBlock["groups"][number] }) {
  return (
    <>
      <tr><td className="px-6 pt-2 text-xs font-semibold text-muted-foreground" colSpan={2}>{g.group}</td></tr>
      {g.rows.map((r) => <tr key={r.id}><td className="px-8 py-1">{r.code} · {r.name}</td><td className="px-4 py-1 text-right tabular-nums">{bdt(r.amount)}</td></tr>)}
    </>
  )
}

function ProfitLoss({ from, to }: { from: string; to: string }) {
  const d = useQuery(api.ledger.profitLoss, { from, to })
  if (d === undefined) return <Loading />
  if (!d) return <Empty title="No access" />
  return (
    <div className="max-w-3xl overflow-x-auto rounded-xl border bg-card">
      <div className="border-b px-4 py-2 font-semibold">Profit & loss statement · {from} to {to}</div>
      <table className="w-full text-sm" data-testid="pl"><tbody>
        <Section title="Income" block={d.income} totalLabel="Total income" />
        <Section title="Cost of sales" block={d.cogs} totalLabel="Total cost of sales" />
        <tr className="border-b bg-muted/20 font-semibold"><td className="px-4 py-2">Gross profit</td><td className={cn("px-4 py-2 text-right tabular-nums", d.gross < 0 && "text-tone-red")}>{bdt(d.gross)}</td></tr>
        <Section title="Operating expenses" block={d.opex} totalLabel="Total operating expenses" />
        <tr className="bg-muted/40 text-base font-bold"><td className="px-4 py-3">{d.net >= 0 ? "Net profit" : "Net loss"}</td><td className={cn("px-4 py-3 text-right tabular-nums", d.net < 0 ? "text-tone-red" : "text-tone-green")}>{bdt(d.net)}</td></tr>
      </tbody></table>
    </div>
  )
}

function BalanceSheet({ asOf }: { asOf: string }) {
  const d = useQuery(api.ledger.balanceSheet, { asOf })
  if (d === undefined) return <Loading />
  if (!d) return <Empty title="No access" />
  return (
    <div className="max-w-3xl overflow-x-auto rounded-xl border bg-card">
      <div className="flex items-center gap-2 border-b px-4 py-2"><span className="font-semibold">Balance sheet as at {asOf}</span>{d.balanced ? <Pill tone="green">Assets = Liabilities + Equity</Pill> : <Pill tone="red">Does not balance</Pill>}</div>
      <table className="w-full text-sm" data-testid="bs"><tbody>
        <Section title="Assets" block={d.assets} totalLabel="Total assets" />
        <Section title="Liabilities" block={d.liabilities} totalLabel="Total liabilities" />
        <Section title="Equity" block={d.equity} totalLabel="Total equity (before profit)" />
        <tr className="border-b"><td className="px-4 py-2">Profit / (loss) to date</td><td className={cn("px-4 py-2 text-right tabular-nums", d.profit < 0 && "text-tone-red")}>{bdt(d.profit)}</td></tr>
        <tr className="bg-muted/40 font-bold"><td className="px-4 py-3">Total liabilities & equity</td><td className="px-4 py-3 text-right tabular-nums">{bdt(d.totalLE)}</td></tr>
      </tbody></table>
    </div>
  )
}

function CashFlow({ from, to }: { from: string; to: string }) {
  const d = useQuery(api.ledger.cashFlow, { from, to })
  if (d === undefined) return <Loading />
  if (!d) return <Empty title="No access" />
  const block = (title: string, s: typeof d.operating) => (
    <>
      <tr className="bg-muted/40"><td className="px-4 py-2 font-semibold" colSpan={3}>{title}</td></tr>
      {s.rows.length === 0 && <tr><td className="px-6 py-1.5 text-muted-foreground" colSpan={3}>—</td></tr>}
      {s.rows.map((r) => (
        <tr key={r.id}><td className="px-6 py-1">{r.code} · {r.name}</td>
          <td className="px-4 py-1 text-right tabular-nums text-tone-green">{r.inflow ? bdt(r.inflow) : ""}</td>
          <td className="px-4 py-1 text-right tabular-nums text-tone-red">{r.outflow ? bdt(r.outflow) : ""}</td></tr>
      ))}
      <tr className="border-b font-semibold"><td className="px-4 py-2">Net cash from {title.toLowerCase()}</td><td className={cn("px-4 py-2 text-right tabular-nums", s.net < 0 && "text-tone-red")} colSpan={2}>{bdt(s.net)}</td></tr>
    </>
  )
  return (
    <div className="max-w-3xl overflow-x-auto rounded-xl border bg-card">
      <div className="flex items-center gap-2 border-b px-4 py-2"><span className="font-semibold">Cash-flow statement · {from} to {to}</span>{d.balanced ? <Pill tone="green">Matches bank & cash ledgers</Pill> : <Pill tone="red">Mismatch</Pill>}</div>
      <table className="w-full text-sm" data-testid="cf">
        <thead className="border-b text-xs text-muted-foreground"><tr><th className="px-4 py-2 text-left">Where money came from / went</th><th className="px-4 py-2 text-right">In</th><th className="px-4 py-2 text-right">Out</th></tr></thead>
        <tbody>
          <tr className="border-b font-medium"><td className="px-4 py-2">Opening cash & bank</td><td className="px-4 py-2 text-right tabular-nums" colSpan={2}>{bdt(d.opening)}</td></tr>
          {block("Operating activities", d.operating)}
          {block("Investing activities", d.investing)}
          {block("Financing activities", d.financing)}
          {d.recon !== 0 && (
            <tr className="border-b" data-testid="cf-recon"><td className="px-4 py-2"><div className="font-semibold">Bank matching — money with no record</div><div className="text-xs text-muted-foreground">Gap between the records and the real bank balance, built up over the whole year and booked on the day the bank was matched. Not this period's spending; under investigation.</div></td><td className={cn("px-4 py-2 text-right tabular-nums align-top", d.recon < 0 && "text-tone-red")} colSpan={2}>{bdt(d.recon)}</td></tr>
          )}
          <tr className="border-b font-semibold"><td className="px-4 py-2">Net change in cash</td><td className={cn("px-4 py-2 text-right tabular-nums", d.net < 0 && "text-tone-red")} colSpan={2}>{bdt(d.net)}</td></tr>
          <tr className="bg-muted/40 font-bold"><td className="px-4 py-3">Closing cash & bank</td><td className="px-4 py-3 text-right tabular-nums" colSpan={2}>{bdt(d.closing)}</td></tr>
        </tbody>
      </table>
    </div>
  )
}

// ------------------------------------------------------------------ loans

function Loans({ onOpen, canEnter, onNew }: { onOpen: (id: Id<"journals">) => void; canEnter: boolean; onNew: () => void }) {
  const d = useQuery(api.ledger.loans)
  if (d === undefined) return <Loading />
  if (!d) return <Empty title="No access" />
  if (!d.length) return <Empty title="No loans recorded">{canEnter ? <Button size="sm" className="mt-2" onClick={onNew}><Landmark /> Record a loan</Button> : null}</Empty>
  const open = d.filter((l) => l.active && l.owed > 0)
  const totalOwed = d.reduce((x, l) => x + Math.max(0, l.owed), 0)
  const KIND = {
    borrowed: { label: "Borrowed", sign: "+", cls: "text-tone-orange" },
    interest: { label: "Interest", sign: "+", cls: "text-tone-red" },
    repaid: { label: "Repaid", sign: "−", cls: "text-tone-green" },
  } as const
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 rounded-xl border bg-card px-4 py-3" data-testid="loans-summary">
        <div><div className="text-xs text-muted-foreground">Total still owed</div><div className="text-2xl font-bold tabular-nums text-tone-orange">{bdt(totalOwed)}</div></div>
        <div className="text-sm text-muted-foreground">{open.length} loan{open.length === 1 ? "" : "s"} open: {open.map((l) => `${l.lender ?? l.name} ${bdt(l.owed)}`).join(" · ") || "none"}</div>
      </div>
      {d.map((l) => {
        const due = l.borrowed + l.interest
        const pct = due > 0 ? Math.min(100, Math.round((l.repaid / due) * 100)) : 0
        const paidOff = l.owed <= 0
        return (
          <div key={l.id} className={cn("rounded-xl border bg-card", (paidOff || !l.active) && "opacity-80")} data-testid="loan-card">
            <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
              <span className="font-semibold">{l.name}</span>
              {!l.active ? <Pill tone="gray">Closed</Pill> : paidOff ? <Pill tone="green">Paid off</Pill> : <Pill tone="amber">{bdt(l.owed)} owed</Pill>}
              <span className="text-xs text-muted-foreground">{l.code}{l.date ? ` · since ${l.date}` : ""}</span>
              {l.terms && <div className="w-full text-xs text-muted-foreground">{l.terms}</div>}
            </div>
            <div className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
              <Stat label="Borrowed" value={bdt(l.borrowed)} hint={l.principal && l.principal !== l.borrowed ? `Loan amount ${bdt(l.principal)}` : undefined} />
              <Stat label="Interest charged" value={bdt(l.interest)} tone={l.interest ? "red" : undefined} />
              <Stat label="Repaid" value={bdt(l.repaid)} tone="green" />
              <Stat label="Still owed" value={bdt(l.owed)} tone={paidOff ? "green" : "orange"} />
            </div>
            <div className="px-4 pb-3">
              <div className="mb-1 flex justify-between text-xs text-muted-foreground"><span>{pct}% paid back</span><span>{bdt(l.repaid)} of {bdt(due)}</span></div>
              <div className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-tone-green" style={{ width: `${pct}%`, backgroundColor: "#16a34a" }} /></div>
            </div>
            <div className="grid gap-4 px-4 pb-4 lg:grid-cols-2">
              <details open={!paidOff} className="min-w-0">
                <summary className="mb-1 cursor-pointer text-xs font-semibold text-muted-foreground">Loan history ({l.history.length})</summary>
                {l.history.length === 0 ? <div className="text-sm text-muted-foreground">—</div> : (
                  <table className="w-full text-sm"><tbody>{l.history.map((e: any, i: number) => (
                    <tr key={`${e.id}-${i}`} onClick={() => onOpen(e.id)} className="cursor-pointer border-b last:border-0 hover:bg-accent/50">
                      <td className="py-1 pr-2 tabular-nums whitespace-nowrap">{e.date}</td>
                      <td className="py-1 pr-2"><span className={cn("mr-1 text-xs font-medium", KIND[e.kind as keyof typeof KIND].cls)}>{KIND[e.kind as keyof typeof KIND].label}</span><span className="text-muted-foreground">{e.memo}</span></td>
                      <td className={cn("py-1 text-right tabular-nums whitespace-nowrap", KIND[e.kind as keyof typeof KIND].cls)}>{KIND[e.kind as keyof typeof KIND].sign}{bdt(e.amount)}</td>
                    </tr>
                  ))}</tbody></table>
                )}
              </details>
              <div className="min-w-0">
                <div className="mb-1 text-xs font-semibold text-muted-foreground">Where the loan money went</div>
                {l.spending.length === 0 ? (
                  <div className="text-sm text-muted-foreground">Not tagged yet. When paying with loan money, pick this loan in “Paid from loan” on the Money out form to see where it went.</div>
                ) : (
                  <>
                    <div className="mb-2 flex gap-4 text-sm"><span>Spent (tagged): <b className="tabular-nums">{bdt(l.spent)}</b></span><span>Not accounted for: <b className={cn("tabular-nums", l.unaccounted > 0 ? "text-tone-red" : "text-tone-green")}>{bdt(l.unaccounted)}</b></span></div>
                    <table className="w-full text-sm"><tbody>{l.spending.map((s: any) => (
                      <tr key={s.name} className="border-b last:border-0"><td className="py-1">{s.name}</td><td className="py-1 text-right tabular-nums">{bdt(s.amount)}</td><td className="w-16 py-1 text-right text-xs text-muted-foreground">{l.borrowed ? Math.round((s.amount / l.borrowed) * 100) : 0}%</td></tr>
                    ))}</tbody></table>
                    {l.entries.length > 0 && (
                      <details className="mt-2"><summary className="cursor-pointer text-xs text-muted-foreground">Entries paid from this loan ({l.entries.length})</summary>
                        <table className="w-full text-sm"><tbody>{l.entries.map((e: any) => (
                          <tr key={e.id} onClick={() => onOpen(e.id)} className="cursor-pointer border-b last:border-0 hover:bg-accent/50"><td className="py-1 tabular-nums whitespace-nowrap">{e.date}</td><td className="py-1">{e.memo}</td><td className="py-1 text-right tabular-nums">{bdt(e.amount)}</td></tr>
                        ))}</tbody></table>
                      </details>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

// ------------------------------------------------------------------ chart of accounts

function Chart({ accounts, canAdmin, lockedUntil, onPick }: { accounts: Acc[]; canAdmin: boolean; lockedUntil: string | null; onPick: (id: string) => void }) {
  const [edit, setEdit] = useState<Partial<Acc> | null>(null)
  const setLock = useMutation(api.ledger.setLock)
  const [lockDate, setLockDate] = useState(lockedUntil ?? "")
  const types: AccType[] = ["asset", "liability", "equity", "income", "expense"]
  return (
    <div className="space-y-4">
      {canAdmin && (
        <div className="flex flex-wrap items-end gap-2 rounded-xl border bg-card p-3 no-print">
          <Button size="sm" onClick={() => setEdit({ type: "asset", kind: "bank", group: "Cash & bank", active: true })}><Plus /> Add bank / bKash / cash account</Button>
          <Button size="sm" variant="outline" onClick={() => setEdit({ type: "expense", kind: "normal", group: "", active: true })}><Plus /> Add other account</Button>
          <div className="ml-auto flex items-end gap-2">
            <div><Label className="text-xs">Close books up to (month-end)</Label><Input type="date" value={lockDate} onChange={(e) => setLockDate(e.target.value)} className="h-8 w-40" /></div>
            <Button size="sm" variant="outline" onClick={async () => { try { await setLock({ until: lockDate || undefined }); toast.success(lockDate ? `Books closed up to ${lockDate}` : "Books reopened") } catch (e) { toast.error(errMsg(e)) } }}><Lock /> {lockDate ? "Close" : "Reopen all"}</Button>
          </div>
        </div>
      )}
      {types.map((t) => (
        <div key={t} className="overflow-x-auto rounded-xl border bg-card">
          <div className="border-b px-4 py-2 font-semibold">{ACC_TYPE_LABEL[t]}</div>
          <table className="w-full text-sm"><tbody>
            {accounts.filter((a) => a.type === t).map((a) => (
              <tr key={a._id} className={cn("border-b last:border-0", !a.active && "opacity-50")}>
                <td className="w-20 px-4 py-1.5 tabular-nums text-muted-foreground">{a.code}</td>
                <td className="px-4 py-1.5"><button type="button" className="font-medium hover:underline" onClick={() => onPick(a._id)}>{a.name}</button>
                  {isCashKind(a.kind) && <Pill tone="blue" className="ml-2">{a.kind === "mobile" ? "bKash/Nagad" : a.kind}</Pill>}
                  {a.kind === "loan" && <Pill tone="orange" className="ml-2">loan</Pill>}
                  {a.kind === "fixed" && <Pill tone="violet" className="ml-2">fixed asset</Pill>}
                  {!a.active && <Pill tone="gray" className="ml-2">inactive</Pill>}</td>
                <td className="px-4 py-1.5 text-xs text-muted-foreground">{a.group}</td>
                <td className={cn("px-4 py-1.5 text-right tabular-nums", a.balance < 0 && "text-tone-red")}>{bdt(a.balance)}</td>
                <td className="w-16 px-2 text-right">{canAdmin && a.kind !== "loan" && <Button size="xs" variant="ghost" onClick={() => setEdit(a)}>Edit</Button>}</td>
              </tr>
            ))}
          </tbody></table>
        </div>
      ))}
      {edit && <AccountDialog acc={edit} onClose={() => setEdit(null)} />}
    </div>
  )
}

function AccountDialog({ acc, onClose }: { acc: Partial<Acc>; onClose: () => void }) {
  const save = useMutation(api.ledger.saveAccount)
  const [f, setF] = useState({ code: acc.code ?? "", name: acc.name ?? "", type: acc.type ?? "asset", kind: acc.kind ?? "normal", group: acc.group ?? "", bankName: acc.bankName ?? "", accountNo: acc.accountNo ?? "", note: acc.note ?? "", active: acc.active ?? true })
  const set = (k: string, v: any) => setF((x) => ({ ...x, [k]: v }))
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>{acc._id ? "Edit account" : "New account"}</DialogTitle></DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          <div><Label>Code</Label><Input value={f.code} onChange={(e) => set("code", e.target.value)} placeholder="e.g. 1021" /></div>
          <div><Label>Type</Label>
            <select value={f.type} onChange={(e) => set("type", e.target.value)} className="h-9 w-full rounded-md border bg-background px-2 text-sm">
              {Object.entries(ACC_TYPE_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select></div>
          <div className="col-span-2"><Label>Name</Label><Input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="e.g. EBL current account" /></div>
          <div><Label>Kind</Label>
            <select value={f.kind} onChange={(e) => set("kind", e.target.value)} className="h-9 w-full rounded-md border bg-background px-2 text-sm">
              <option value="normal">Normal</option><option value="bank">Bank account</option><option value="mobile">bKash / Nagad</option><option value="cash">Cash</option><option value="fixed">Fixed asset</option>
            </select></div>
          <div><Label>Group</Label><Input value={f.group} onChange={(e) => set("group", e.target.value)} placeholder="e.g. Cash & bank, Marketing" /></div>
          {(f.kind === "bank" || f.kind === "mobile") && <>
            <div><Label>Bank / provider</Label><Input value={f.bankName} onChange={(e) => set("bankName", e.target.value)} placeholder="Eastern Bank" /></div>
            <div><Label>Account no. (last digits)</Label><Input value={f.accountNo} onChange={(e) => set("accountNo", e.target.value)} placeholder="…4821" /></div>
          </>}
          <div className="col-span-2"><Label>Note</Label><Input value={f.note} onChange={(e) => set("note", e.target.value)} /></div>
          <label className="col-span-2 flex items-center gap-2 text-sm"><input type="checkbox" checked={f.active} onChange={(e) => set("active", e.target.checked)} /> Active</label>
          {!acc._id && isCashKind(f.kind) && <p className="col-span-2 text-xs text-muted-foreground">After saving, record what is in it today with a Journal → “Opening balance” (debit this account, credit 3900 Opening balance equity).</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={busy} onClick={async () => {
            setBusy(true)
            try { await save({ id: acc._id, code: f.code, name: f.name, type: f.type, kind: f.kind, group: f.group, bankName: f.bankName, accountNo: f.accountNo, note: f.note, active: f.active }); toast.success("Saved"); onClose() } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
          }}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ------------------------------------------------------------------ audit log

function AuditLog({ onOpen }: { onOpen: (id: Id<"journals">) => void }) {
  const d = useQuery(api.ledger.auditLog)
  if (d === undefined) return <Loading />
  if (!d) return <Empty title="No access" />
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <table className="w-full text-sm">
        <thead className="border-b bg-muted/40 text-xs text-muted-foreground"><tr><th className="px-3 py-2 text-left">When</th><th className="px-3 py-2 text-left">Who</th><th className="px-3 py-2 text-left">Action</th><th className="px-3 py-2 text-left">Detail</th></tr></thead>
        <tbody>{d.map((r) => (
          <tr key={r._id} onClick={() => r.journalId && onOpen(r.journalId)} className={cn("border-b last:border-0", r.journalId && "cursor-pointer hover:bg-accent/50")}>
            <td className="px-3 py-1.5 whitespace-nowrap">{dateTime(r.at)}</td><td className="px-3 py-1.5">{r.byName}</td><td className="px-3 py-1.5">{r.action}</td><td className="px-3 py-1.5">{r.detail}</td>
          </tr>))}</tbody>
      </table>
    </div>
  )
}

// ------------------------------------------------------------------ dialogs: entry, loan, journal detail

function useUpload() {
  const getUrl = useMutation(api.ledger.uploadUrl)
  return async (file: File) => {
    const url = await getUrl({})
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file })
    if (!r.ok) throw new Error("Upload failed")
    const { storageId } = await r.json()
    return { id: storageId as Id<"_storage">, name: file.name }
  }
}

function Files({ files, setFiles }: { files: { id: Id<"_storage">; name: string }[]; setFiles: (f: { id: Id<"_storage">; name: string }[]) => void }) {
  const upload = useUpload()
  const [busy, setBusy] = useState(false)
  return (
    <div>
      <Label>Proof (bank slip, bKash screenshot, invoice)</Label>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        {files.map((f, i) => <span key={i} className="flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs"><Paperclip className="size-3" />{f.name}<button type="button" onClick={() => setFiles(files.filter((_, j) => j !== i))}><X className="size-3" /></button></span>)}
        <label className={cn("cursor-pointer rounded-md border px-2 py-1 text-xs hover:bg-accent", busy && "opacity-50")}>
          {busy ? "Uploading…" : "+ Attach"}
          <input type="file" accept="image/*,application/pdf" className="hidden" disabled={busy} onChange={async (e) => {
            const file = e.target.files?.[0]; e.target.value = ""
            if (!file) return
            if (file.size > 10 * 1024 * 1024) { toast.error("Max 10 MB"); return }
            setBusy(true)
            try { setFiles([...files, await upload(file)]) } catch (err) { toast.error(errMsg(err)) } finally { setBusy(false) }
          }} />
        </label>
      </div>
    </div>
  )
}

const parseTaka = (s: string) => { const n = Number(s.replace(/,/g, "")); return s.trim() === "" || !Number.isFinite(n) ? NaN : n }

function EntryDialog({ kind: initialKind, edit, accounts, onClose }: { kind: EntryKind; edit?: any; accounts: Acc[]; onClose: () => void }) {
  const save = useMutation(api.ledger.saveEntry)
  const cashAccs = (a: Acc) => isCashKind(a.kind)
  const nonCash = (a: Acc) => !isCashKind(a.kind)
  const loans = accounts.filter((a) => a.kind === "loan" && a.active)
  const [kind, setKind] = useState<EntryKind>(initialKind)
  const simpleFromEdit = () => {
    if (!edit || edit.type === "journal" || edit.type === "opening") return null
    const cashLine = edit.lines.find((l: any) => isCashKind(accounts.find((a) => a._id === l.accountId)?.kind))
    const otherLine = edit.lines.find((l: any) => l !== cashLine)
    return { cash: cashLine?.accountId ?? "", other: otherLine?.accountId ?? "", amount: String(edit.total / 100) }
  }
  const s0 = simpleFromEdit()
  const [date, setDate] = useState<string>(edit?.date ?? bdToday())
  const [amount, setAmount] = useState(s0?.amount ?? "")
  const [cash, setCash] = useState<string>(s0?.cash ?? "")
  const [other, setOther] = useState<string>(s0?.other ?? "")
  const [memo, setMemo] = useState<string>(edit?.memo ?? "")
  const [party, setParty] = useState<string>(edit?.party ?? "")
  const [reference, setReference] = useState<string>(edit?.reference ?? "")
  const [loanId, setLoanId] = useState<string>(edit?.loanId ?? "")
  const [files, setFiles] = useState<{ id: Id<"_storage">; name: string }[]>(edit?.rawFiles ?? [])
  const [lines, setLines] = useState<{ accountId: string; debit: string; credit: string; memo: string }[]>(
    edit && (edit.type === "journal" || edit.type === "opening")
      ? edit.lines.map((l: any) => ({ accountId: l.accountId, debit: l.debit ? String(l.debit / 100) : "", credit: l.credit ? String(l.credit / 100) : "", memo: l.memo ?? "" }))
      : [{ accountId: "", debit: "", credit: "", memo: "" }, { accountId: "", debit: "", credit: "", memo: "" }],
  )
  const [busy, setBusy] = useState(false)
  const isJournal = kind === "journal" || kind === "opening"
  const drTotal = lines.reduce((x, l) => x + (parseTaka(l.debit) || 0), 0)
  const crTotal = lines.reduce((x, l) => x + (parseTaka(l.credit) || 0), 0)
  const diff = Math.round((drTotal - crTotal) * 100)

  const title = edit ? `Correct ${jv(edit.no)}` : kind === "receipt" ? "Money in" : kind === "payment" ? "Money out" : kind === "transfer" ? "Transfer between accounts" : "Journal entry"

  async function submit() {
    try {
      let built: { accountId: Id<"glAccounts">; debit: number; credit: number; memo?: string }[]
      if (isJournal) {
        built = lines.filter((l) => l.accountId).map((l) => {
          const d = l.debit.trim() ? toPoisha(parseTaka(l.debit)) : 0
          const c = l.credit.trim() ? toPoisha(parseTaka(l.credit)) : 0
          return { accountId: l.accountId as Id<"glAccounts">, debit: d, credit: c, memo: l.memo || undefined }
        })
      } else {
        const amt = parseTaka(amount)
        if (!(amt > 0)) throw new Error("Enter the amount")
        const p = toPoisha(amt)
        if (!cash) throw new Error(kind === "transfer" ? "Pick the account the money leaves" : "Pick the bank / cash account")
        if (!other) throw new Error(kind === "transfer" ? "Pick the account the money goes to" : kind === "receipt" ? "Pick what the money is for (e.g. Sales, Loan, Pathao payout)" : "Pick what the money was spent on")
        if (kind === "receipt") built = [{ accountId: cash as any, debit: p, credit: 0 }, { accountId: other as any, debit: 0, credit: p }]
        else if (kind === "payment") built = [{ accountId: other as any, debit: p, credit: 0 }, { accountId: cash as any, debit: 0, credit: p }]
        else built = [{ accountId: other as any, debit: p, credit: 0 }, { accountId: cash as any, debit: 0, credit: p }]
      }
      setBusy(true)
      const id = await save({ id: edit?._id, type: kind, date, memo, party: party || undefined, reference: reference || undefined, lines: built, loanId: (loanId || undefined) as any, files })
      void id
      toast.success("Saved — waiting for approval by another person")
      onClose()
    } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className={cn(isJournal ? "sm:max-w-3xl" : "sm:max-w-lg")}>
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        {!edit && (
          <div className="flex flex-wrap gap-1">
            {(["receipt", "payment", "transfer", "journal", "opening"] as EntryKind[]).map((k) => (
              <button key={k} type="button" onClick={() => setKind(k)} className={cn("rounded-md border px-2.5 py-1 text-xs", kind === k ? "border-foreground bg-foreground text-background" : "hover:bg-accent")}>{JOURNAL_TYPE_LABEL[k]}</button>
            ))}
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <div><Label>Date</Label><Input type="date" value={date} max={bdToday()} onChange={(e) => setDate(e.target.value)} /></div>
          {!isJournal && <div><Label>Amount (৳)</Label><Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0" data-testid="entry-amount" /></div>}
          {!isJournal && (
            <>
              <div className="col-span-2"><Label>{kind === "receipt" ? "Received into" : kind === "payment" ? "Paid from" : "From account"}</Label>
                <AccountSelect accounts={accounts} value={cash} onChange={setCash} filter={cashAccs} placeholder="Bank / bKash / cash account…" /></div>
              <div className="col-span-2"><Label>{kind === "receipt" ? "Money is for (credit)" : kind === "payment" ? "Spent on (debit)" : "To account"}</Label>
                <AccountSelect accounts={accounts} value={other} onChange={setOther} filter={kind === "transfer" ? (a) => cashAccs(a) && a._id !== cash : nonCash} placeholder={kind === "receipt" ? "e.g. Online sales, Pathao receivable, Owner's capital…" : kind === "payment" ? "e.g. Meta ads, Salaries, Rent, Supplier, Loan repayment…" : "Bank / bKash / cash account…"} /></div>
            </>
          )}
          {kind !== "transfer" && !isJournal && <div className="col-span-2"><Label>{kind === "receipt" ? "Received from" : "Paid to"}</Label><Input value={party} onChange={(e) => setParty(e.target.value)} placeholder="Person or company" /></div>}
          <div className="col-span-2"><Label>Narration — what is this money for?</Label><Input value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="e.g. November office rent, Uttara" data-testid="entry-memo" /></div>
          <div><Label>Reference</Label><Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Cheque / TrxID / invoice no." /></div>
          {(kind === "payment" || kind === "journal") && loans.length > 0 && (
            <div><Label>Paid from loan</Label>
              <select value={loanId} onChange={(e) => setLoanId(e.target.value)} className="h-9 w-full rounded-md border bg-background px-2 text-sm">
                <option value="">Not from a loan</option>{loans.map((l) => <option key={l._id} value={l._id}>{l.name}</option>)}
              </select></div>
          )}
        </div>

        {isJournal && (
          <div className="space-y-2">
            <table className="w-full text-sm">
              <thead className="text-xs text-muted-foreground"><tr><th className="py-1 text-left">Account</th><th className="w-28 py-1 text-right">Debit ৳</th><th className="w-28 py-1 text-right">Credit ৳</th><th className="py-1 text-left">Line note</th><th /></tr></thead>
              <tbody>{lines.map((l, i) => (
                <tr key={i}>
                  <td className="py-1 pr-2"><AccountSelect accounts={accounts} value={l.accountId} onChange={(v) => setLines(lines.map((x, j) => (j === i ? { ...x, accountId: v } : x)))} /></td>
                  <td className="py-1 pr-2"><Input inputMode="decimal" className="text-right" value={l.debit} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, debit: e.target.value, credit: e.target.value ? "" : x.credit } : x)))} /></td>
                  <td className="py-1 pr-2"><Input inputMode="decimal" className="text-right" value={l.credit} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, credit: e.target.value, debit: e.target.value ? "" : x.debit } : x)))} /></td>
                  <td className="py-1 pr-2"><Input value={l.memo} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, memo: e.target.value } : x)))} /></td>
                  <td className="py-1">{lines.length > 2 && <Button size="icon-sm" variant="ghost" onClick={() => setLines(lines.filter((_, j) => j !== i))}><Trash2 /></Button>}</td>
                </tr>
              ))}</tbody>
              <tfoot><tr className="font-semibold"><td className="py-1"><Button size="xs" variant="outline" onClick={() => setLines([...lines, { accountId: "", debit: "", credit: "", memo: "" }])}><Plus /> Line</Button></td>
                <td className="py-1 text-right tabular-nums">{bdt(Math.round(drTotal * 100))}</td><td className="py-1 text-right tabular-nums">{bdt(Math.round(crTotal * 100))}</td>
                <td colSpan={2} className={cn("py-1 text-xs", diff ? "text-tone-red" : "text-tone-green")}>{diff ? `Difference ${bdt(Math.abs(diff))} — debits must equal credits` : "Balanced"}</td></tr></tfoot>
            </table>
            {kind === "opening" && <p className="text-xs text-muted-foreground">Opening balances: debit each bank / cash / asset with what it holds, credit each loan / payable with what you owe, and put the difference on 3900 Opening balance equity.</p>}
          </div>
        )}

        <Files files={files} setFiles={setFiles} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={busy || (isJournal && diff !== 0)} onClick={submit} data-testid="entry-save"><Check /> Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function LoanDialog({ accounts, onClose }: { accounts: Acc[]; onClose: () => void }) {
  const create = useMutation(api.ledger.createLoan)
  const [lender, setLender] = useState("")
  const [amount, setAmount] = useState("")
  const [date, setDate] = useState(bdToday())
  const [depositTo, setDepositTo] = useState("")
  const [terms, setTerms] = useState("")
  const [reference, setReference] = useState("")
  const [files, setFiles] = useState<{ id: Id<"_storage">; name: string }[]>([])
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>New loan</DialogTitle></DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          <div className="col-span-2"><Label>Lender</Label><Input value={lender} onChange={(e) => setLender(e.target.value)} placeholder="e.g. Eastern Bank SME, Mamun bhai" /></div>
          <div><Label>Amount (৳)</Label><Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="800000" /></div>
          <div><Label>Date received</Label><Input type="date" value={date} max={bdToday()} onChange={(e) => setDate(e.target.value)} /></div>
          <div className="col-span-2"><Label>Money came into</Label><AccountSelect accounts={accounts} value={depositTo} onChange={setDepositTo} filter={(a) => isCashKind(a.kind)} placeholder="Bank / cash account…" /></div>
          <div className="col-span-2"><Label>Terms</Label><Input value={terms} onChange={(e) => setTerms(e.target.value)} placeholder="Interest %, tenure, monthly instalment" /></div>
          <div className="col-span-2"><Label>Reference</Label><Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Loan account / sanction letter no." /></div>
        </div>
        <Files files={files} setFiles={setFiles} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={busy} onClick={async () => {
            try {
              const amt = parseTaka(amount)
              if (!(amt > 0)) throw new Error("Enter the loan amount")
              if (!depositTo) throw new Error("Pick the account the money came into")
              setBusy(true)
              await create({ lender, amount: toPoisha(amt), date, depositTo: depositTo as any, terms: terms || undefined, reference: reference || undefined, files })
              toast.success("Loan saved — waiting for approval by another person"); onClose()
            } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
          }}>Save loan</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function JournalDialog({ id, can, onClose, onEdit }: { id: Id<"journals">; can: { enter: boolean; approve: boolean; admin: boolean }; onClose: () => void; onEdit: (j: any) => void }) {
  const j = useQuery(api.ledger.journal, { id })
  const me = useMe()
  const mine = !!j && (j.createdBy === me.name || j.editedBy === me.name) // maker-checker: makers can't approve or void
  const approve = useMutation(api.ledger.approve)
  const reject = useMutation(api.ledger.reject)
  const voidIt = useMutation(api.ledger.voidEntry)
  const [reason, setReason] = useState("")
  const [mode, setMode] = useState<"" | "reject" | "void">("")
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast.success(ok); setMode(""); setReason("") } catch (e) { toast.error(errMsg(e)) } }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader><DialogTitle>{j ? `${jv(j.no)} · ${JOURNAL_TYPE_LABEL[j.type] ?? j.type}` : "Entry"}</DialogTitle></DialogHeader>
        {j === undefined ? <Loading /> : !j ? <Empty title="Not found" /> : (
          <div className="space-y-3 text-sm">
            <div className="flex flex-wrap items-center gap-2"><Pill tone={STATUS_TONE[j.status] ?? "gray"}>{j.status}</Pill><span>{j.date}</span>{j.party && <span>· {j.party}</span>}{j.reference && <span className="text-muted-foreground">· Ref {j.reference}</span>}{j.loanName && <Pill tone="orange">Paid from {j.loanName}</Pill>}</div>
            <div className="font-medium">{j.memo}</div>
            <table className="w-full">
              <thead className="border-b text-xs text-muted-foreground"><tr><th className="py-1 text-left">Account</th><th className="py-1 text-right">Debit</th><th className="py-1 text-right">Credit</th></tr></thead>
              <tbody>{j.lines.map((l: any, i: number) => (
                <tr key={i} className="border-b last:border-0"><td className="py-1">{l.credit ? <span className="pl-6">{l.code} · {l.name}</span> : <>{l.code} · {l.name}</>}{l.memo && <div className="text-xs text-muted-foreground">{l.memo}</div>}</td>
                  <td className="py-1 text-right tabular-nums">{l.debit ? bdt(l.debit) : ""}</td><td className="py-1 text-right tabular-nums">{l.credit ? bdt(l.credit) : ""}</td></tr>
              ))}</tbody>
              <tfoot><tr className="font-semibold"><td className="py-1">Total</td><td className="py-1 text-right tabular-nums">{bdt(j.total)}</td><td className="py-1 text-right tabular-nums">{bdt(j.total)}</td></tr></tfoot>
            </table>
            {j.files.length > 0 && <div className="flex flex-wrap gap-2">{j.files.map((f: any, i: number) => f.url && <a key={i} href={f.url} target="_blank" rel="noreferrer" className="flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs hover:bg-accent"><Paperclip className="size-3" />{f.name}</a>)}</div>}
            <div className="space-y-0.5 text-xs text-muted-foreground">
              <div>Entered by {j.createdBy} · {dateTime(j.createdAt)}{j.editedBy ? ` · corrected by ${j.editedBy}` : ""}</div>
              {j.approvedBy && <div>Posted by {j.approvedBy} · {dateTime(j.approvedAt)}</div>}
              {j.rejectedBy && <div className="text-tone-red">Rejected by {j.rejectedBy}: {j.rejectReason}</div>}
              {j.voidedBy && <div className="text-tone-red">Voided by {j.voidedBy}: {j.voidReason}{j.reversal ? ` (reverse entry ${jv(j.reversal.no)})` : ""}</div>}
              {j.original && <div>Reverses {jv(j.original.no)}</div>}
            </div>
            {mode && (
              <div className="flex gap-2"><Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={mode === "void" ? "Why void? (e.g. entered twice)" : "Reason"} />
                <Button variant="destructive" onClick={() => run(() => (mode === "void" ? voidIt({ id, reason }) : reject({ id, reason })), mode === "void" ? "Voided — reverse entry posted" : "Rejected")}>Confirm</Button></div>
            )}
          </div>
        )}
        {j && (
          <DialogFooter className="flex-wrap gap-2">
            {j.status === "pending" && can.approve && mine && <span className="mr-auto self-center text-xs text-muted-foreground">You entered this — another approver must post it.</span>}
            {j.status === "pending" && can.approve && !mine && <Button onClick={() => run(() => approve({ id }), "Approved & posted")} data-testid="entry-approve"><Check /> Approve & post</Button>}
            {(j.status === "pending" || j.status === "rejected") && can.enter && j.type !== "loan" && <Button variant="outline" onClick={() => onEdit(j)}>Correct</Button>}
            {j.status === "pending" && can.enter && <Button variant="outline" onClick={() => setMode("reject")}>{can.approve && !mine ? "Reject" : "Withdraw"}</Button>}
            {j.status === "posted" && j.type !== "reversal" && can.approve && !mine && <Button variant="outline" onClick={() => setMode("void")}>Void (reverse)</Button>}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
