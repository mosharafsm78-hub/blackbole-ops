// Profit page: order by order, what each order earned or lost, with its real costs.
//
//  • Meta spend: copied from the Meta API per campaign per day (metaSpend table). A website order gets the spend of
//    the campaign in its link, on the day it was ordered, split equally between that campaign's orders that day.
//    Every order comes from Meta (Emon), so the rest of that day's spend — campaigns whose orders can't be traced —
//    is shared equally by the day's other orders (website orders with no campaign, Messenger, WhatsApp, phone).
//    Only a day with no orders at all keeps its spend as "no order". The total always equals Meta Ads Manager
//    (a dollar ad account's spend is turned into taka at the rate in Settings → Meta Ads; see metaMoney.ts).
//  • Profit is counted the way companies book it: an order earns or costs money only once it is finished —
//    delivered (sales, product cost, courier, box, Meta), returned (courier, box, Meta; the pair goes back to stock)
//    or cancelled (its Meta). Orders still in progress (pending, approved, pre-orders, in transit) are kept apart as
//    "in progress": their pairs are stock, and the Meta already spent on them is held until they finish.
//  • Courier: Pathao's own fee for the parcel from its invoice (delivery + COD + return). Before the invoice, the fee
//    Pathao quoted when the parcel was booked (marked "not invoiced yet").
//  • Product cost: purchase price of each size in Ops. Packaging and monthly fixed costs: Settings → costs.
import { v, ConvexError } from "convex/values"
import { action, internalAction, internalQuery, query } from "./_generated/server"
import { internalMutation } from "./functions"
import { internal } from "./_generated/api"
import { getSetting, currentStaff } from "./lib"
import { hasPerm, isPreOrderSku } from "./rules"
import { cached } from "./dashboard"
import { DEFAULT_COSTS, fixedTotal, type MonthlyCosts } from "./targetPlan"
import { takaRate, type MetaAccount } from "./metaMoney"

const DAY = 86400000
const BD = 6 * 3600000
const bdDay = (t: number) => new Date(t + BD).toISOString().slice(0, 10)
const DELIVERED = ["delivered_due", "delivered_paid"]
const RETURNED = ["pending_returned", "returned", "damaged"]
/** Orders typed in by the team from a chat or call (they can't carry an ad campaign link). */
export const chatSource = (source: string) => source !== "Website"

// ---------------- Meta spend sync ----------------
export const saveSpend = internalMutation({
  args: {
    days: v.array(v.string()),
    rows: v.array(v.object({ day: v.string(), accountId: v.string(), campaignId: v.string(), campaignName: v.string(), spend: v.number() })),
    info: v.any(),
    /** accounts Meta couldn't be read for this time: their spend already in Ops is kept, not wiped */
    keepAccounts: v.optional(v.array(v.string())),
  },
  handler: async (ctx, { days, rows, info, keepAccounts }) => {
    const now = Date.now()
    const keep = new Set(keepAccounts ?? [])
    for (const d of days) for (const r of await ctx.db.query("metaSpend").withIndex("by_day", (q) => q.eq("day", d)).collect()) if (!keep.has(r.accountId)) await ctx.db.delete(r._id)
    for (const r of rows) await ctx.db.insert("metaSpend", { ...r, syncedAt: now })
    // the earliest day Ops has Meta spend for, so a date range before it is filled in from Meta first
    const cov = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", "metaSpendFrom")).unique()
    if (!cov) await ctx.db.insert("settings", { key: "metaSpendFrom", value: days[0] })
    else if (days[0] < cov.value) await ctx.db.patch(cov._id, { value: days[0] })
    if (info === null) return // a middle part of a long read: the summary is written with the last part
    const row = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", "metaSpendSync")).unique()
    const value = { at: now, from: days[0], to: days[days.length - 1], rows: rows.length, ...info }
    if (row) await ctx.db.patch(row._id, { value }); else await ctx.db.insert("settings", { key: "metaSpendSync", value })
  },
})

/** Reads Meta spend per campaign per day for every ad account in Settings, turns it into taka and stores it.
 *  An account Meta can't read is reported (and its spend already in Ops kept); the other accounts still update. */
