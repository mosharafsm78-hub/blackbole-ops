import { convexTest } from "convex-test"
import { afterEach, describe, expect, it, vi } from "vitest"
import schema from "../../convex/schema"
import { api, internal } from "../../convex/_generated/api"
import { matchListing } from "../../convex/shopifyStock"
import type { Id } from "../../convex/_generated/dataModel"

/**
 * 12 Dec 2026: "BlackBole Patent Croco Sandal - Limited Edition" was made by hand in Shopify with blank SKUs.
 * The same product was then added to Ops (with SKUs and stock). The stock sync looked for the SKUs in Shopify,
 * found none, and created a second Shopify listing ("…-limited-edition-1"). Ops now links to the listing that
 * is already there (same handle or same title) and writes its SKUs onto it, instead of making a copy.
 */

const shop = (sizes: string[], sku: (s: string) => string | null = () => null) =>
  sizes.map((s, i) => ({ id: `V${i}`, sku: sku(s), itemId: `I${i}`, options: ["Chocolate Brown", s] }))

describe("matchListing", () => {
  it("pairs sizes by colour / size and marks blank Shopify SKUs to be filled", () => {
    const ops = ["39", "40"].map((s) => ({ sku: `BB-PCROCO-CBR-${s}`, title: `Chocolate Brown / ${s}`, values: ["Chocolate Brown", s] }))
    const m = matchListing(ops, shop(["39", "40", "41"]))
    expect(m.conflicts).toEqual([])
    expect(m.missing).toEqual([])
    expect(m.link).toEqual([
      { sku: "BB-PCROCO-CBR-39", variantId: "V0", itemId: "I0", setSku: true },
      { sku: "BB-PCROCO-CBR-40", variantId: "V1", itemId: "I1", setSku: true },
    ])
  })
  it("falls back to the size alone when Ops has a size-only title", () => {
    const m = matchListing([{ sku: "X-42", title: "42", values: ["42"] }], shop(["41", "42"]))
    expect(m.link).toEqual([{ sku: "X-42", variantId: "V1", itemId: "I1", setSku: true }])
  })
  it("never overwrites a different SKU already in Shopify", () => {
    const m = matchListing([{ sku: "NEW-39", title: "Chocolate Brown / 39", values: ["Chocolate Brown", "39"] }], shop(["39"], (s) => `OLD-${s}`))
    expect(m.link).toEqual([])
    expect(m.conflicts[0]).toContain("OLD-39")
  })
  it("reports sizes Shopify does not have", () => {
    const m = matchListing([{ sku: "X-45", title: "Chocolate Brown / 45", values: ["Chocolate Brown", "45"] }], shop(["39"]))
    expect(m.missing).toEqual(["X-45"])
  })
})

async function setup() {
  const t = convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
  const ids = await t.run(async (ctx) => {
    await ctx.db.insert("settings", { key: "shopifyApi", value: { shop: "x.myshopify.com", clientId: "c", on: true } })
    await ctx.db.insert("settings", { key: "shopifyApiSecret", value: "shpat_test" })
    const locationId = await ctx.db.insert("locations", { name: "CTG", active: true, isDefault: true, shopifyLocationId: "gid://shopify/Location/1" })
    const productId = await ctx.db.insert("products", { name: "BlackBole Patent Croco Sandal - Limited Edition", active: true, createdAt: 1 })
    const variantIds: Id<"variants">[] = []
    for (const s of ["39", "40"]) {
      const variantId = await ctx.db.insert("variants", { productId, sku: `BB-PCROCO-CBR-${s}`, title: `Chocolate Brown / ${s}`, weightKg: 0.4, price: 1780, purchasePrice: 0, active: true })
      await ctx.db.insert("stock", { variantId, locationId, available: 10, processing: 0, inTransit: 0, returning: 0, damaged: 0 })
      await ctx.db.insert("shopifyDirty", { variantId, at: 1 })
      variantIds.push(variantId)
    }
    return { productId, variantIds }
  })
  return { t, ...ids }
}

function stubShopify(existing: any[]) {
  const calls: { q: string; v: any }[] = []
  vi.stubGlobal("fetch", async (_url: string, init: any) => {
    const { query, variables } = JSON.parse(init.body)
    calls.push({ q: query, v: variables })
    let data: any = {}
    if (query.includes("productVariants(first: 250")) data = { productVariants: { nodes: [] } }
    else if (query.includes("products(first:")) data = { products: { nodes: variables.q.startsWith("handle:") ? [] : existing } }
    else if (query.includes("productVariantsBulkUpdate")) data = { productVariantsBulkUpdate: { productVariants: [], userErrors: [] } }
    else if (query.includes("productSet")) data = { productSet: { product: { id: "gid://shopify/Product/NEW", variants: { nodes: [] } }, userErrors: [] } }
    else if (query.includes("inventorySetQuantities")) data = { inventorySetQuantities: { inventoryAdjustmentGroup: { id: "g" }, userErrors: [] } }
    else if (query.includes("inventoryItem")) data = {}
    return new Response(JSON.stringify({ data }), { status: 200 })
  })
  return calls
}

