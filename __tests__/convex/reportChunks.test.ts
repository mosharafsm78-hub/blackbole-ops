import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { api, internal } from "../../convex/_generated/api"
import { splitRows } from "../../convex/reports"

/** A report bigger than Convex's 1 MiB per document ("By Product Stock Summary", ~2.6 MiB, 28 Dec) is saved in parts
 *  and read back whole, row for row. */
describe("big reports", () => {
  it("saves a 2.6 MiB result in parts and gives back exactly the same rows", async () => {
    const t = convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
    const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
    const as = t.withIdentity({ subject: `${userId}|s1` })
    await as.mutation(api.team.claim, { name: "Emon" })
    const id = await t.run((ctx) => ctx.db.insert("reports", { code: 19, type: "stock_summary", params: {}, status: "running", createdBy: "Saju Das", createdAt: Date.now() }))
    const rows = Array.from({ length: 5300 }, (_, i) => ({
      SKU: `BB-SKU-${i}`, Product: `Product ${i} বাংলা`, Variant: "Brown / 37", "BlackBole CTG Warehouse": i % 7, "Blackbole CTG Exchange": 0, "BlackBole Dhaka Warehouse": i % 3,
      Available: i % 10, Processing: 1, "In transit": 0, Returning: 0, Damaged: 0, Wastage: 0, Expired: 0, "Stock value": i * 1980, "Purchase cost": i * 600,
      Note: "x".repeat(300),
    }))
    expect(JSON.stringify(rows).length).toBeGreaterThan(2_000_000)
    await t.mutation(internal.reports.saveResult, { id, status: "ready", columns: Object.keys(rows[0]), rows })
    const doc = (await t.run((ctx) => ctx.db.get(id)))!
    expect(doc.rows).toBeUndefined()
    expect(doc.chunks).toBeGreaterThan(3)
    const got: any = await as.query(api.reports.get, { id })
    expect(got.rows).toEqual(rows)
    const list: any = await as.query(api.reports.list, {})
    expect(list.find((r: any) => r._id === id).rowCount).toBe(5300)
    // saving a small result again drops the old parts
    await t.mutation(internal.reports.saveResult, { id, status: "ready", columns: ["SKU"], rows: [{ SKU: "A" }] })
    expect((await as.query(api.reports.get, { id }) as any).rows).toEqual([{ SKU: "A" }])
    expect(await t.run((ctx) => ctx.db.query("reportChunks").collect())).toHaveLength(0)
    expect(splitRows([{ a: "x".repeat(10) }, { a: "y".repeat(10) }], 20)).toHaveLength(2)
  })
})

describe("stock summary layout", () => {
  it("reads Product, Size, SKU, Available, then each warehouse; grouped by product, sizes in order", async () => {
    const { cmpVariant } = await import("../../convex/reports")
    expect(["Brown / 38", "Black / 37", "Brown / 34", "Brown / 4"].sort(cmpVariant)).toEqual(["Black / 37", "Brown / 4", "Brown / 34", "Brown / 38"])
    expect(["XL", "S", "M", "XS", "L"].sort(cmpVariant)).toEqual(["XS", "S", "M", "L", "XL"])
    const t = convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
    const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
    const as = t.withIdentity({ subject: `${userId}|s1` })
    await as.mutation(api.team.claim, { name: "Emon" })
    const def = (await as.query(api.team.listLocations, {})).find((l: any) => l.isDefault)!
    const out = await as.mutation(api.team.saveLocation, { name: "Aaa Outlet", isDefault: false, active: true, isOutlet: true })
    for (const [name, sizes] of [["Zeta Loafer", ["42", "40", "41"]], ["Alpha Sandal", ["44", "39"]]] as const) {
      await as.mutation(api.catalog.saveProduct, { name, active: true, variants: sizes.map((s) => ({ sku: `${name[0]}-${s}`, title: s, weightKg: 0.4, price: 1000, purchasePrice: 400, active: true })) })
    }
    const vid = (await t.run((ctx) => ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", "Z-41")).unique()))!._id
    await as.mutation(api.catalog.receiveStock, { locationId: def._id, updateCost: false, items: [{ variantId: vid, qty: 3, unitCost: 400 }] })
    const r: any = await t.query(internal.reports.stockRows, {})
    expect(r.columns.slice(0, 5)).toEqual(["Product", "Size / Variant", "SKU", "Available", def.name])
    expect(r.columns.indexOf("Aaa Outlet")).toBeGreaterThan(r.columns.indexOf(def.name))
    expect(r.columns.slice(-8)).toEqual(["Processing", "In transit", "Returning", "Damaged", "Wastage", "Expired", "Stock value", "Purchase cost"])
    expect(r.rows.map((x: any) => x.SKU)).toEqual(["A-39", "A-44", "Z-40", "Z-41", "Z-42"])
    expect(r.rows[3]).toMatchObject({ Available: 3, [def.name]: 3, "Aaa Outlet": 0, "Stock value": 3000, "Purchase cost": 1200 })
    void out
  })
})
