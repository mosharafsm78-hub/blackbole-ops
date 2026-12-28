import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { api, internal } from "../../convex/_generated/api"
import type { Id } from "../../convex/_generated/dataModel"
import { ORDER_LINES_READY } from "../../convex/orderLines"

/** 28 Dec 2026: exchange parcels use the main warehouse's shelf; product page lists every order of a size; Pathao
 *  partial deliveries are split, never returned as a whole. */
const makeT = () => convexTest(schema, import.meta.glob("../../convex/**/*.*s"))

async function setup() {
  const t = makeT()
  const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
  const as = t.withIdentity({ subject: `${userId}|s1` })
  await as.mutation(api.team.claim, { name: "Emon" })
  const ctg = await as.mutation(api.team.saveLocation, { name: "BlackBole CTG Warehouse", isDefault: true, active: true }) as Id<"locations">
  const ex = await as.mutation(api.team.saveLocation, { name: "Blackbole CTG Exchange", isDefault: false, active: true, noCourier: true }) as Id<"locations">
  await as.mutation(api.catalog.saveProduct, { name: "Wave Chain Sandal", active: true, variants: [
    { sku: "BB-WCHA-37", title: "Brown / 37", weightKg: 0.4, price: 1980, purchasePrice: 600, active: true },
    { sku: "BB-TTN", title: "Black", weightKg: 0.2, price: 480, purchasePrice: 200, active: true },
  ] })
  const vid = async (sku: string) => (await t.run((ctx) => ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", sku)).unique()))!._id
  const v37 = await vid("BB-WCHA-37"), ttn = await vid("BB-TTN")
  await as.mutation(api.catalog.receiveStock, { locationId: ctg, updateCost: false, items: [{ variantId: v37, qty: 5, unitCost: 600 }, { variantId: ttn, qty: 5, unitCost: 200 }] })
  return { t, as, ctg, ex, v37, ttn }
}

const mkOrder = (as: any, locationId: Id<"locations">, items: { variantId: Id<"variants">; qty: number; price: number }[], phone = "01711000000") =>
  as.mutation(api.orders.create, {
    source: "Facebook", customerName: "Masuma", phone, address: "House 1, Road 2, Khulshi", locationId, deliveryType: "pickup",
    items: items.map((i) => ({ ...i, discount: 0 })), discount: 0, deliveryFee: 90, advanceAmount: 0, advanceMethod: "bKash", approve: false,
  })

const stock = (t: any, variantId: Id<"variants">, locationId: Id<"locations">) => t.run(async (ctx: any) =>
  (await ctx.db.query("stock").withIndex("by_variant_location", (q: any) => q.eq("variantId", variantId).eq("locationId", locationId)).unique()) ?? { available: 0, processing: 0, inTransit: 0, returning: 0 })

async function walk(as: any, id: Id<"orders">, to: string[]) {
  for (const st of to) {
    const r = await as.mutation(api.orders.changeStatus, { ids: [id], to: st as any })
    expect(r.errors).toEqual([])
  }
}

describe("exchange parcels use the main warehouse's shelf", () => {
  it("an exchange order takes its pair from the main warehouse and a returned one goes back there; the exchange warehouse never goes below zero", async () => {
    const { t, as, ctg, ex, v37 } = await setup()
    const orig = await mkOrder(as, ctg, [{ variantId: v37, qty: 1, price: 1980 }])
    await walk(as, orig.orderId, ["approved", "processing", "in_transit", "delivered_due"])
    expect((await stock(t, v37, ctg)).available).toBe(4)
    const exo = await as.mutation(api.orders.createExchange, { id: orig.orderId, items: [{ variantId: v37, qty: 1, price: 1980, discount: 0 }], deliveryFee: 0 })
    expect((await t.run((ctx) => ctx.db.get(exo.orderId as Id<"orders">)))!.locationId).toBe(ex)
    await walk(as, exo.orderId, ["approved"])
    expect(await stock(t, v37, ctg)).toMatchObject({ available: 3 })
    expect(await stock(t, v37, ex)).toMatchObject({ available: 0, processing: 1 })
    await walk(as, exo.orderId, ["processing", "in_transit"])
    expect(await stock(t, v37, ex)).toMatchObject({ available: 0, processing: 0, inTransit: 1 })
    await walk(as, exo.orderId, ["pending_returned", "returned"])
    expect(await stock(t, v37, ctg)).toMatchObject({ available: 4 })
    expect(await stock(t, v37, ex)).toMatchObject({ available: 0, inTransit: 0, returning: 0 })
    // an approved exchange put back to Pending gives the pair back to the main warehouse
    const exo2 = await as.mutation(api.orders.createExchange, { id: orig.orderId, items: [{ variantId: v37, qty: 1, price: 1980, discount: 0 }], deliveryFee: 0 })
    await walk(as, exo2.orderId, ["approved", "pending"])
    expect((await stock(t, v37, ctg)).available).toBe(4)
    expect((await stock(t, v37, ex)).available).toBe(0)
  })

  it("the one-time settle takes real pairs off the main warehouse, never fake ones, and clears the rest", async () => {
    const { t, ctg, ex, v37, ttn } = await setup()
    await t.run(async (ctx) => {
      const m = (await ctx.db.query("stock").withIndex("by_variant_location", (q) => q.eq("variantId", v37).eq("locationId", ctg)).unique())!
      await ctx.db.patch(m._id, { available: 3, virtual: 2 }) // 1 real pair
      await ctx.db.insert("stock", { variantId: v37, locationId: ex, available: -3, processing: 1, inTransit: 1, returning: 0, damaged: 0 })
      await ctx.db.insert("stock", { variantId: ttn, locationId: ex, available: 2, processing: 0, inTransit: 0, returning: 0, damaged: 0 })
    })
    const r = await t.mutation(internal.exchangeStock.settleExchangeWarehouses, {})
    expect(r).toMatchObject({ fromMain: 1, cleared: 2, toMain: 2 })
    expect(await stock(t, v37, ctg)).toMatchObject({ available: 2, virtual: 2 })
    expect(await stock(t, v37, ex)).toMatchObject({ available: 0, processing: 1, inTransit: 1 })
    expect((await stock(t, ttn, ex)).available).toBe(0)
    expect((await stock(t, ttn, ctg)).available).toBe(7)
  })
})

describe("product page: every order of a size", () => {
  it("lists old orders too, once the rows are filled, and keeps them in step", async () => {
    const { t, as, ctg, v37, ttn } = await setup()
    const ids: Id<"orders">[] = []
    for (let i = 0; i < 3; i++) ids.push((await mkOrder(as, ctg, [{ variantId: v37, qty: 1, price: 1980 }], `0171100001${i}`)).orderId)
    const other = (await mkOrder(as, ctg, [{ variantId: ttn, qty: 1, price: 480 }], "01711000099")).orderId
    // the oldest one is a year old: the newest-500 read would miss it on a busy month
    await t.run(async (ctx) => {
      await ctx.db.patch(ids[0], { createdAt: Date.now() - 365 * 86400000 })
      for (const r of await ctx.db.query("orderLines").collect()) await ctx.db.delete(r._id) // as before the backfill
    })
    let a: any = { cursor: null, fixed: 0, chain: false }
    for (let i = 0; i < 20; i++) { const r: any = await t.mutation(internal.orderLinesJobs.step, a); if (r.done) break; a = { cursor: r.cursor, fixed: r.fixed, chain: false } }
    expect(await t.run((ctx) => ctx.db.query("cache").withIndex("by_key", (q) => q.eq("key", ORDER_LINES_READY)).unique())).not.toBeNull()
    let rows: any[] = await as.query(api.catalog.recentOrdersForVariant, { variantId: v37 })
    expect(rows.map((r) => r._id)).toEqual([ids[2], ids[1], ids[0]])
    expect(rows.every((r) => r.qty === 1)).toBe(true)
    // edits and deletes through mutations keep the rows right
    await as.mutation(api.orders.softDelete, { ids: [ids[1]] })
    const newer = (await mkOrder(as, ctg, [{ variantId: v37, qty: 2, price: 1980 }], "01711000077")).orderId
    rows = await as.query(api.catalog.recentOrdersForVariant, { variantId: v37 })
    expect(rows.map((r) => [r._id, r.qty])).toEqual([[newer, 2], [ids[2], 1], [ids[0], 1]])
    expect(rows.some((r) => r._id === other)).toBe(false)
  })
})

describe("Pathao partial delivery", () => {
  async function partial() {
    const s = await setup()
    const { t, as, ctg, v37, ttn } = s
    const o = await mkOrder(as, ctg, [{ variantId: v37, qty: 1, price: 1980 }, { variantId: ttn, qty: 1, price: 480 }])
    await walk(as, o.orderId, ["approved", "processing", "in_transit"])
    await t.run((ctx) => ctx.db.patch(o.orderId, { consignmentId: "DB141226WFTYBR" }))
    expect(await t.mutation(internal.orders.systemStatus, { id: o.orderId, to: "delivered_due", note: "Pathao: Partial Delivery" })).toBe(true)
    return { ...s, id: o.orderId as Id<"orders">, invoiceNo: o.invoiceNo as number }
  }

  it("marks the order, refuses a whole return, and a scan after Return one item marks only the pair that came back", async () => {
    const { t, as, ctg, v37, ttn, id } = await partial()
    expect((await t.run((ctx) => ctx.db.get(id)))!.partialDeliveryAt).toBeGreaterThan(0)
    const bad = await as.mutation(api.orders.changeStatus, { ids: [id], to: "pending_returned", reason: "Customer refused" })
    expect(bad.errors[0]).toMatch(/only part of this parcel/)
    const scanBad = await as.mutation(api.orders.fastAction, { codes: ["DB141226WFTYBR"], to: "returned" })
    expect(scanBad.errors[0]).toMatch(/only part of this parcel/)
    expect((await t.run((ctx) => ctx.db.get(id)))!.status).toBe("delivered_due")
    // Pathao's later "Return" never returns the whole parcel either
    expect(await t.mutation(internal.orders.systemStatus, { id, to: "pending_returned", note: "Pathao: Return" })).toBe(false)
    // the sandal came back, the Titan was kept
    const res = await as.mutation(api.orders.splitReturn, { id, lines: [{ index: 0, qty: 1 }] })
    const o = (await t.run((ctx) => ctx.db.get(id)))!
    expect(o).toMatchObject({ status: "delivered_due", total: 480 + 90 })
    expect(o.items.map((i) => i.sku)).toEqual(["BB-TTN"])
    expect((await stock(t, v37, ctg)).returning).toBe(1)
    // the warehouse scans the parcel's Pathao ID: the return order is marked, not the delivered one
    const scan = await as.mutation(api.orders.fastAction, { codes: ["DB141226WFTYBR"], to: "returned" })
    expect(scan.errors).toEqual([])
    expect((await t.run((ctx) => ctx.db.get(res.orderId as Id<"orders">)))!.status).toBe("returned")
    expect((await t.run((ctx) => ctx.db.get(id)))!.status).toBe("delivered_due")
    expect(await stock(t, v37, ctg)).toMatchObject({ available: 5, returning: 0 })
    expect((await stock(t, ttn, ctg)).available).toBe(4)
    // scanning it again says where the pair went
    const again = await as.mutation(api.orders.fastAction, { codes: ["DB141226WFTYBR"], to: "returned" })
    expect(again.errors[0]).toMatch(/already on BB-/)
    expect((await t.run((ctx) => ctx.db.get(id)))!.status).toBe("delivered_due")
  })

  it("repairs a partial delivery that was returned as a whole: kept pair counted as delivered, the other as returned", async () => {
    const { t, ctg, v37, ttn, id, invoiceNo } = await partial()
    await t.mutation(internal.orders.systemStatus, { id, to: "delivered_paid", note: "Pathao: paid" })
    // what the team did before: whole order Pending Return → Returned (both pairs back on the shelf)
    await t.run((ctx) => ctx.db.patch(id, { partialDeliveryAt: undefined }))
    await t.mutation(internal.orders.systemStatus, { id, to: "pending_returned", note: "partial", byName: "Rafi" })
    await t.mutation(internal.orders.systemStatus, { id, to: "returned", note: "partial", byName: "Rafi" })
    expect((await stock(t, ttn, ctg)).available).toBe(5)
    const r = await t.mutation(internal.orders.repairPartialDelivery, { invoiceNo, back: [{ sku: "BB-WCHA-37", qty: 1 }], note: "Pathao partial delivery: Titan delivered" })
    expect(r).toMatchObject({ done: true, wasReturned: true })
    const o = (await t.run((ctx) => ctx.db.get(id)))!
    expect(o).toMatchObject({ status: "delivered_paid", total: 570 })
    expect((await stock(t, ttn, ctg)).available).toBe(4)
    expect(await stock(t, v37, ctg)).toMatchObject({ available: 5, returning: 0 })
    const child = (await t.run((ctx) => ctx.db.query("orders").withIndex("by_part_return", (q) => q.eq("partReturnOfId", id)).unique()))!
    expect(child).toMatchObject({ status: "returned", total: 1980 })
    expect((await t.mutation(internal.orders.repairPartialDelivery, { invoiceNo, back: [{ sku: "BB-WCHA-37", qty: 1 }], note: "x" })).done).toBe(false)
  })
})
