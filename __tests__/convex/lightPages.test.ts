import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { api } from "../../convex/_generated/api"

const makeT = () => convexTest(schema, import.meta.glob("../../convex/**/*.*s"))

async function setup() {
  const t = makeT()
  const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
  const as = t.withIdentity({ subject: `${userId}|s1` })
  await as.mutation(api.team.claim, { name: "Emon" })
  const locationId = (await as.query(api.team.listLocations, {})).find((l) => l.isDefault)!._id
  await as.mutation(api.catalog.saveProduct, { name: "Harbor Sandal", active: true, variants: [
    { sku: "BB-H-41", title: "41", weightKg: 0.4, price: 1480, purchasePrice: 500, active: true },
    { sku: "BB-H-42", title: "42", weightKg: 0.4, price: 1580, purchasePrice: 520, active: true },
  ] })
  await as.mutation(api.catalog.saveProduct, { name: "City Loafer", active: true, preOrder: true, variants: [
    { sku: "BB-C-40", title: "40", weightKg: 0.6, price: 2200, purchasePrice: 900, active: true },
  ] })
  const get = (sku: string) => t.run((ctx) => ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", sku)).unique())
  const h41 = (await get("BB-H-41"))!, h42 = (await get("BB-H-42"))!, c40 = (await get("BB-C-40"))!
  await as.mutation(api.catalog.receiveStock, { locationId, updateCost: false, items: [{ variantId: h41._id, qty: 5, unitCost: 500 }, { variantId: h42._id, qty: 1, unitCost: 520 }] })
  // a website blob on the product, which the light list must not send
  await t.run((ctx) => ctx.db.patch(h41.productId, { web: { body: "x".repeat(5000) } }))
  return { t, as, locationId, h41, h42, c40 }
}

describe("light Products page", () => {
  it("shows the same counts, prices and stock as the full list, without website data", async () => {
    const { as } = await setup()
    const full = (await as.query(api.catalog.listProducts, {}))!
    const lite = (await as.query(api.catalog.productsPage, {}))!
    expect(lite.map((p) => p._id)).toEqual(full.map((p) => p._id))
    for (const p of full) {
      const l = lite.find((x) => x._id === p._id)!
      expect(l.variantCount).toBe(p.variants.length)
      expect([...l.skus].sort()).toEqual(p.variants.map((v) => v.sku).sort())
      expect(l.priceMin).toBe(Math.min(...p.variants.map((v) => v.price)))
      expect(l.priceMax).toBe(Math.max(...p.variants.map((v) => v.price)))
      expect(l.available).toBe(p.variants.reduce((s, v) => s + v.stock.available, 0))
      expect(l.preOrder).toBe(p.preOrder)
      expect("web" in l).toBe(false)
    }
    expect(lite.find((p) => p.name === "Harbor Sandal")!.available).toBe(6)
  })

  it("loads one product's sizes with the same stock as the full list", async () => {
    const { as, h41 } = await setup()
    const full = (await as.query(api.catalog.listProducts, {}))!.find((p) => p._id === h41.productId)!
    const sizes = (await as.query(api.catalog.productVariants, { productId: h41.productId }))!
    expect(sizes.map((v) => v.sku)).toEqual(full.variants.map((v) => v.sku))
    for (const v of sizes) {
      const f = full.variants.find((x) => x._id === v._id)!
      expect(v.stock).toEqual(f.stock)
      expect([v.title, v.price, v.purchasePrice, v.weightKg, v.active]).toEqual([f.title, f.price, f.purchasePrice, f.weightKg, f.active])
    }
  })
})

describe("light Inventory page", () => {
  it("still returns every row without a limit, and the right totals", async () => {
    const { as } = await setup()
    const all = (await as.query(api.catalog.inventory, {}))!
    expect(all.rows.map((r) => r.sku)).toEqual(["BB-C-40", "BB-H-41", "BB-H-42"])
    expect(all.count).toBe(3)
    expect(all.totals.available).toBe(6)
    expect(all.totals.stockValue).toBe(5 * 1480 + 1580)
    expect(all.totals.costValue).toBe(5 * 500 + 520)
  })

  it("searches, filters and limits on the server, while totals stay for every row", async () => {
    const { as, locationId } = await setup()
    const all = (await as.query(api.catalog.inventory, { locationId }))!
    const firstTwo = (await as.query(api.catalog.inventory, { locationId, limit: 2 }))!
    expect(firstTwo.rows.map((r) => r.sku)).toEqual(all.rows.slice(0, 2).map((r) => r.sku))
    expect(firstTwo.count).toBe(all.rows.length)
    expect(firstTwo.totals).toEqual(all.totals)
    const bySku = (await as.query(api.catalog.inventory, { locationId, q: "h-42" }))!
    expect(bySku.rows.map((r) => r.sku)).toEqual(["BB-H-42"])
    const byName = (await as.query(api.catalog.inventory, { locationId, q: "sandal 41" }))!
    expect(byName.rows.map((r) => r.sku)).toEqual(["BB-H-41"])
    const low = (await as.query(api.catalog.inventory, { locationId, only: "low" }))!
    expect(low.rows.map((r) => r.sku).sort()).toEqual(["BB-C-40", "BB-H-42"])
    expect(low.totals).toEqual(all.totals)
    const short = (await as.query(api.catalog.inventory, { locationId, only: "short" }))!
    expect(short.rows).toHaveLength(0)
    expect(all.rows.find((r) => r.sku === "BB-H-41")!.wh.map((w) => w.available)).toEqual([5])
  })
})