export const syncSpend = internalAction({
  args: { from: v.optional(v.string()), to: v.optional(v.string()) },
  handler: async (ctx, a): Promise<any> => {
    const conf: any = await ctx.runQuery(internal.ads.cfgForFeed, {})
    if (!conf?.token || !conf.accounts?.length) return { configured: false }
    const to = a.to ?? bdDay(Date.now())
    const from = a.from ?? bdDay(Date.now() - 3 * DAY)
    const days: string[] = []
    for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY) days.push(new Date(t).toISOString().slice(0, 10))
    const rows: { day: string; accountId: string; campaignId: string; campaignName: string; spend: number }[] = []
    const accounts: any[] = []
    const failed: string[] = []
    const r2 = (n: number) => Math.round(n * 100) / 100
    for (const acc of conf.accounts as MetaAccount[]) {
      try {
        const ai: any = await (await fetch(`https://graph.facebook.com/v21.0/act_${acc.id}?fields=timezone_name,currency&access_token=${encodeURIComponent(conf.token)}`)).json()
        if (ai.error) throw new Error(ai.error.message)
        const { currency, rate, assumed } = takaRate(acc, ai.currency)
        if (!rate) throw new Error(`spend is in ${currency}; set how many taka 1 ${currency} costs in Settings → Meta Ads`)
        let url: string | null = `https://graph.facebook.com/v21.0/act_${acc.id}/insights?level=campaign&time_increment=1&fields=campaign_id,campaign_name,spend&limit=500&time_range=${encodeURIComponent(JSON.stringify({ since: from, until: to }))}&access_token=${encodeURIComponent(conf.token)}`
        let total = 0
        const mine: typeof rows = []
        while (url) {
          const j: any = await (await fetch(url)).json()
          if (j.error) throw new Error(j.error.message)
          for (const r of j.data ?? []) {
            const spend = Number(r.spend ?? 0)
            if (!spend) continue
            mine.push({ day: r.date_start, accountId: acc.id, campaignId: String(r.campaign_id), campaignName: String(r.campaign_name ?? ""), spend: r2(spend * rate) })
            total += spend
          }
          url = j.paging?.next ?? null
        }
        rows.push(...mine)
        accounts.push({ id: acc.id, name: acc.name, timezone: ai.timezone_name, currency, rate, rateAssumed: assumed, total: r2(total), taka: r2(total * rate) })
      } catch (e: any) {
        failed.push(acc.id)
        accounts.push({ id: acc.id, name: acc.name, error: String(e?.message ?? e).slice(0, 200) })
      }
    }
    if (failed.length === accounts.length) throw new ConvexError(`Meta: ${accounts[0]?.error ?? "can't be reached"}`)
    // saved a month at a time, so a long range stays within what one database write can hold
    for (let i = 0; i < days.length; i += 31) {
      const part = days.slice(i, i + 31), last = i + 31 >= days.length
      const set = new Set(part)
      await ctx.runMutation(internal.profit.saveSpend, {
        days: part, rows: rows.filter((r) => set.has(r.day)), keepAccounts: failed,
        info: last ? { from: days[0], to: days[days.length - 1], rows: rows.length, accounts } : null,
      })
    }
    return { days: days.length, rows: rows.length, accounts }
  },
})

/** Fills the whole of the current and last month (run daily, and once by hand). */
export const syncMonths = internalAction({
  args: { months: v.optional(v.number()) },
  handler: async (ctx, { months = 2 }): Promise<any> => {
    const now = new Date(Date.now() + BD)
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1)).toISOString().slice(0, 10)
    return await ctx.runAction(internal.profit.syncSpend, { from: start, to: bdDay(Date.now()) })
  },
})

// ---------------- data the report reads ----------------
export const ordersPage = internalQuery({
  args: { from: v.number(), to: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { from, to, cursor }) => {
    const page = await ctx.db.query("orders").withIndex("by_created", (q) => q.gte("createdAt", from).lte("createdAt", to)).paginate({ cursor, numItems: 400 })
    // money paid to us before delivery (bKash, card, outlet cash...): Pathao only collects what's left
    const prepaid = new Map<string, number>()
    for (const o of page.page) {
      if (o.deletedAt) continue
      const ps = await ctx.db.query("payments").withIndex("by_order", (q) => q.eq("orderId", o._id)).collect()
      const n = ps.filter((x) => x.method !== "Cash On Delivery").reduce((t, x) => t + x.amount, 0)
      if (n) prepaid.set(o._id as string, n)
    }
    return {
      isDone: page.isDone, cursor: page.continueCursor,
      // the old pair of an exchange coming back is a ৳0 record with no parcel of its own: the exchange order already
      // carries that swap (no product cost, its own Pathao charge), so it adds nothing here
      rows: page.page.filter((o) => !o.deletedAt && !(o.isExchange && o.partReturnOfId)).map((o) => ({
        id: o._id as string, invoice: o.externalName || o.invoiceCode || `BB-${o.invoiceNo}`, createdAt: o.createdAt, status: o.status, source: o.source,
        campaignId: o.campaignId ?? null, customer: o.customerName, total: o.total, isExchange: !!o.isExchange,
        consignmentId: o.consignmentId ?? null, courierCost: o.courierCost ?? null, courierFee: o.courierFee ?? null,
        courierCollected: o.courierCollected ?? null, courierPaid: !!o.courierPaid, preOrder: !!o.preOrder, prepaid: prepaid.get(o._id as string) ?? 0,
        items: o.items.map((i) => ({ variantId: (i.variantId as string | undefined) ?? null, sku: i.sku, name: i.name.trim(), attrs: i.attrs ?? "", qty: i.qty, value: i.price * i.qty - i.discount })),
      })),
    }
  },
})

