import { convexTest } from "convex-test"
import { afterEach, describe, expect, it, vi } from "vitest"
import schema from "../../convex/schema"
import { api, internal } from "../../convex/_generated/api"
import { takaRate } from "../../convex/metaMoney"

async function setup() {
  const t = convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
  const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
  const as = t.withIdentity({ subject: `${userId}|s1` })
  await as.mutation(api.team.claim, { name: "Emon" })
  const locationId = (await as.query(api.team.listLocations, {})).find((l) => l.isDefault)!._id
  await as.mutation(api.catalog.saveProduct, { name: "Veyron Loafer", active: true, variants: [{ sku: "VL-42", title: "42", weightKg: 0.5, price: 1900, purchasePrice: 700, active: true }] })
  const v42 = (await t.run((ctx) => ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", "VL-42")).unique()))!
  await t.run((ctx) => ctx.db.insert("settings", { key: "monthlyCosts", value: { salary: 300000, rent: 0, other: 0, delivery: 120, packaging: 50, payFeePct: 0, returnPct: 30 } }))
  const at = Date.parse("2026-11-10T12:00:00+06:00")
  const order = async (source: string, campaignId: string | undefined, status: string, extra: any = {}) => {
    const r = await as.mutation(api.orders.create, { source, customerName: "Karim", phone: "01711000099", address: "House 1, Road 2, Dhanmondi, Dhaka", locationId, deliveryType: "regular", items: [{ variantId: v42._id, qty: 1, price: 1900, discount: 0 }], discount: 0, deliveryFee: 90, advanceAmount: 0, advanceMethod: "bKash", approve: false })
    await t.run((ctx) => ctx.db.patch(r.orderId, { createdAt: at, status: status as any, campaignId, ...extra }))
    return r.orderId
  }
  return { t, as, order }
}

describe("profit page", () => {
  it("gives each website order its campaign's spend, chat orders nothing, and the Meta total always adds up", async () => {
    const { t, as, order } = await setup()
    await t.mutation(internal.profit.saveSpend, {
      days: ["2026-11-10"], info: {},
      rows: [
        { day: "2026-11-10", accountId: "1", campaignId: "111", campaignName: "Veyron sale", spend: 1000 },
        { day: "2026-11-10", accountId: "1", campaignId: "222", campaignName: "Boots test", spend: 300 },
      ],
    })
    const delivered = await order("Website", "111", "delivered_paid", { consignmentId: "C1", courierCost: 105, courierCollected: 1990 })
    await order("Website", "111", "cancelled")
    const returned = await order("Website", "111", "returned", { consignmentId: "C2", courierCost: 130, courierCollected: 0 })
    await order("WhatsApp", "111", "delivered_paid", { consignmentId: "C3", courierCost: 105 })

    const from = Date.parse("2026-11-01T00:00:00+06:00"), to = Date.parse("2026-11-30T23:59:59+06:00")
    const r = await as.action(api.profit.report, { from, to })
    // Meta: 1000 split over the 3 website orders of campaign 111; campaign 222 (300) traced to no order,
    // so it is shared by the day's untraced order (the WhatsApp one). Nothing is left over.
    expect(r.meta.total).toBe(1300)
    expect(r.meta.onOrders).toBeCloseTo(1300, 5)
    expect(r.meta.unlinked).toBeCloseTo(0, 5)
    const d = r.orders.find((o: any) => o.id === delivered)
    expect(d.meta).toBeCloseTo(333.33, 1)
    // delivered: 1990 paid − 700 product − 105 Pathao − 50 packaging − 333.33 Meta
    expect(d.profit).toBeCloseTo(1990 - 700 - 105 - 50 - 333.33, 1)
    const ret = r.orders.find((o: any) => o.id === returned)
    expect(ret.profit).toBeCloseTo(-130 - 50 - 333.33, 1) // pair comes back to stock; courier, box and ads are lost
    expect(r.orders.find((o: any) => o.source === "WhatsApp").meta).toBeCloseTo(300, 5)
    expect(r.outcomes.cancelled.meta).toBeCloseTo(333.33, 1)
    expect(r.outcomes.cancelled.profit).toBeCloseTo(-333.33, 1)
    // net = finished orders − spend with no order − fixed costs (300,000 for 30 days of November)
    expect(r.fixed.period).toBe(300000)
    expect(r.totals.netProfit).toBeCloseTo(r.totals.finishedProfit - 300000, 1)
    expect(r.products[0].name).toBe("Veyron Loafer")
    // the product's profit splits into delivered, returns and cancels, so the page can say why it loses money
    const vp = r.products[0]
    expect(vp.returnLoss).toBe(Math.round(ret.profit))
    expect(vp.cancelLoss).toBe(Math.round(-r.outcomes.cancelled.meta))
    expect(Math.abs(vp.deliveredProfit + vp.returnLoss + vp.cancelLoss - vp.profit)).toBeLessThanOrEqual(2)

    // a day with ads but no orders keeps its spend as "no order"
    await t.mutation(internal.profit.saveSpend, { days: ["2026-11-11"], info: {}, rows: [{ day: "2026-11-11", accountId: "1", campaignId: "111", campaignName: "Veyron sale", spend: 200 }] })
    await t.mutation(internal.dashboard.writeCache, { key: `profit:${from}:${to}`, value: null })
    const r2 = await as.action(api.profit.report, { from, to })
    expect(r2.meta.total).toBe(1500)
    expect(r2.meta.unlinked).toBeCloseTo(200, 5)
    expect(r2.meta.onOrders + r2.meta.unlinked).toBeCloseTo(1500, 5)
  })

  it("keeps orders still in progress out of profit: their pairs stay stock and their Meta is held, and every taka of Meta adds up", async () => {
    const { t, as, order } = await setup()
    await t.mutation(internal.profit.saveSpend, {
      days: ["2026-11-10"], info: {},
      rows: [{ day: "2026-11-10", accountId: "1", campaignId: "111", campaignName: "Veyron sale", spend: 1200 }],
    })
    await order("Website", "111", "delivered_paid", { consignmentId: "C1", courierCost: 105 })
    await order("Website", "111", "approved")
    await order("Website", "111", "in_transit", { consignmentId: "C9", courierFee: 110 })
    await order("Website", "111", "pre_order")
    const from = Date.parse("2026-11-01T00:00:00+06:00"), to = Date.parse("2026-11-30T23:59:59+06:00")
    const r = await as.action(api.profit.report, { from, to })
    // 1200 over 4 orders = 300 each; 3 orders still in progress hold 900
    expect(r.pending.orders).toBe(3)
    expect(r.pending.pairs).toBe(3)
    expect(r.pending.productCost).toBe(2100) // 3 pairs × 700, still stock
    expect(r.pending.metaHeld).toBeCloseTo(900, 5)
    expect(r.pending.stages.waiting.orders).toBe(1)
    expect(r.pending.stages.preorder.orders).toBe(1)
    expect(r.pending.stages.shipped.orders).toBe(1)
    // only the delivered order is in profit
    expect(r.totals.finishedProfit).toBeCloseTo(r.outcomes.delivered.profit, 5)
    expect(r.outcomes.delivered.meta).toBeCloseTo(300, 5)
    expect(r.totals.netProfit).toBeCloseTo(r.totals.finishedProfit - r.fixed.period, 1)
    // reconciles with Meta: delivered + returned + cancelled + held + no-order days = total
    const o = r.outcomes
    expect(o.delivered.meta + o.returned.meta + o.cancelled.meta + r.pending.metaHeld + r.meta.unlinked).toBeCloseTo(r.meta.total, 5)
    // product table counts the pairs in progress separately
    expect(r.products[0].open).toBe(3)
    expect(r.products[0].delivered).toBe(1)
    expect(r.totals.costMissing).toBe(0)
  })

  it("holds a pre-order cancelled before its pairs arrive: not a loss yet, its Meta waits with the pre-orders", async () => {
    const { t, as, order } = await setup()
    await t.mutation(internal.profit.saveSpend, {
      days: ["2026-11-10"], info: {},
      rows: [{ day: "2026-11-10", accountId: "1", campaignId: "111", campaignName: "Veyron sale", spend: 900 }],
    })
    await order("Website", "111", "pre_order")
    await order("Website", "111", "cancelled")
    await order("Website", "111", "pending")
    const from = Date.parse("2026-11-01T00:00:00+06:00"), to = Date.parse("2026-11-30T23:59:59+06:00")
    const r = await as.action(api.profit.report, { from, to })
    // the cancel is held, not counted as a loss
    expect(r.outcomes.cancelled.orders).toBe(0)
    expect(r.totals.finishedProfit).toBe(0)
    expect(r.pending.orders).toBe(3)
    expect(r.pending.pairs).toBe(2) // the cancelled order has no pairs
    expect(r.pending.preorderCancelled.orders).toBe(1)
    expect(r.pending.preorderCancelled.meta).toBeCloseTo(300, 5)
    expect(r.pending.stages.preorder.orders).toBe(2)
    expect(r.pending.metaHeld).toBeCloseTo(900, 5)
    expect(r.products[0].cancelled).toBe(0)
    expect(r.products[0].open).toBe(2)

    // once the pairs have arrived (no order waiting in Pre-Order any more), the same cancel is a loss
    const t2 = await t.run((ctx) => ctx.db.query("orders").collect())
    for (const o of t2) if (o.status === "pre_order") await t.run((ctx) => ctx.db.patch(o._id, { status: "approved" }))
    await t.mutation(internal.dashboard.writeCache, { key: `profit:${from}:${to}`, value: null })
    const r2 = await as.action(api.profit.report, { from, to })
    expect(r2.outcomes.cancelled.orders).toBe(1)
    expect(r2.outcomes.cancelled.profit).toBeCloseTo(-300, 5)
    expect(r2.pending.preorderCancelled.orders).toBe(0)
  })

  it("gives an exchange parcel no Meta and no product cost: the old pair comes back to stock", async () => {
    const { t, as, order } = await setup()
    await t.mutation(internal.profit.saveSpend, { days: ["2026-11-10"], info: {}, rows: [{ day: "2026-11-10", accountId: "1", campaignId: "111", campaignName: "Veyron sale", spend: 600 }] })
    await order("Website", "111", "delivered_paid", { consignmentId: "C1", courierCost: 105 })
    const ex = await order("Website", "111", "delivered_paid", { isExchange: true, total: 0, courierCost: 60 })
    const from = Date.parse("2026-11-01T00:00:00+06:00"), to = Date.parse("2026-11-30T23:59:59+06:00")
    const r = await as.action(api.profit.report, { from, to })
    const e = r.orders.find((o: any) => o.id === ex)
    expect(e.meta).toBe(0)
    expect(e.cogs).toBe(0)
    expect(e.profit).toBeCloseTo(-60 - 50, 5) // Pathao and box only
    expect(r.outcomes.delivered.meta).toBeCloseTo(600, 5) // all of the day's Meta on the real order
    expect(r.outcomes.delivered.productCost).toBe(700)
  })

  it("shows the cash that came in and went out, and every taka between profit and cash adds up", async () => {
    const { t, as, order } = await setup()
    await t.mutation(internal.profit.saveSpend, { days: ["2026-11-10"], info: {}, rows: [{ day: "2026-11-10", accountId: "1", campaignId: "111", campaignName: "Veyron sale", spend: 900 }] })
    const d = await order("Website", "111", "delivered_paid", { consignmentId: "C1", courierCost: 105 })
    await order("Website", "111", "in_transit", { consignmentId: "C2", courierFee: 110 })
    await order("Website", "111", "cancelled")
    const at = Date.parse("2026-11-12T12:00:00+06:00")
    await t.run(async (ctx) => {
      await ctx.db.insert("payments", { orderId: d as any, method: "bKash", amount: 200, byName: "x", at })
      await ctx.db.insert("pathaoInvoices", { invoiceId: "I1", createdAt: at, collected: 1790, deliveryFee: 90, codFee: 15, discount: 0, totalFee: 105, receivable: 1685, status: "paid", parcels: 1, matched: 1, syncedAt: at })
      await ctx.db.insert("pathaoInvoices", { invoiceId: "I2", createdAt: at, collected: 500, deliveryFee: 90, codFee: 5, discount: 0, totalFee: 95, receivable: 405, status: "unpaid", parcels: 1, matched: 0, syncedAt: at })
      await ctx.db.insert("supplierPayments", { amount: 7000, method: "Cash", byName: "x", at })
      const vr = (await ctx.db.query("variants").collect())[0]
      const loc = (await ctx.db.query("locations").collect())[0]
      await ctx.db.insert("outletSales", { locationId: loc._id, variantId: vr._id, sku: vr.sku, productName: "Veyron Loafer", title: "42", qty: 1, unitPrice: 2000, unitCost: 700, soldAt: at, byName: "x", at })
    })
    const from = Date.parse("2026-11-01T00:00:00+06:00"), to = Date.parse("2026-11-30T23:59:59+06:00")
    const r = await as.action(api.profit.report, { from, to })
    const c = r.cash
    expect(c.pathao.received).toBe(1685)
    expect(c.pathao.owed).toBe(405)
    expect(c.prepaid).toBe(200)
    expect(c.outlet.revenue).toBe(2000)
    expect(c.suppliers.paid).toBe(7000)
    expect(c.meta).toBe(900) // every taka of Meta, including the order still on the way
    expect(c.packaging).toBe(100) // two parcels sent
    expect(c.netBeforeFixed).toBeCloseTo(1685 + 200 + 2000 - 7000 - 900 - 100, 5)
    expect(c.net).toBeCloseTo(c.netBeforeFixed - r.fixed.period, 5)
    const b = c.bridge
    expect(b.metaHeld).toBeCloseTo(-300, 5)
    expect(b.stockNotSold).toBeCloseTo(-(7000 - 700 - 700), 5)
    expect(b.outletProfit).toBe(1300)
    expect(b.packOnTheWay).toBe(-50)
    // sales timing: paid to us 1685 + 200, earned on these orders 1990 − 105
    expect(b.salesTiming).toBeCloseTo(1685 + 200 - (1990 - 105), 1)
    expect(r.totals.netProfit + b.stockNotSold + b.outletProfit + b.metaHeld + b.packOnTheWay + b.salesTiming).toBeCloseTo(c.net, 1)
  })

  it("uses the fixed costs recorded in the Accounts book for a month that has them, not the Settings estimate", async () => {
    const { t, as } = await setup()
    await t.run(async (ctx) => {
      const mk = (code: string, group: string) => ctx.db.insert("glAccounts", { code, name: code, type: "expense", group, active: true, createdAt: 0 })
      const sal = await mk("6110", "People"), meta = await mk("6010", "Marketing"), cour = await mk("5020", "Cost of sales")
      const j = await ctx.db.insert("journals", { no: 1, date: "2026-11-05", type: "payment", status: "posted", memo: "x", lines: [], total: 0, createdBy: "x", createdAt: 0 })
      for (const [a, n] of [[sal, 25000000], [meta, 9900000], [cour, 500000]] as const) await ctx.db.insert("glLines", { journalId: j, accountId: a, date: "2026-11-05", debit: n, credit: 0 })
    })
    const from = Date.parse("2026-11-01T00:00:00+06:00"), to = Date.parse("2026-11-30T23:59:59+06:00")
    const r = await as.action(api.profit.report, { from, to })
    expect(r.fixed.booked["2026-11"]).toBe(250000) // salary only: Meta and cost of sales are counted elsewhere
    expect(r.fixed.period).toBe(250000)
  })

  it("treats a product marked pre-order as not arrived, even with no order in the Pre-Order tab", async () => {
    const { t, as, order } = await setup()
    const p = (await t.run((ctx) => ctx.db.query("products").collect()))[0]
    await t.run((ctx) => ctx.db.patch(p._id, { preOrder: true }))
    await order("Website", undefined, "cancelled")
    const from = Date.parse("2026-11-01T00:00:00+06:00"), to = Date.parse("2026-11-30T23:59:59+06:00")
    const r = await as.action(api.profit.report, { from, to })
    expect(r.outcomes.cancelled.orders).toBe(0)
    expect(r.pending.preorderCancelled.orders).toBe(1)
    expect(r.pending.stages.preorder.orders).toBe(1)
  })
})

describe("Meta spend in taka", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("turns a dollar account's spend into taka", () => {
    expect(takaRate({}, "BDT")).toEqual({ currency: "BDT", rate: 1, assumed: false })
    expect(takaRate({ bdtRate: 122 }, "USD")).toEqual({ currency: "USD", rate: 122, assumed: false })
    expect(takaRate({}, "USD")).toEqual({ currency: "USD", rate: 127, assumed: true })
    expect(takaRate({ currency: "USD" }, null).rate).toBe(127)
    expect(takaRate({}, "EUR").rate).toBeNull()
  })

  it("reads every ad account, converts dollars to taka, and keeps an unreadable account's earlier spend", async () => {
    const { t } = await setup()
    await t.run((ctx) => ctx.db.insert("settings", { key: "metaAds", value: { token: "tok", accounts: [{ id: "111", name: "BlackBole BDT" }, { id: "222", name: "Shopify Ads", currency: "USD", bdtRate: 120 }] } }))
    const reply = (j: any) => Promise.resolve({ json: () => Promise.resolve(j) })
    let failUsd = false
    vi.stubGlobal("fetch", (url: string) => {
      const acc = url.includes("act_222") ? "222" : "111"
      if (acc === "222" && failUsd) return reply({ error: { message: "no access" } })
      if (!url.includes("/insights")) return reply({ currency: acc === "222" ? "USD" : "BDT", timezone_name: "Asia/Dhaka" })
      return reply({ data: acc === "222" ? [{ date_start: "2026-12-01", campaign_id: "9", campaign_name: "Vagabond", spend: "10.50" }] : [{ date_start: "2026-12-01", campaign_id: "8", campaign_name: "Old", spend: "500" }] })
    })
    const r: any = await t.action(internal.profit.syncSpend, { from: "2026-12-01", to: "2026-12-01" })
    expect(r.accounts.find((a: any) => a.id === "222")).toMatchObject({ currency: "USD", rate: 120, total: 10.5, taka: 1260 })
    let rows = await t.run((ctx) => ctx.db.query("metaSpend").collect())
    expect(rows.map((x) => x.spend).sort((a, b) => a - b)).toEqual([500, 1260])

    failUsd = true // the dollar account can't be read now: the BDT one still updates, the dollar spend already in Ops stays
    const r2: any = await t.action(internal.profit.syncSpend, { from: "2026-12-01", to: "2026-12-01" })
    expect(r2.accounts.find((a: any) => a.id === "222").error).toContain("no access")
    rows = await t.run((ctx) => ctx.db.query("metaSpend").collect())
    expect(rows.map((x) => x.spend).sort((a, b) => a - b)).toEqual([500, 1260])
  })
})
