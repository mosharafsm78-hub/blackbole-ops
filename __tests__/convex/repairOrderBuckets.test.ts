import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { internal } from "../../convex/_generated/api"

/** 12 Dec 2026: Inventory showed In transit -1, Returning -1 and Processing -10 at CTG (old moves from before Ops
 *  tracked these buckets). The repair sets each one to exactly the pairs of the open orders, and leaves Available alone. */
describe("repairOrderBuckets", () => {
  it("sets processing / in transit / returning to what the open orders hold", async () => {
    const t = convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
    const ids = await t.run(async (ctx) => {
      const locationId = await ctx.db.insert("locations", { name: "CTG", active: true, isDefault: true })
      const productId = await ctx.db.insert("products", { name: "Hiking", active: true, createdAt: 1 })
      const v41 = await ctx.db.insert("variants", { productId, sku: "BB-H-41", title: "41", weightKg: 0.4, price: 1780, purchasePrice: 700, active: true })
      const v42 = await ctx.db.insert("variants", { productId, sku: "BB-H-42", title: "42", weightKg: 0.4, price: 1780, purchasePrice: 700, active: true })
      await ctx.db.insert("stock", { variantId: v41, locationId, available: 2, processing: -3, inTransit: 5, returning: -1, damaged: 1 })
      await ctx.db.insert("stock", { variantId: v42, locationId, available: 8, processing: 0, inTransit: 0, returning: 0, damaged: 0 })
      const customerId = await ctx.db.insert("customers", { code: 1, name: "C", phone: "01711000000", tag: "NEW", orderCount: 0, deliveredCount: 0, returnedCount: 0, cancelledCount: 0, totalSpent: 0, createdAt: 1 })
      let n = 9000
      const order = (status: string, variantId: any, qty: number, extra: any = {}) => ctx.db.insert("orders", {
        invoiceNo: ++n, status, source: "Website", customerId, customerName: "C", phone: "01711000000", address: "House 1", locationId, deliveryType: "regular",
        items: [{ variantId, sku: "x", name: "x", price: 1780, qty, discount: 0, weightKg: 0.4 }], subtotal: 1780 * qty, discount: 0, deliveryFee: 0, paidAmount: 0, total: 1780 * qty, due: 0, callCount: 0,
        createdByName: "Emon", createdAt: 1, updatedAt: 1, statusChangedAt: 1, ...extra,
      } as any)
      await order("in_transit", v41, 2)
      await order("approved", v41, 1)
      await order("pending_returned", v42, 1)
      await order("in_transit", v41, 4, { deletedAt: 5 }) // in the recycle bin: holds nothing
      await order("delivered_paid", v41, 3) // sold: holds nothing
      return { v41, v42 }
    })
    const dry = await t.mutation(internal.catalog.repairOrderBuckets, { dryRun: true })
    expect(dry.changed).toBe(4)
    const r = await t.mutation(internal.catalog.repairOrderBuckets, {})
    expect(r).toMatchObject({ changed: 4, negativeBefore: 2 })
    const rows = await t.run(async (ctx) => Promise.all([ids.v41, ids.v42].map((id) => ctx.db.query("stock").withIndex("by_variant", (q) => q.eq("variantId", id)).first())))
    expect(rows[0]).toMatchObject({ available: 2, processing: 1, inTransit: 2, returning: 0, damaged: 1 })
    expect(rows[1]).toMatchObject({ available: 8, processing: 0, inTransit: 0, returning: 1 })
    expect((await t.mutation(internal.catalog.repairOrderBuckets, {})).changed).toBe(0)
  })
})
