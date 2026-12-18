import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import { readdirSync, readFileSync } from "node:fs"
import schema from "../../convex/schema"
import { api, internal } from "../../convex/_generated/api"
import { INV_META_CHECK, INV_META_READY } from "../../convex/invMeta"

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
    { sku: "BB-H-43", title: "43", weightKg: 0.4, price: 1580, purchasePrice: 520, active: false },
  ] })
  await as.mutation(api.catalog.saveProduct, { name: "City Loafer", active: true, variants: [
    { sku: "BB-C-40", title: "40", weightKg: 0.6, price: 2200, purchasePrice: 900, active: true },
  ] })
  // a second product with the same name (equal rows must keep their order)
  await as.mutation(api.catalog.saveProduct, { name: "City Loafer", active: true, variants: [
    { sku: "BB-C2-40", title: "40", weightKg: 0.6, price: 2100, purchasePrice: 800, active: true },
  ] })
  await as.mutation(api.catalog.saveProduct, { name: "Old Boot", active: false, variants: [
    { sku: "BB-O-42", title: "42", weightKg: 0.6, price: 1900, purchasePrice: 700, active: true },
    { sku: "BB-O-43", title: "43", weightKg: 0.6, price: 1900, purchasePrice: 700, active: true },
  ] })
  const get = (sku: string) => t.run((ctx) => ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", sku)).unique())
  const v = Object.fromEntries(await Promise.all(["BB-H-41", "BB-H-42", "BB-H-43", "BB-C-40", "BB-C2-40", "BB-O-42", "BB-O-43"].map(async (s) => [s, (await get(s))!])))
  await as.mutation(api.catalog.receiveStock, { locationId, updateCost: false, items: [
    { variantId: v["BB-H-41"]._id, qty: 5, unitCost: 500 }, { variantId: v["BB-H-42"]._id, qty: 1, unitCost: 520 },
    { variantId: v["BB-O-42"]._id, qty: 2, unitCost: 700 }, { variantId: v["BB-C2-40"]._id, qty: 3, unitCost: 800 },
  ] })
  // size options in the website data change the size label
  await t.run((ctx) => ctx.db.patch(v["BB-C-40"]._id, { web: { options: { Colour: "Black", Size: "40" } } }))
  return { t, as, locationId, v }
}

type T = Awaited<ReturnType<typeof setup>>
const ARGS = (loc: any) => [{}, { limit: 2 }, { q: "loafer" }, { q: "bb-h" }, { only: "low" as const }, { only: "short" as const }, { locationId: loc }, { locationId: loc, q: "40", limit: 1 }]

async function backfill(t: T["t"], mode: "backfill" | "check" = "backfill") {
  let a: any = { mode, phase: "variants", cursor: null, fixed: 0, startedAt: Date.now(), chain: false }
  for (let i = 0; i < 50; i++) {
    const r: any = await t.mutation(internal.invMetaJobs.step, a)
    if (r.done) return r.fixed as number
    a = { mode, phase: r.phase, cursor: r.cursor, fixed: r.fixed, startedAt: r.startedAt, chain: false }
  }
  throw new Error("backfill did not finish")
}

const setReady = (t: T["t"], on: boolean) => t.run(async (ctx) => {
  const row = await ctx.db.query("cache").withIndex("by_key", (q) => q.eq("key", INV_META_READY)).unique()
  if (on && !row) await ctx.db.insert("cache", { key: INV_META_READY, at: Date.now(), value: {} })
  if (!on && row) await ctx.db.delete(row._id)
})

// the Inventory page from the summary and straight from the tables must be identical, for every filter
async function expectSame(s: T) {
  for (const args of ARGS(s.locationId)) {
    await setReady(s.t, false)
    const slow = await s.as.query(api.catalog.inventory, args)
    await setReady(s.t, true)
    const fast = await s.as.query(api.catalog.inventory, args)
    expect(fast, JSON.stringify(args)).toEqual(slow)
  }
}