export const refData = internalQuery({
  args: { fromDay: v.string(), toDay: v.string() },
  handler: async (ctx, { fromDay, toDay }) => {
    const spend: { day: string; campaignId: string; campaignName: string; spend: number }[] = []
    for (let t = Date.parse(`${fromDay}T00:00:00Z`); t <= Date.parse(`${toDay}T00:00:00Z`); t += DAY) {
      const d = new Date(t).toISOString().slice(0, 10)
      for (const r of await ctx.db.query("metaSpend").withIndex("by_day", (q) => q.eq("day", d)).collect()) spend.push({ day: r.day, campaignId: r.campaignId, campaignName: r.campaignName, spend: r.spend })
    }
    // a list, not an object: Convex objects are capped at 1024 fields and there are thousands of sizes
    const variants = await ctx.db.query("variants").collect()
    const costList = variants.map((x) => [x._id as string, x.sku, x.purchasePrice] as [string, string, number])
    // sizes of products still on pre-order (pairs not arrived yet)
    const preProducts = new Set((await ctx.db.query("products").collect()).filter((p) => p.preOrder).map((p) => p._id as string))
    const preList = variants.filter((x) => preProducts.has(x.productId as string) || isPreOrderSku(x.sku)).map((x) => x._id as string)
    const costs = { salary: 0, rent: 0, other: 0, ...DEFAULT_COSTS, ...((await getSetting<MonthlyCosts>(ctx, "monthlyCosts")) ?? {}) }
    const sync = await getSetting<any>(ctx, "metaSpendSync")
    // Fixed costs actually recorded in the Accounts book, by month: every posted expense except cost of sales
    // (product, Pathao, packaging: this page counts those itself) and Meta (read from Meta itself).
    const accs = new Map((await ctx.db.query("glAccounts").collect()).map((a) => [a._id as string, a]))
    const booked: Record<string, number> = {}
    for (let m = fromDay.slice(0, 7); m <= toDay.slice(0, 7); m = nextMonth(m)) {
      const lines = await ctx.db.query("glLines").withIndex("by_date", (q) => q.gte("date", `${m}-01`).lte("date", `${m}-31`)).collect()
      let n = 0
      for (const l of lines) {
        const a = accs.get(l.accountId as string)
        if (!a || a.type !== "expense" || a.group === "Cost of sales" || a.code === "6010") continue
        n += l.debit - l.credit
      }
      if (n > 0) booked[m] = n / 100 // poisha -> taka
    }
    return { spend, costList, preList, costs, sync, booked }
  },
})

/** Money that actually moved in these days: Pathao payouts, outlet sales and what was paid to suppliers. */
export const cashData = internalQuery({
  args: { from: v.number(), to: v.number() },
  handler: async (ctx, { from, to }) => {
    const inv = await ctx.db.query("pathaoInvoices").withIndex("by_created", (q) => q.gte("createdAt", from).lte("createdAt", to)).collect()
    const paid = inv.filter((i) => String(i.status).toLowerCase() === "paid")
    const unpaid = inv.filter((i) => String(i.status).toLowerCase() !== "paid")
    const sales = (await ctx.db.query("outletSales").withIndex("by_sold", (q) => q.gte("soldAt", from).lte("soldAt", to)).collect()).filter((x) => !x.undoneAt)
    const sp = (await ctx.db.query("supplierPayments").collect()).filter((x) => x.at >= from && x.at <= to)
    // what the purchases made in these days cost, to set against what was paid
    const pos = (await ctx.db.query("purchaseOrders").withIndex("by_created", (q) => q.gte("createdAt", from).lte("createdAt", to)).collect()).filter((p) => p.status !== "cancelled" && p.status !== "draft")
    const sum = (xs: any[], f: (x: any) => number) => xs.reduce((t, x) => t + (f(x) || 0), 0)
    return {
      pathao: {
        payouts: paid.length, parcels: sum(paid, (i) => i.parcels), collected: sum(paid, (i) => i.collected), fees: sum(paid, (i) => i.totalFee), received: sum(paid, (i) => i.receivable),
        owed: sum(unpaid, (i) => i.receivable), owedInvoices: unpaid.length,
      },
      outlet: { sales: sales.length, pairs: sum(sales, (x) => x.qty), revenue: sum(sales, (x) => x.qty * x.unitPrice), cost: sum(sales, (x) => x.qty * x.unitCost) },
      suppliers: { payments: sp.length, paid: sum(sp, (x) => x.amount) },
      purchases: { orders: pos.length, total: sum(pos, (p) => p.total), paid: sum(pos, (p) => p.paid), due: sum(pos, (p) => p.due) },
    }
  },
})

