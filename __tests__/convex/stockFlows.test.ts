import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { api, internal } from "../../convex/_generated/api"
import type { Id } from "../../convex/_generated/dataModel"

/**
 * End-to-end stock check (13 Dec 2026). Runs the real paths one after another on one size and checks, after every
 * step, the rules that must always hold. If a later change breaks one stock path, this fails before it goes live:
 *   1. Processing / In transit / Returning hold exactly the pairs of open orders.
 *   2. A purchase adds real pairs only; fake pairs are never changed automatically (the team removes them by hand).
 *   3. Every Available change is queued for Shopify.
 * Paths: fake stock → order → approve → ship → deliver; purchase receive (fake turns real, rest added);
 * return; warehouse move.
 */
const makeT = () => convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
const OPEN: Record<string, "processing" | "inTransit" | "returning"> = {
  approved: "processing", processing: "processing", pre_order: "processing", pre_order_bd: "processing", ready_to_ship: "processing",
  in_transit: "inTransit", pending_returned: "returning",
}

async function setup() {
  const t = makeT()
  const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
  const as = t.withIdentity({ subject: `${userId}|s1` })
  await as.mutation(api.team.claim, { name: "Emon" })
  await t.run((ctx) => ctx.db.insert("settings", { key: "shopifyApi", value: { shop: "x.myshopify.com", clientId: "c", on: true } }))
  const locationId = (await as.query(api.team.listLocations, {})).find((l) => l.isDefault)!._id as Id<"locations">
  const supplierId = await as.mutation(api.purchasing.saveSupplier, { name: "Tanjil", active: true })
  const created = await as.mutation(api.purchasing.createProductWithSizes, {
    name: "Kazimir Sandal", category: "Sandals", price: 1580, purchasePrice: 0, weightKg: 0.3, attrLabel: "Size", variants: [{ title: "41", sku: "BB-KZ-41" }],
  })
  const variantId = created.variants[0].variantId as Id<"variants">
  return { t, as, locationId, supplierId, variantId }
}

async function check(t: ReturnType<typeof makeT>, variantId: Id<"variants">, step: string) {
  const { rows, orders, dirty } = await t.run(async (ctx) => ({
    rows: await ctx.db.query("stock").withIndex("by_variant", (q) => q.eq("variantId", variantId)).collect(),
    orders: (await ctx.db.query("orders").collect()).filter((o) => !o.deletedAt),
    dirty: await ctx.db.query("shopifyDirty").withIndex("by_variant", (q) => q.eq("variantId", variantId)).collect(),
  }))
  for (const r of rows) {
    const want = { processing: 0, inTransit: 0, returning: 0 }
    for (const o of orders) {
      const b = OPEN[o.status]
      if (!b || o.locationId !== r.locationId) continue
      for (const i of o.items) if (i.variantId === variantId) want[b] += i.qty
    }
    expect({ step, processing: r.processing, inTransit: r.inTransit, returning: r.returning }).toEqual({ step, ...want })
    expect({ step, fakeOk: (r.virtual ?? 0) >= 0 && r.available >= 0 }).toEqual({ step, fakeOk: true })
  }
  return { row: rows[0], dirty: dirty.length }
}

describe("stock paths, end to end", () => {
  it("fake stock → sale → ship → deliver → purchase → return → move keeps every number right", async () => {
    const { t, as, locationId, supplierId, variantId } = await setup()
    // fake pairs on sale
    await as.mutation(api.stockCheck.addTestStock, { items: [{ variantId, locationId, qty: 10 }] })
    let s = await check(t, variantId, "fake added")
    expect(s.row).toMatchObject({ available: 10, virtual: 10 })
    expect(s.dirty).toBe(1)

    // 4 sold from fake stock, approved, shipped and delivered (so they were real pairs after all)
    const { orderId } = await as.mutation(api.orders.create, {
      source: "Facebook", customerName: "C", phone: "+8801711000000", address: "House 1, Road 2, Lalmatia", locationId,
      deliveryType: "pickup", items: [{ variantId, qty: 4, price: 1580, discount: 0 }], discount: 0, deliveryFee: 0, advanceAmount: 0, advanceMethod: "bKash", approve: false,
    })
    await as.mutation(api.orders.changeStatus, { ids: [orderId as Id<"orders">], to: "approved" })
    s = await check(t, variantId, "approved")
    expect(s.row).toMatchObject({ available: 6, processing: 4, virtual: 10 })
    await as.mutation(api.orders.changeStatus, { ids: [orderId as Id<"orders">], to: "in_transit" })
    s = await check(t, variantId, "shipped")
    expect(s.row).toMatchObject({ available: 6, processing: 0, inTransit: 4, virtual: 10 }) // sold from fake: still owed
    await as.mutation(api.orders.changeStatus, { ids: [orderId as Id<"orders">], to: "delivered_paid" })
    s = await check(t, variantId, "delivered")

    // purchase of 14 arrives: all 14 are added as real stock, the 10 fake pairs stay until the team removes them
    await t.run(async (ctx) => { for (const d of await ctx.db.query("shopifyDirty").collect()) await ctx.db.delete(d._id) })
    const po = await as.mutation(api.purchasing.savePO, {
      supplierId, locationId, lines: [{ variantId, orderedQty: 14, unitCost: 500 }], discount: 0, shippingCost: 0, otherCost: 0, status: "ordered", supplierRef: "PI-9",
      invoiceFile: { storageId: await t.run((ctx) => ctx.storage.store(new Blob(["x"]))), name: "inv.png", type: "image/png" },
    })
    const got = await as.mutation(api.purchasing.receivePO, { id: po, costMode: "average", lines: [{ variantId, qty: 14, damaged: 0 }] })
    expect(got).toMatchObject({ replaced: 0, added: 14 })
    s = await check(t, variantId, "received")
    expect(s.row).toMatchObject({ available: 20, virtual: 10 })
    expect(s.dirty).toBe(1) // Available changed → queued for Shopify

    // a move to another warehouse keeps the total and the rules
    const other = await t.run((ctx) => ctx.db.insert("locations", { name: "Dhaka", active: true }))
    await as.mutation(api.outlets.moveStock, { variantId, fromId: locationId, toId: other, qty: 3 })
    s = await check(t, variantId, "moved")
    const all = await t.run((ctx) => ctx.db.query("stock").withIndex("by_variant", (q) => q.eq("variantId", variantId)).collect())
    expect(all.map((r) => r.available).sort((a, b) => a - b)).toEqual([3, 17])

    // the customer sends the 4 delivered pairs back: Returning, then Available again
    await as.mutation(api.orders.changeStatus, { ids: [orderId as Id<"orders">], to: "pending_returned", reason: "Size didn't fit" })
    s = await check(t, variantId, "returning")
    await as.mutation(api.orders.changeStatus, { ids: [orderId as Id<"orders">], to: "returned", reason: "Size didn't fit" })
    s = await check(t, variantId, "returned")
    expect(s.row).toMatchObject({ available: 21, returning: 0 })
  })
})