describe("Inventory page summary", () => {
  it("gives exactly the same page as reading products directly", async () => {
    const s = await setup()
    await setReady(s.t, false)
    const before = await s.as.query(api.catalog.inventory, {})
    expect(await backfill(s.t)).toBeGreaterThan(0)
    expect(await s.t.run((ctx) => ctx.db.query("cache").withIndex("by_key", (q) => q.eq("key", INV_META_READY)).unique())).toBeTruthy()
    expect(await s.as.query(api.catalog.inventory, {})).toEqual(before)
    const titles = before!.rows.map((r) => `${r.productName}|${r.title}|${r.sku}`)
    expect(titles).toContain("City Loafer|Black / 40|BB-C-40")
    expect(titles).toContain("Old Boot|42|BB-O-42") // retired product, but stock is still on it
    expect(titles).not.toContain("Old Boot|43|BB-O-43")
    expect(titles).not.toContain("Harbor Sandal|43|BB-H-43")
    await expectSame(s)
  })

  it("stays exact through product and size edits, deletes and stock changes", async () => {
    const s = await setup()
    await backfill(s.t)
    const { as, t, v, locationId } = s
    const h = await t.run((ctx) => ctx.db.get(v["BB-H-41"].productId))
    // rename, new price, switch a size off, add a size
    await as.mutation(api.catalog.saveProduct, { id: h!._id, name: "Harbor Sandal II", active: true, variants: [
      { id: v["BB-H-41"]._id, sku: "BB-H-41", title: "41", weightKg: 0.4, price: 1680, purchasePrice: 550, active: true },
      { id: v["BB-H-42"]._id, sku: "BB-H-42", title: "42", weightKg: 0.4, price: 1580, purchasePrice: 520, active: false },
      { id: v["BB-H-43"]._id, sku: "BB-H-43", title: "43", weightKg: 0.4, price: 1580, purchasePrice: 520, active: false },
      { sku: "BB-H-44", title: "44", weightKg: 0.4, price: 1580, purchasePrice: 520, active: true },
    ] } as any)
    await expectSame(s)
    // a raw internal mutation (no order/stock triggers) renaming a colour
    await t.mutation(internal.catalog.renameColour, { productMatch: "city loafer", from: "40", to: "40 EU" })
    await expectSame(s)
    // switch a whole product off and back on
    const c2 = await t.run((ctx) => ctx.db.get(v["BB-C2-40"].productId))
    await as.mutation(api.catalog.saveProduct, { id: c2!._id, name: "City Loafer", active: false, variants: [
      { id: v["BB-C2-40"]._id, sku: "BB-C2-40", title: "40 EU", weightKg: 0.6, price: 2100, purchasePrice: 800, active: true },
    ] } as any)
    await expectSame(s)
    // stock moves
    await as.mutation(api.catalog.adjustStock, { variantId: v["BB-H-41"]._id, locationId, bucket: "available", change: -6, note: "test" })
    await expectSame(s)
    // a second warehouse, damaged pairs, a shortage, and fake pairs from a stock count
    const loc2 = await t.run((ctx) => ctx.db.insert("locations", { name: "Dhaka Warehouse", isDefault: false, active: true }))
    await as.mutation(api.catalog.receiveStock, { locationId: loc2, updateCost: false, items: [{ variantId: v["BB-H-41"]._id, qty: 4, unitCost: 550 }, { variantId: v["BB-C-40"]._id, qty: 2, unitCost: 900 }] })
    await as.mutation(api.catalog.adjustStock, { variantId: v["BB-C-40"]._id, locationId: loc2, bucket: "damaged", change: 1, note: "torn" })
    await as.mutation(api.catalog.adjustStock, { variantId: v["BB-C2-40"]._id, locationId, bucket: "available", change: -5, note: "lost" })
    const h44 = (await t.run((ctx) => ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", "BB-H-44")).unique()))!
    await as.mutation(api.stockCheck.addTestStock, { items: [{ variantId: h44._id, locationId, qty: 3 }] })
    await expectSame(s)
    for (const args of [{ locationId: loc2 }, { locationId: loc2, only: "low" as const }, { only: "short" as const }]) {
      await setReady(t, false); const slow = await as.query(api.catalog.inventory, args)
      await setReady(t, true); expect(await as.query(api.catalog.inventory, args)).toEqual(slow)
    }
    const page = (await as.query(api.catalog.inventory, {}))!
    expect(page.rows.find((r) => r.sku === "BB-H-41")!.wh.map((w) => w.name).sort()).toEqual(["Dhaka Warehouse", (await t.run((ctx) => ctx.db.get(locationId)))!.name].sort())
    expect(page.totals.shortage).toBeGreaterThan(0)
    expect(page.rows.find((r) => r.sku === "BB-H-44")!.fake).toBe(3)
    // delete a size and a whole product
    await as.mutation(api.stockCheck.deleteSize, { variantId: v["BB-O-43"]._id })
    const cityId = v["BB-C-40"].productId as import("../../convex/_generated/dataModel").Id<"products">
    const city = await t.run((ctx) => ctx.db.get(cityId))
    await as.mutation(api.stockCheck.deleteProduct, { productId: city!._id })
    await expectSame(s)
    expect(await t.run((ctx) => ctx.db.query("invMeta").withIndex("by_product", (q) => q.eq("productId", cityId)).unique())).toBeNull()
    // the hourly check finds nothing to fix when every change went through a mutation
    expect(await backfill(t, "check")).toBe(0)
  })

  it("the hourly check repairs a change made outside any mutation", async () => {
    const s = await setup()
    await backfill(s.t)
    await s.t.run((ctx) => ctx.db.patch(s.v["BB-H-41"]._id, { price: 999 })) // bypasses triggers
    await s.t.run(async (ctx) => { // and a stock row of another product
      const row = (await ctx.db.query("stock").withIndex("by_variant", (q) => q.eq("variantId", s.v["BB-O-42"]._id)).collect())[0]
      await ctx.db.patch(row._id, { available: row.available + 7 })
    })
    expect(await backfill(s.t, "check")).toBe(2)
    const check = await s.t.run((ctx) => ctx.db.query("cache").withIndex("by_key", (q) => q.eq("key", INV_META_CHECK)).unique())
    expect(check!.value.fixed).toBe(2)
    await expectSame(s)
  })

  it("every mutation in convex/ goes through a builder that keeps the summary in step", () => {
    const dir = new URL("../../convex/", import.meta.url)
    const bad = readdirSync(dir).filter((f) => /\.ts$/.test(f) && !["functions.ts", "metaWrap.ts"].includes(f)).filter((f) => {
      const src = readFileSync(new URL(f, dir), "utf8")
      const m = src.match(/import\s*\{([^}]*)\}\s*from\s*"\.\/_generated\/server"/g) ?? []
      return m.some((line) => /\b(mutation|internalMutation)\b/.test(line.replace(/\btype\b[^,}]*/g, "")))
    })
    expect(bad).toEqual([])
  })
})