const nextMonth = (m: string) => { const [y, mo] = m.split("-").map(Number); return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}` }

export const viewer = internalQuery({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    return { view: hasPerm(s.perms, "reports.view"), manager: hasPerm(s.perms, "team.manage") }
  },
})

// ---------------- the calculation ----------------
type Outcome = "delivered" | "returned" | "cancelled" | "open"
/** Where an order still in progress is. */
const stageOf = (status: string, consignmentId: string | null): "shipped" | "preorder" | "waiting" =>
  consignmentId || status === "in_transit" ? "shipped" : status === "pre_order" || status === "pre_order_bd" ? "preorder" : "waiting"
const outcomeOf = (s: string): Outcome => DELIVERED.includes(s) ? "delivered" : RETURNED.includes(s) ? "returned" : s === "cancelled" ? "cancelled" : "open"

/** Most orders listed row by row (one saved report has to stay under the database's 1 MB per record). */
export const MAX_LISTED = 1500

export async function buildProfit(ctx: any, from: number, to: number, opts: { allRows?: boolean } = {}) {
  const fromDay = bdDay(from), toDay = bdDay(to)
  const orders: any[] = []
  let cursor: string | null = null
  for (let i = 0; i < 250; i++) {
    const r: any = await ctx.runQuery(internal.profit.ordersPage, { from, to, cursor })
    orders.push(...r.rows)
    if (r.isDone) break
    cursor = r.cursor
  }
  const ref: any = await ctx.runQuery(internal.profit.refData, { fromDay, toDay })
  ref.cost = {} as Record<string, number>; ref.costBySku = {} as Record<string, number>
  for (const [id, sku, price] of ref.costList as [string, string, number][]) { ref.cost[id] = price; ref.costBySku[sku] = price }
  const packaging = Number(ref.costs.packaging ?? 0)
  // Pre-orders whose pairs haven't arrived: a product marked pre-order (or a PO- size), or one with orders still
  // waiting in the Pre-Order tab. Such an order that gets cancelled is not a loss yet: its Meta is held with the
  // other pre-orders and counts once the pairs arrive (product no longer on pre-order, no order waiting for it).
  const preVar = new Set<string>(ref.preList ?? [])
  const waitingDrop = new Set<string>()
  for (const o of orders) if (o.status === "pre_order" || o.status === "pre_order_bd") for (const i of o.items) waitingDrop.add(i.name)
  const preFlag = (o: any) => o.items.some((i: any) => (i.variantId && preVar.has(i.variantId)) || isPreOrderSku(i.sku))
  const notArrived = (o: any) => preFlag(o) || o.items.some((i: any) => waitingDrop.has(i.name))

  // 1. Meta spend per campaign-day, and which orders it belongs to
  const spendKey = new Map<string, { spend: number; name: string; campaignId: string; day: string }>()
  const nameToId = new Map<string, string>() // "day|lower name" -> campaign id, for links that carry the campaign name
  let metaTotal = 0
  for (const s of ref.spend) {
    const k = `${s.day}|${s.campaignId}`
    const e = spendKey.get(k) ?? { spend: 0, name: s.campaignName, campaignId: s.campaignId, day: s.day }
    e.spend += s.spend
    spendKey.set(k, e)
    nameToId.set(`${s.day}|${s.campaignName.trim().toLowerCase()}`, s.campaignId)
    metaTotal += s.spend
  }
  const linkOf = (o: any): string | null => {
    if (chatSource(o.source) || !o.campaignId) return null
    const day = bdDay(o.createdAt)
    if (spendKey.has(`${day}|${o.campaignId}`) || /^\d{6,}$/.test(o.campaignId)) return `${day}|${o.campaignId}`
    const id = nameToId.get(`${day}|${String(o.campaignId).trim().toLowerCase()}`)
    return id ? `${day}|${id}` : null
  }
  const ordersPerKey = new Map<string, number>()
  // An exchange parcel replaces a pair already sold: no ad brought it, so it takes no Meta (the first order carries it).
  for (const o of orders) { if (o.isExchange) continue; const k = linkOf(o); if (k && spendKey.has(k)) ordersPerKey.set(k, (ordersPerKey.get(k) ?? 0) + 1) }

  // 1b. The rest of each day's spend (campaigns with no traceable order) is shared by that day's untraced orders;
  //     if every order that day was traced, by all of that day's orders. Only a day with no orders keeps it unshared.
  const dayTotal = new Map<string, number>(), dayLinked = new Map<string, number>()
  for (const [k, e] of spendKey) {
    dayTotal.set(e.day, (dayTotal.get(e.day) ?? 0) + e.spend)
    if (ordersPerKey.get(k)) dayLinked.set(e.day, (dayLinked.get(e.day) ?? 0) + e.spend)
  }
  const traced = (o: any) => { const k = linkOf(o); return !!(k && spendKey.has(k)) }
  const dayOrders = new Map<string, { all: number; untraced: number }>()
  for (const o of orders) {
    if (o.isExchange) continue
    const d = bdDay(o.createdAt)
    const x = dayOrders.get(d) ?? { all: 0, untraced: 0 }
    x.all++; if (!traced(o)) x.untraced++
    dayOrders.set(d, x)
  }
  const shareOf = (o: any) => {
    const d = bdDay(o.createdAt), left = (dayTotal.get(d) ?? 0) - (dayLinked.get(d) ?? 0), n = dayOrders.get(d)
    if (left <= 0.005 || !n) return 0
    if (n.untraced) return traced(o) ? 0 : left / n.untraced
    return left / n.all
  }

  // 2. Each order
  const rows: any[] = []
  let metaOnOrders = 0
  for (const o of orders) {
    const preWaiting = notArrived(o)
    // a pre-order cancelled before its pairs came: held, not a loss yet (see above)
    const heldCancel = o.status === "cancelled" && preWaiting
    const outcome: Outcome = heldCancel ? "open" : outcomeOf(o.status)
    const k = o.isExchange ? null : linkOf(o)
    const camp = k ? spendKey.get(k) : undefined
    const campMeta = camp ? camp.spend / (ordersPerKey.get(k!) ?? 1) : 0
    const shared = o.isExchange ? 0 : shareOf(o)
    const meta = campMeta + shared
    metaOnOrders += meta
    let productCost = 0, costMissing = false
    for (const i of o.items) {
      const c = (i.variantId && ref.cost[i.variantId]) ?? ref.costBySku[i.sku]
      if (!c) costMissing = true
      productCost += (c ?? 0) * i.qty
    }
    const shipped = !!o.consignmentId || outcome === "delivered" || outcome === "returned"
    let courier = 0, courierNote: "invoice" | "booked" | "none" = "none"
    if (o.courierCost != null) { courier = o.courierCost; courierNote = "invoice" }
    else if (o.consignmentId && o.courierFee != null && outcome !== "cancelled") { courier = o.courierFee; courierNote = "booked" }
    const pack = shipped && outcome !== "cancelled" ? packaging : 0
    let revenue = 0, cogs = 0
    // a delivered exchange swaps pairs: the old pair comes back to stock, so no product cost, only Pathao and box
    if (outcome === "delivered") { revenue = o.total; cogs = o.isExchange ? 0 : productCost }
    else if (outcome === "returned") { revenue = o.courierCollected ?? 0; cogs = o.status === "damaged" ? productCost : 0 }
    const profit = outcome === "open" ? null : revenue - cogs - courier - pack - meta
    rows.push({
      id: o.id, invoice: o.invoice, createdAt: o.createdAt, status: o.status, outcome, source: o.source, customer: o.customer,
      stage: outcome !== "open" ? null : !o.consignmentId && o.status !== "in_transit" && (heldCancel || preFlag(o)) ? "preorder" : stageOf(o.status, o.consignmentId),
      heldCancel, isExchange: !!o.isExchange, prepaid: o.prepaid ?? 0,
      campaign: camp ? camp.name : null, campaignTag: o.campaignId, value: o.total,
      metaBasis: camp ? (shared ? "campaign+day" : "campaign") : shared ? "day" : "none",
      items: o.items.map((i: any) => `${i.name}${i.attrs ? ` - ${i.attrs}` : ""}${i.qty > 1 ? ` ×${i.qty}` : ""}`),
      revenue: Math.round(revenue), productCost: Math.round(productCost), cogs: Math.round(cogs), courier: Math.round(courier), courierNote,
      packaging: pack, meta: Math.round(meta * 100) / 100, campaignMeta: Math.round(campMeta * 100) / 100, profit: profit === null ? null : Math.round(profit * 100) / 100, costMissing,
      _items: o.items,
    })
  }

  // 3. Totals by outcome
  const outcomes: Record<Outcome, any> = {} as any
  for (const oc of ["delivered", "returned", "cancelled", "open"] as Outcome[]) {
    const rs = rows.filter((r) => r.outcome === oc)
    outcomes[oc] = {
      orders: rs.length, value: rs.reduce((t, r) => t + r.value, 0), revenue: rs.reduce((t, r) => t + r.revenue, 0),
      productCost: rs.reduce((t, r) => t + r.cogs, 0), courier: rs.reduce((t, r) => t + r.courier, 0), packaging: rs.reduce((t, r) => t + r.packaging, 0),
      meta: rs.reduce((t, r) => t + r.meta, 0), profit: oc === "open" ? null : rs.reduce((t, r) => t + (r.profit ?? 0), 0),
      metaOrders: rs.filter((r) => r.meta > 0).length,
    }
  }

  // 4. Spend no order could be linked to, by campaign
  const unlinked = new Map<string, { name: string; spend: number }>()
  for (const [k, e] of spendKey) {
    if (ordersPerKey.get(k) || dayOrders.get(e.day)?.all) continue
    const u = unlinked.get(e.campaignId) ?? { name: e.name, spend: 0 }
    u.spend += e.spend
    unlinked.set(e.campaignId, u)
  }
  const metaUnlinked = metaTotal - metaOnOrders

  // 5. By product (an order's costs shared between its items by value)
  const prod = new Map<string, any>()
  const emptyProd = (name: string) => ({ name, delivered: 0, returned: 0, cancelled: 0, open: 0, revenue: 0, productCost: 0, courier: 0, packaging: 0, meta: 0, profit: 0, deliveredProfit: 0, deliveredMeta: 0, deliveredRevenue: 0, returnLoss: 0, cancelLoss: 0 })
  for (const r of rows) {
    if (r.outcome === "open") { // pairs still in progress: counted, but no money until they finish
      for (const i of r._items) { const p = prod.get(i.name) ?? emptyProd(i.name); if (!r.heldCancel) p.open += i.qty; prod.set(i.name, p) }
      continue
    }
    const totalVal = r._items.reduce((t: number, i: any) => t + i.value, 0) || 1
    for (const i of r._items) {
      const share = i.value / totalVal
      const c = (i.variantId && ref.cost[i.variantId]) ?? ref.costBySku[i.sku] ?? 0
      const p = prod.get(i.name) ?? emptyProd(i.name)
      p[r.outcome] += i.qty
      const rev = r.outcome === "delivered" ? i.value + (r.revenue - r._items.reduce((t: number, x: any) => t + x.value, 0)) * share : r.revenue * share
      const cogs = (r.outcome === "delivered" && !r.isExchange) || r.status === "damaged" ? c * i.qty : 0
      p.revenue += rev; p.productCost += cogs; p.courier += r.courier * share; p.packaging += r.packaging * share; p.meta += r.meta * share
      const lp = rev - cogs - r.courier * share - r.packaging * share - r.meta * share
      p.profit += lp
      // where the money went for this product, so the page can say why it loses money
      if (r.outcome === "delivered") { p.deliveredProfit += lp; p.deliveredMeta += r.meta * share; p.deliveredRevenue += rev }
      else if (r.outcome === "returned") p.returnLoss += lp
      else p.cancelLoss += lp
      prod.set(i.name, p)
    }
  }

  // 6. Fixed costs for the days chosen (each month's fixed cost spread over its days)
  const fixedMonth = fixedTotal(ref.costs)
  let fixed = 0
  for (let t = Date.parse(`${fromDay}T00:00:00Z`); t <= Date.parse(`${toDay}T00:00:00Z`); t += DAY) {
    const d = new Date(t)
    // a month whose costs are recorded in the Accounts book uses what was recorded; others the Settings estimate
    const m = d.toISOString().slice(0, 7)
    fixed += (ref.booked?.[m] ?? fixedMonth) / new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
  }
  const finishedProfit = outcomes.delivered.profit + outcomes.returned.profit + outcomes.cancelled.profit
  const r2 = (n: number) => Math.round(n * 100) / 100

  // 7. Orders still in progress. Nothing here is profit yet. Shown: what is tied up in them (pairs at cost, Meta
  //    already spent) and what they would leave if they finish the way this period's finished orders did.
  const fin = { d: outcomes.delivered.orders, r: outcomes.returned.orders, c: outcomes.cancelled.orders }
  const avg = (rs: any[], f: (r: any) => number) => rs.length ? rs.reduce((t, r) => t + f(r), 0) / rs.length : 0
  const delRows = rows.filter((r) => r.outcome === "delivered"), retRows = rows.filter((r) => r.outcome === "returned")
  const courierDel = avg(delRows.filter((r) => r.courier > 0), (r) => r.courier)
  const courierRet = avg(retRows.filter((r) => r.courier > 0), (r) => r.courier)
  const collectedRet = avg(retRows, (r) => r.revenue)
  const pShipDel = fin.d + fin.r ? fin.d / (fin.d + fin.r) : null // of parcels that finished: share delivered
  const pCancel = fin.d + fin.r + fin.c ? fin.c / (fin.d + fin.r + fin.c) : null // of orders that finished: share cancelled
  const enough = fin.d + fin.r >= 10
  const open = rows.filter((r) => r.outcome === "open")
  const stages: Record<string, any> = {}
  let expected = 0
  const held = { orders: 0, meta: 0 }
  for (const r of open) {
    const st = (stages[r.stage] ??= { orders: 0, pairs: 0, value: 0, productCost: 0, meta: 0 })
    st.orders++; st.meta += r.meta
    if (r.heldCancel) { // cancelled: no pairs, no sale; its Meta is a cost once the pairs arrive
      held.orders++; held.meta += r.meta
      expected -= r.meta
      continue
    }
    const pairs = r._items.reduce((t: number, i: any) => t + i.qty, 0)
    st.pairs += pairs; st.value += r.value; st.productCost += r.productCost
    if (enough && pShipDel != null) {
      const go = r.stage === "shipped" ? 1 : 1 - (pCancel ?? 0)
      const cD = r.courier > 0 ? r.courier : courierDel
      const ifDelivered = r.value - (r.isExchange ? 0 : r.productCost) - cD - packaging
      const ifReturned = collectedRet - courierRet - packaging
      expected += go * (pShipDel * ifDelivered + (1 - pShipDel) * ifReturned) - r.meta
    }
  }
  for (const k of Object.keys(stages)) for (const f of ["value", "productCost", "meta"]) stages[k][f] = r2(stages[k][f])
  const pending = {
    orders: open.length,
    pairs: open.filter((r) => !r.heldCancel).reduce((t, r) => t + r._items.reduce((x: number, i: any) => x + i.qty, 0), 0),
    value: open.filter((r) => !r.heldCancel).reduce((t, r) => t + r.value, 0),
    productCost: open.filter((r) => !r.heldCancel).reduce((t, r) => t + r.productCost, 0),
    /** pre-orders cancelled before their pairs arrived (inside the counts above, with no pairs or value) */
    preorderCancelled: { orders: held.orders, meta: r2(held.meta) },
    metaHeld: r2(outcomes.open.meta),
    stages,
    expectedProfit: enough && pShipDel != null ? Math.round(expected) : null,
    basis: { deliveredShare: pShipDel == null ? null : r2(pShipDel), cancelledShare: pCancel == null ? null : r2(pCancel), finished: fin.d + fin.r + fin.c },
  }
  // 8. Cash: money that actually came in and went out in these days, and why it differs from profit
  const cd: any = await ctx.runQuery(internal.profit.cashData, { from, to })
  const prepaid = rows.filter((r) => r.outcome !== "cancelled").reduce((t, r) => t + (r.prepaid ?? 0), 0)
  const packCash = rows.reduce((t, r) => t + r.packaging, 0) // every parcel sent, finished or still on the way
  const packProfit = outcomes.delivered.packaging + outcomes.returned.packaging + outcomes.cancelled.packaging
  const cogsOnline = outcomes.delivered.productCost + outcomes.returned.productCost
  const revProfit = outcomes.delivered.revenue + outcomes.returned.revenue
  const courierProfit = outcomes.delivered.courier + outcomes.returned.courier + outcomes.cancelled.courier
  const cashIn = cd.pathao.received + prepaid + cd.outlet.revenue
  const cashOutBeforeFixed = cd.suppliers.paid + metaTotal + packCash
  const cash = {
    pathao: cd.pathao, outlet: cd.outlet, suppliers: cd.suppliers, purchases: cd.purchases,
    prepaid: r2(prepaid), meta: r2(metaTotal), packaging: r2(packCash),
    moneyIn: r2(cashIn), netBeforeFixed: r2(cashIn - cashOutBeforeFixed), net: r2(cashIn - cashOutBeforeFixed - fixed),
    // profit -> cash, line by line (fixed costs are the same on both sides)
    bridge: {} as Record<string, number>,
  }
  {
    const b = {
      stockNotSold: -(cd.suppliers.paid - cogsOnline - cd.outlet.cost),
      outletProfit: cd.outlet.revenue - cd.outlet.cost,
      metaHeld: -outcomes.open.meta,
      packOnTheWay: -(packCash - packProfit),
    }
    // sales money paid to us in these days (Pathao payouts incl. earlier orders, prepayments) against what these
    // days' finished orders earned after Pathao's fee; = cd.pathao.received + prepaid − (revProfit − courierProfit)
    // up to paisa rounding, and taken as the remainder so the lines add up exactly
    const profitBeforeFixed = finishedProfit - metaUnlinked
    const salesTiming = (cashIn - cashOutBeforeFixed) - profitBeforeFixed - b.stockNotSold - b.outletProfit - b.metaHeld - b.packOnTheWay
    cash.bridge = Object.fromEntries(Object.entries({ ...b, salesTiming }).map(([k, x]) => [k, r2(x)]))
    void revProfit; void courierProfit
  }
  const costMissing = rows.filter((r) => r.costMissing && ((r.outcome === "delivered" && !r.isExchange) || r.status === "damaged")).length
  return {
    from, to, fromDay, toDay, builtAt: Date.now(), sync: ref.sync,
    meta: {
      total: r2(metaTotal), onOrders: r2(metaOnOrders), unlinked: r2(metaUnlinked),
      linkedOrders: rows.filter((r) => r.meta > 0).length,
      campaignOrders: rows.filter((r) => r.campaign).length,
      sharedOrders: rows.filter((r) => !r.campaign && r.meta > 0).length,
      onCampaign: r2(rows.reduce((t, r) => t + (r.campaign ? r.campaignMeta : 0), 0)),
      websiteOrders: rows.filter((r) => !chatSource(r.source)).length,
      websiteNoCampaign: rows.filter((r) => !chatSource(r.source) && !r.campaign).length,
      chatOrders: rows.filter((r) => chatSource(r.source)).length,
      unlinkedCampaigns: [...unlinked.entries()].map(([id, u]) => ({ id, name: u.name, spend: r2(u.spend) })).sort((a, b) => b.spend - a.spend).slice(0, 15),
    },
    outcomes, packaging, pending, cash,
    fixed: { month: fixedMonth, period: Math.round(fixed), booked: ref.booked ?? {} },
    totals: {
      orders: rows.length, finishedProfit: r2(finishedProfit),
      netProfit: r2(finishedProfit - metaUnlinked - fixed),
      deliveredRevenue: outcomes.delivered.revenue,
      /** delivered orders whose product cost isn't in Ops (counted as ৳0 cost, so profit there is too high) */
      costMissing,
    },
    products: [...prod.values()].map((p) => ({ ...p, revenue: Math.round(p.revenue), productCost: Math.round(p.productCost), courier: Math.round(p.courier), packaging: Math.round(p.packaging), meta: Math.round(p.meta), profit: Math.round(p.profit), deliveredProfit: Math.round(p.deliveredProfit), deliveredMeta: Math.round(p.deliveredMeta), deliveredRevenue: Math.round(p.deliveredRevenue), returnLoss: Math.round(p.returnLoss), cancelLoss: Math.round(p.cancelLoss) })).sort((a, b) => b.delivered + b.returned - (a.delivered + a.returned)),
    // a long range (e.g. "Till now") lists only the newest orders, so the page stays fast; every total above uses all of them
    ordersTotal: rows.length,
    orders: rows.sort((a, b) => b.createdAt - a.createdAt).slice(0, opts.allRows ? rows.length : MAX_LISTED).map(({ _items, ...r }) => r),
  }
}

export const report = action({
  args: { from: v.number(), to: v.number() },
  handler: async (ctx, { from, to }): Promise<any> => {
    const who: any = await ctx.runQuery(internal.profit.viewer, {})
    if (!who?.view) throw new ConvexError("You don't have permission to see profit.")
    // dates earlier than anything read from Meta so far: read them from Meta now (once), so the Meta total is right
    const have: string | null = await ctx.runQuery(internal.profit.spendFrom, {})
    const fromDay = bdDay(from)
    if (!have || fromDay < have) {
      const until = have ? bdDay(Date.parse(`${have}T00:00:00+06:00`) - DAY) : bdDay(Math.min(to, Date.now()))
      try { await ctx.runAction(internal.profit.syncSpend, { from: fromDay, to: until }) } catch { /* Meta not reachable: show what we have */ }
      await ctx.runMutation(internal.dashboard.writeCache, { key: `profit:${from}:${to}`, value: null })
    }
    const key = `profit:${from}:${to}`
    const save = async (value: any) => { try { await ctx.runMutation(internal.dashboard.writeCache, { key, value }) } catch { /* too big to keep: worked out fresh next time */ } }
    let data: any
    let built: any = null
    try {
      data = await cached(ctx, key, 3 * 60000, async () => (built = await buildProfit(ctx, from, to)))
    } catch (e) {
      if (!built) throw e
      data = built // worked out, but too big to keep a saved copy of (very long range): still answer
    }
    if (!data) { // cleared by "Refresh from Meta"
      data = await buildProfit(ctx, from, to)
      await save(data)
    }
    if (who.manager) return { ...data, manager: true }
    // Team members see every order's profit; salary, rent and other fixed costs stay with managers.
    return { ...data, manager: false, fixed: null, totals: { ...data.totals, netProfit: null } }
  },
})

/** "Refresh from Meta" button: re-reads the chosen days' spend now (at most once a minute). */
export const refreshSpend = action({
  args: { from: v.number(), to: v.number() },
  handler: async (ctx, { from, to }): Promise<any> => {
    const who: any = await ctx.runQuery(internal.profit.viewer, {})
    if (!who?.view) throw new ConvexError("You don't have permission.")
    const last: any = await ctx.runQuery(internal.profit.lastSync, {})
    if (last && Date.now() - last.at < 60000) return last
    const r = await ctx.runAction(internal.profit.syncSpend, { from: bdDay(from), to: bdDay(Math.min(to, Date.now())) })
    await ctx.runMutation(internal.dashboard.writeCache, { key: `profit:${from}:${to}`, value: null })
    return r
  },
})
/** The day of the first order in Ops, where "Till now" starts. */
export const firstDay = query({
  args: {},
  handler: async (ctx) => {
    if (!(await currentStaff(ctx))) return null
    const o = await ctx.db.query("orders").withIndex("by_created").order("asc").first()
    return o ? bdDay(o.createdAt) : null
  },
})
export const spendFrom = internalQuery({ args: {}, handler: async (ctx) => (await getSetting<string>(ctx, "metaSpendFrom")) ?? null })
export const lastSync = internalQuery({ args: {}, handler: async (ctx) => (await getSetting<any>(ctx, "metaSpendSync")) ?? null })

export const syncStatus = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    return (await getSetting<any>(ctx, "metaSpendSync")) ?? null
  },
})
