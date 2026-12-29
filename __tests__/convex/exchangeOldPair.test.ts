import { convexTest } from "convex-test"
import { describe, expect, it, vi } from "vitest"
import schema from "../../convex/schema"
import { api, internal } from "../../convex/_generated/api"
import type { Id } from "../../convex/_generated/dataModel"

/** 29 Dec 2026 (BB-12883): the old pair of an exchange comes back. The original order keeps its money and items; the
 *  pair becomes a ৳0 return order linked to it, scanned in like any return. Stock Summary can leave fake pairs out. */
const makeT = () => convexTest(schema, import.meta.glob("../../convex/**/*.*s"))

async function setup() {
  const t = makeT()
  const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
  const as = t.withIdentity({ subject: `${userId}|s1` })
  await as.mutation(api.team.claim, { name: "Emon" })
  const ctg = await as.mutation(api.team.saveLocation, { name: "BlackBole CTG Warehouse", isDefault: true, active: true }) as Id<"locations">
  await as.mutation(api.team.saveLocation, { name: "Blackbole CTG Exchange", isDefault: false, active: true, noCourier: true })
  await as.mutation(api.catalog.saveProduct, { name: "Punjabi Shoe", active: true, variants: [
    { sku: "NPP-43", title: "43", weightKg: 0.4, price: 1780, purchasePrice: 700, active: true },
    { sku: "NPP-44", title: "44", weightKg: 0.4, price: 1780, purchasePrice: 700, active: true },
    { sku: "GYM-43", title: "Black / 43", weightKg: 0.4, price: 1980, purchasePrice: 800, active: true },
  ] })
  const vid = async (sku: string) => (await t.run((ctx) => ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", sku)).unique()))!._id
  const p43 = await vid("NPP-43"), p44 = await vid("NPP-44"), gym = await vid("GYM-43")
  await as.mutation(api.catalog.receiveStock, { locationId: ctg, updateCost: false, items: [{ variantId: p43, qty: 5, unitCost: 700 }, { variantId: p44, qty: 5, unitCost: 700 }, { variantId: gym, qty: 5, unitCost: 800 }] })
  return { t, as, ctg, p43, p44, gym }
}

const mkOrder = (as: any, locationId: Id<"locations">, items: { variantId: Id<"variants">; qty: number; price: number }[]) =>
  as.mutation(api.orders.create, {
    source: "Messenger", customerName: "Ahmed", phone: "01813000000", address: "College Road, Chowmuhani", locationId, deliveryType: "pickup",
    items: items.map((i) => ({ ...i, discount: 0 })), discount: 0, deliveryFee: 90, advanceAmount: 0, advanceMethod: "bKash", approve: false,
  })

const stock = (t: any, variantId: Id<"variants">, locationId: Id<"locations">) => t.run(async (ctx: any) =>
  (await ctx.db.query("stock").withIndex("by_variant_location", (q: any) => q.eq("variantId", variantId).eq("locationId", locationId)).unique()) ?? { available: 0, returning: 0 })

async function walk(as: any, id: Id<"orders">, to: string[]) {
  for (const st of to) {
    const r = await as.mutation(api.orders.changeStatus, { ids: [id], to: st as any })
    expect(r.errors).toEqual([])
  }
}

async function exchanged(items: "two" | "one") {
  const s = await setup()
  const { as, ctg, p43, p44, gym } = s
  const lines = items === "two" ? [{ variantId: gym, qty: 1, price: 1980 }, { variantId: p43, qty: 1, price: 1780 }] : [{ variantId: p43, qty: 1, price: 1780 }]
  const orig = await mkOrder(as, ctg, lines)
  await walk(as, orig.orderId, ["approved", "processing", "in_transit", "delivered_due"])
  const ex = await as.mutation(api.orders.createExchange, { id: orig.orderId, items: [{ variantId: p44, qty: 1, price: 1780, discount: 0 }], deliveryFee: 0, oldItemCredit: 1780 })
  await walk(as, ex.orderId, ["approved", "processing", "in_transit", "delivered_due"])
  return { ...s, id: orig.orderId as Id<"orders">, invoiceNo: orig.invoiceNo as number, exId: ex.orderId as Id<"orders"> }
}

describe("old pair of an exchange comes back", () => {
  it("BB-12883 case: only the Punjabi 43 goes to a ৳0 return order; the order keeps its items, total and payment", async () => {
    const { t, as, ctg, p43, id, invoiceNo, exId } = await exchanged("two")
    const before = (await t.run((ctx) => ctx.db.get(id)))!
    const cust0 = (await t.run((ctx) => ctx.db.get(before.customerId)))!
    expect((await stock(t, p43, ctg)).available).toBe(4)

    const res = await as.mutation(api.orders.splitReturn, { id, lines: [{ index: 1, qty: 1 }], exchangeId: exId })
    const child = (await t.run((ctx) => ctx.db.get(res.orderId as Id<"orders">)))!
    expect(child).toMatchObject({ status: "pending_returned", total: 0, partReturnOfId: id, isExchange: true, itemCount: 1 })
    expect(child.items.map((i) => i.sku)).toEqual(["NPP-43"])
    const after = (await t.run((ctx) => ctx.db.get(id)))!
    expect(after).toMatchObject({ status: before.status, total: before.total, paidAmount: before.paidAmount, due: before.due })
    expect(after.items).toEqual(before.items)
    const cust1 = (await t.run((ctx) => ctx.db.get(before.customerId)))!
    expect(cust1).toMatchObject({ returnedCount: cust0.returnedCount, totalSpent: cust0.totalSpent, deliveredCount: cust0.deliveredCount })
    expect((await stock(t, p43, ctg)).returning).toBe(1)

    // the order page shows the exchange and which pair came back
    const page: any = await as.query(api.orders.get, { id })
    expect(page.exchanges.map((x: any) => x._id)).toEqual([exId])
    expect(page.partReturns).toEqual([expect.objectContaining({ exchange: true, status: "pending_returned", items: expect.stringContaining("43") })])

    // the same pair can't be marked twice
    await expect(as.mutation(api.orders.splitReturn, { id, lines: [{ index: 1, qty: 1 }], exchangeId: exId })).rejects.toThrow(/already marked/)

    // scanning the original order marks the return order Returned and puts the pair back on the shelf
    const scan = await as.mutation(api.orders.fastAction, { codes: [`BB-${invoiceNo}`], to: "returned" })
    expect(scan.errors).toEqual([])
    expect((await t.run((ctx) => ctx.db.get(res.orderId as Id<"orders">)))!.status).toBe("returned")
    expect((await t.run((ctx) => ctx.db.get(id)))!.status).toBe("delivered_due")
    expect(await stock(t, p43, ctg)).toMatchObject({ available: 5, returning: 0 })
    expect((await t.run((ctx) => ctx.db.get(before.customerId)))!.returnedCount).toBe(cust0.returnedCount)
  })

  it("a single-pair order can take back its old pair; without the exchange it still can't be split", async () => {
    const { t, as, ctg, p43, id, exId } = await exchanged("one")
    await expect(as.mutation(api.orders.splitReturn, { id, lines: [{ index: 0, qty: 1 }] })).rejects.toThrow(/every item/)
    const res = await as.mutation(api.orders.splitReturn, { id, lines: [{ index: 0, qty: 1 }], exchangeId: exId })
    expect((await t.run((ctx) => ctx.db.get(res.orderId as Id<"orders">)))!.total).toBe(0)
    expect((await t.run((ctx) => ctx.db.get(id)))!.items).toHaveLength(1)
    expect((await stock(t, p43, ctg)).returning).toBe(1)
  })

  it("refuses an exchange that belongs to another order", async () => {
    const a = await exchanged("one")
    const other = await mkOrder(a.as, a.ctg, [{ variantId: a.p43, qty: 1, price: 1780 }])
    await walk(a.as, other.orderId, ["approved", "processing", "in_transit", "delivered_due"])
    await expect(a.as.mutation(api.orders.splitReturn, { id: other.orderId, lines: [{ index: 0, qty: 1 }], exchangeId: a.exId })).rejects.toThrow(/does not belong/)
  })

  it("the profit report leaves the ৳0 old-pair return out", async () => {
    const { t, as, id, exId } = await exchanged("two")
    const res = await as.mutation(api.orders.splitReturn, { id, lines: [{ index: 1, qty: 1 }], exchangeId: exId })
    const page: any = await t.query(internal.profit.ordersPage, { from: 0, to: Date.now() + 1000, cursor: null })
    const ids = page.rows.map((r: any) => r.id)
    expect(ids).toContain(id)
    expect(ids).toContain(exId)
    expect(ids).not.toContain(res.orderId)
  })
})

describe("By Product Stock Summary: real stock only", () => {
  it("counts only the pairs really in hand per warehouse; fake pairs left out; nothing in stock changes", async () => {
    const { t, ctg, p43, p44 } = await setup()
    const dhaka = await t.run((ctx) => ctx.db.insert("locations", { name: "BlackBole Dhaka Warehouse", isDefault: false, active: true } as any))
    await t.run(async (ctx) => {
      const r = (await ctx.db.query("stock").withIndex("by_variant_location", (q) => q.eq("variantId", p43).eq("locationId", ctg)).unique())!
      await ctx.db.patch(r._id, { available: 5, virtual: 3 }) // 2 real
      const r44 = (await ctx.db.query("stock").withIndex("by_variant_location", (q) => q.eq("variantId", p44).eq("locationId", ctg)).unique())!
      await ctx.db.patch(r44._id, { available: 2, virtual: 6 }) // more fake than available: real 0, never below 0
      await ctx.db.insert("stock", { variantId: p43, locationId: dhaka, available: 50, processing: 0, inTransit: 0, returning: 0, damaged: 0, virtual: 50 })
    })
    const all = await t.query(internal.reports.stockRows, {})
    const real = await t.query(internal.reports.stockRows, { realOnly: true })
    const row = (r: any, sku: string) => r.rows.find((x: any) => x.SKU === sku)
    expect(row(all, "NPP-43")).toMatchObject({ Available: 55, "BlackBole CTG Warehouse": 5, "BlackBole Dhaka Warehouse": 50 })
    expect(row(real, "NPP-43")).toMatchObject({ Available: 2, "BlackBole CTG Warehouse": 2, "BlackBole Dhaka Warehouse": 0, "Stock value": 2 * 1780, "Purchase cost": 2 * 700 })
    expect(row(real, "NPP-44")).toMatchObject({ Available: 0, "BlackBole CTG Warehouse": 0 })
    expect(row(real, "GYM-43")).toMatchObject({ Available: 5 })
    expect(real.columns).toEqual(all.columns)
    expect(await stock(t, p43, ctg)).toMatchObject({ available: 5, virtual: 3 })
  })

  it("the report remembers the choice and says so in its name", async () => {
    vi.useFakeTimers()
    const { t, as } = await setup()
    const id = await as.mutation(api.reports.create, { type: "stock_summary", from: 0, to: 1, realOnly: true })
    await t.finishAllScheduledFunctions(vi.runAllTimers)
    const r: any = await as.query(api.reports.get, { id })
    expect(r.status).toBe("ready")
    expect(r.params.realOnly).toBe(true)
    expect(r.label).toBe("By Product Stock Summary (real stock only)")
    const plain = await as.mutation(api.reports.create, { type: "sales_creation", from: 0, to: 1, realOnly: true }) as Id<"reports">
    expect((await t.run((ctx) => ctx.db.get(plain)))!.params.realOnly).toBeUndefined()
    vi.useRealTimers()
  })
})