const listing = (status = "ACTIVE") => ({
  id: "gid://shopify/Product/ORIG", handle: "blackbole-patent-croco-sandal-limited-edition", title: "BlackBole Patent Croco Sandal - Limited Edition", status,
  options: [{ name: "Color" }, { name: "Size" }],
  variants: { nodes: ["39", "40"].map((s) => ({ id: `gid://shopify/ProductVariant/${s}`, sku: null, selectedOptions: [{ name: "Color", value: "Chocolate Brown" }, { name: "Size", value: s }], inventoryItem: { id: `gid://shopify/InventoryItem/${s}` } })) },
})

describe("Ops → Shopify: a listing already in Shopify is reused", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("links to the same-title listing with blank SKUs instead of creating a copy", async () => {
    const { t, productId, variantIds } = await setup()
    const calls = stubShopify([listing()])
    await t.action(internal.shopifyStock.flush, {})
    expect(calls.some((c) => c.q.includes("productSet"))).toBe(false)
    const upd = calls.find((c) => c.q.includes("productVariantsBulkUpdate"))!
    expect(upd.v.id).toBe("gid://shopify/Product/ORIG")
    expect(upd.v.v).toEqual([
      { id: "gid://shopify/ProductVariant/39", inventoryItem: { sku: "BB-PCROCO-CBR-39" } },
      { id: "gid://shopify/ProductVariant/40", inventoryItem: { sku: "BB-PCROCO-CBR-40" } },
    ])
    const after = await t.run(async (ctx) => ({ p: await ctx.db.get(productId), v: await Promise.all(variantIds.map((id) => ctx.db.get(id) as Promise<any>)) }))
    expect(after.p!.handle).toBe("blackbole-patent-croco-sandal-limited-edition")
    expect(after.v.map((x) => x!.shopifyItemId)).toEqual(["gid://shopify/InventoryItem/39", "gid://shopify/InventoryItem/40"])
    const set = calls.find((c) => c.q.includes("inventorySetQuantities"))
    expect(set).toBeTruthy()
  })

  it("still creates a new listing when nothing with that name is in Shopify (archived ones ignored)", async () => {
    const { t } = await setup()
    const calls = stubShopify([listing("ARCHIVED")])
    await t.action(internal.shopifyStock.flush, {})
    expect(calls.some((c) => c.q.includes("productSet"))).toBe(true)
  })
})

describe("one-time linkListing", () => {
  it("points the sizes at the given Shopify items, sets the handle and queues a push", async () => {
    const { t, productId, variantIds } = await setup()
    stubShopify([])
    await t.run(async (ctx) => { for (const r of await ctx.db.query("shopifyDirty").collect()) await ctx.db.delete(r._id) })
    const r = await t.mutation(internal.shopifyStock.linkListing, {
      handle: "blackbole-patent-croco-sandal-limited-edition",
      links: [{ sku: "BB-PCROCO-CBR-39", itemId: "gid://shopify/InventoryItem/A" }, { sku: "bb-pcroco-cbr-40", itemId: "gid://shopify/InventoryItem/B" }],
    })
    expect(r).toEqual({ linked: 2, handleSet: true })
    const after = await t.run(async (ctx) => ({ p: await ctx.db.get(productId), v: await Promise.all(variantIds.map((id) => ctx.db.get(id) as Promise<any>)), dirty: (await ctx.db.query("shopifyDirty").collect()).length }))
    expect(after.p!.handle).toBe("blackbole-patent-croco-sandal-limited-edition")
    expect(after.v.map((x) => x!.shopifyItemId)).toEqual(["gid://shopify/InventoryItem/A", "gid://shopify/InventoryItem/B"])
    expect(after.dirty).toBe(2)
    vi.unstubAllGlobals()
  })
})

describe("CSV import keeps the Shopify handle", () => {
  it("a Shopify export row gives the new Ops product its URL handle", async () => {
    const t = convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
    const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
    const as = t.withIdentity({ subject: `${userId}|s1` })
    expect(await as.mutation(api.team.claim, { name: "Emon" })).toBe("ok")
    await as.mutation(api.catalog.importProducts, {
      rows: [{ product: "Croco", handle: "croco-sandal", sku: "C-39", title: "39", weightKg: 0.4, price: 1780, purchasePrice: 0 }],
    })
    const p = await t.run(async (ctx) => (await ctx.db.query("products").collect()).find((x) => x.name === "Croco"))
    expect(p!.handle).toBe("croco-sandal")
  })
})
