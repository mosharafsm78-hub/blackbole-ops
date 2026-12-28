import { v, ConvexError } from "convex/values"
import { query } from "./_generated/server"
import { internalMutation } from "./metaWrap"
import { mutation } from "./functions"
import { internal } from "./_generated/api"
import type { Doc, Id } from "./_generated/dataModel"
import { bumpStock, currentStaff, invoiceLabel, nextCounter, receiveAvailable, requirePerm } from "./lib"
import { COMMITTED_STATUSES } from "./rules"
import { marketingChanged } from "./marketingPush"
import { applyTestStock, fakeOf } from "./stockCheck"
import { moveOne } from "./outlets"
import { variantLabel } from "./variantLabel"
import { newestByCreated } from "./orderFind"
import { orderLinesReady, ordersOfVariant } from "./orderLines"
import { INV_META_READY, metaGone, type InvMetaVariant } from "./invMeta"
export { variantLabel }

const variantInput = v.object({
  id: v.optional(v.id("variants")),
  sku: v.string(),
  title: v.string(),
  attrs: v.optional(v.string()),
  weightKg: v.number(),
  price: v.number(),
  purchasePrice: v.number(),
  active: v.boolean(),
})

// One collator each, made once: calling localeCompare with options builds a new collator on every call, which made
// sorting ~5,300 sizes take seconds on the server. Same order as before.
const byText = new Intl.Collator()
const byNumberText = new Intl.Collator(undefined, { numeric: true })

type StockSum = { available: number; processing: number; inTransit: number; returning: number; damaged: number; fake: number }
const emptySum = (): StockSum => ({ available: 0, processing: 0, inTransit: 0, returning: 0, damaged: 0, fake: 0 })

async function stockRows(ctx: any, locationId?: Id<"locations">): Promise<Doc<"stock">[]> {
  return locationId
    ? await ctx.db.query("stock").withIndex("by_location", (q: any) => q.eq("locationId", locationId)).collect()
    : await ctx.db.query("stock").collect()
}

async function stockByVariant(ctx: any, locationId?: Id<"locations">, preloaded?: Doc<"stock">[]) {
  const rows: Doc<"stock">[] = preloaded ?? (await stockRows(ctx, locationId))
  const map = new Map<string, StockSum>()
  for (const r of rows) {
    const s = map.get(r.variantId) ?? emptySum()
    s.available += r.available
    s.processing += r.processing
    s.inTransit += r.inTransit
    s.returning += r.returning
    s.damaged += r.damaged
    s.fake += fakeOf(r) // fake pairs inside Available (not in hand)
    map.set(r.variantId, s)
  }
  return map
}

export const listProducts = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const products = await ctx.db.query("products").collect()
    const variants = await ctx.db.query("variants").collect()
    const stock = await stockByVariant(ctx)
    const byProduct = new Map<string, any[]>()
    for (const vr of variants) {
      const list = byProduct.get(vr.productId) ?? []
      list.push({ ...vr, stock: stock.get(vr._id) ?? emptySum() })
      byProduct.set(vr.productId, list)
    }
    return products
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((p) => ({ ...p, variants: (byProduct.get(p._id) ?? []).sort((a, b) => byNumberText.compare(a.title, b.title)) }))
  },
})

/** Products page, light version (Dec 2026): one row per product with only what the list shows. The full
 *  listProducts sent every product's website data too (about 6.8 MB on every open). Sizes now load when a row is
 *  opened or edited (productVariants). Same numbers as before: SKU count, price range and stock across all places. */
export const productsPage = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const products = await ctx.db.query("products").collect()
    const variants = await ctx.db.query("variants").collect()
    const stock = await stockByVariant(ctx)
    const agg = new Map<string, { n: number; skus: string[]; min: number; max: number; available: number }>()
    for (const vr of variants) {
      const a = agg.get(vr.productId) ?? { n: 0, skus: [], min: Infinity, max: -Infinity, available: 0 }
      a.n++
      a.skus.push(vr.sku)
      a.min = Math.min(a.min, vr.price)
      a.max = Math.max(a.max, vr.price)
      a.available += stock.get(vr._id)?.available ?? 0
      agg.set(vr.productId, a)
    }
    return products
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((p) => {
        const a = agg.get(p._id)
        return {
          _id: p._id, name: p.name, category: p.category, description: p.description, imageUrl: p.imageUrl, active: p.active,
          preOrder: p.preOrder, preOrderFrom: p.preOrderFrom, waVideoUrl: p.waVideoUrl, waVideos: p.waVideos,
          variantCount: a?.n ?? 0, skus: a?.skus ?? [], priceMin: a ? a.min : null, priceMax: a ? a.max : null, available: a?.available ?? 0,
        }
      })
  },
})

/** The sizes of one product with live stock (all places), for the Products page's open row and Edit form. */
export const productVariants = query({
  args: { productId: v.id("products") },
  handler: async (ctx, { productId }) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const variants = await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", productId)).collect()
    const out: { _id: Id<"variants">; sku: string; title: string; attrs?: string; weightKg: number; price: number; purchasePrice: number; active: boolean; stock: StockSum }[] = []
    for (const vr of variants) {
      const rows = await ctx.db.query("stock").withIndex("by_variant", (q) => q.eq("variantId", vr._id)).collect()
      const st = (await stockByVariant(ctx, undefined, rows)).get(vr._id) ?? emptySum()
      out.push({ _id: vr._id, sku: vr.sku, title: vr.title, attrs: vr.attrs, weightKg: vr.weightKg, price: vr.price, purchasePrice: vr.purchasePrice, active: vr.active, stock: st })
    }
    return out.sort((a, b) => byNumberText.compare(a.title, b.title))
  },
})

export const saveProduct = mutation({
  args: {
    id: v.optional(v.id("products")),
    name: v.string(),
    category: v.optional(v.string()),
    description: v.optional(v.string()),
    imageUrl: v.optional(v.string()),
    active: v.boolean(),
    preOrder: v.optional(v.boolean()),
    preOrderFrom: v.optional(v.union(v.literal("china"), v.literal("bangladesh"))),
    waVideoUrl: v.optional(v.string()),
    waVideos: v.optional(v.record(v.string(), v.string())),
    variants: v.array(variantInput),
  },
  handler: async (ctx, a) => {
    await requirePerm(ctx, "products.manage")
    if (!a.name.trim()) throw new ConvexError("Product name is required")
    if (a.variants.length === 0) throw new ConvexError("Add at least one variant (SKU)")
    const skus = a.variants.map((x) => x.sku.trim().toUpperCase())
    if (skus.some((s) => !s)) throw new ConvexError("Every variant needs a SKU")
    if (new Set(skus).size !== skus.length) throw new ConvexError("SKUs must be unique")
    for (const vr of a.variants) {
      const clash = await ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", vr.sku.trim().toUpperCase())).first()
      if (clash && clash._id !== vr.id) throw new ConvexError(`SKU ${vr.sku} is already used by another product`)
    }
    const data = { name: a.name.trim(), category: a.category, description: a.description, imageUrl: a.imageUrl, active: a.active, preOrder: a.preOrder || undefined, preOrderFrom: a.preOrderFrom,
      ...(a.waVideoUrl !== undefined ? { waVideoUrl: a.waVideoUrl.trim() || undefined } : {}),
      ...(a.waVideos !== undefined ? { waVideos: (() => { const m = Object.fromEntries(Object.entries(a.waVideos!).map(([k, u]) => [k.trim(), u.trim()]).filter(([k, u]) => k && /^https:\/\//.test(u))); return Object.keys(m).length ? m : undefined })() } : {}) } // only when the form sent it (other callers must not clear it)
    let productId = a.id
    if (productId) await ctx.db.patch(productId, data)
    else productId = await ctx.db.insert("products", { ...data, createdAt: Date.now() })

    // A SKU renamed here used to only ever change Ops' own record — Shopify kept showing the old SKU forever.
    // Collect renames on variants already linked to Shopify (shopifyItemId cached) and push them after saving.
    const renames: { itemId: string; sku: string }[] = []
    for (const vr of a.variants) {
      const sku = vr.sku.trim().toUpperCase()
      const row = {
        productId, sku, title: vr.title.trim() || "Default",
        attrs: vr.attrs, weightKg: vr.weightKg, price: vr.price, purchasePrice: vr.purchasePrice, active: vr.active,
      }
      if (vr.id) {
        const before = await ctx.db.get(vr.id)
        if (before && before.sku !== sku && before.shopifyItemId) renames.push({ itemId: before.shopifyItemId, sku })
        await ctx.db.patch(vr.id, row)
      } else await ctx.db.insert("variants", row)
    }
    if (renames.length) await ctx.scheduler.runAfter(0, internal.shopifyStock.pushSkuRename, { list: renames })
    await marketingChanged(ctx, { productId })
    return productId
  },
})

/** Bulk import rows (from our CSV template or a Shopify product export). Groups by product name. */
export const importProducts = mutation({
  args: {
    locationId: v.optional(v.id("locations")),
    rows: v.array(
      v.object({
        product: v.string(),
        handle: v.optional(v.string()),
        category: v.optional(v.string()),
        imageUrl: v.optional(v.string()),
        sku: v.string(),
        title: v.string(),
        weightKg: v.number(),
        price: v.number(),
        purchasePrice: v.number(),
        stock: v.optional(v.number()),
      }),
    ),
  },
  handler: async (ctx, { rows, locationId }) => {
    const me = await requirePerm(ctx, "products.manage")
    let created = 0, updated = 0, skipped = 0
    const productIds = new Map<string, Id<"products">>()
    // A Shopify export carries each product's URL handle. Keeping it on the Ops product means the Shopify sync finds
    // that same listing (even when its sizes have no SKU in Shopify) instead of creating a second copy.
    const giveHandle = async (pid: Id<"products">, handle?: string) => {
      const h = handle?.trim()
      if (!h) return
      const p = await ctx.db.get(pid)
      if (!p || p.handle) return
      const taken = await ctx.db.query("products").withIndex("by_handle", (q) => q.eq("handle", h)).first()
      if (taken && !taken.deletedAt) return
      await ctx.db.patch(pid, { handle: h })
    }
    for (const r of rows) {
      const sku = r.sku.trim().toUpperCase()
      if (!sku || !r.product.trim()) { skipped++; continue }
      const existing = await ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", sku)).first()
      if (existing) {
        await ctx.db.patch(existing._id, { price: r.price, purchasePrice: r.purchasePrice || existing.purchasePrice, weightKg: r.weightKg || existing.weightKg })
        await giveHandle(existing.productId, r.handle)
        updated++
        continue
      }
      let pid = productIds.get(r.product)
      if (!pid) {
        const byHandle = r.handle?.trim() ? await ctx.db.query("products").withIndex("by_handle", (q) => q.eq("handle", r.handle!.trim())).first() : null
        const found = byHandle && !byHandle.deletedAt ? byHandle : (await ctx.db.query("products").withSearchIndex("search_name", (q) => q.search("name", r.product)).take(5))
          .find((p) => p.name === r.product)
        pid = found?._id ?? (await ctx.db.insert("products", {
          name: r.product, category: r.category, imageUrl: r.imageUrl, active: true, createdAt: Date.now(),
        }))
        await giveHandle(pid, r.handle)
        productIds.set(r.product, pid)
      }
      const variantId = await ctx.db.insert("variants", {
        productId: pid, sku, title: r.title || "Default", weightKg: r.weightKg, price: r.price, purchasePrice: r.purchasePrice, active: true,
      })
      if (locationId && r.stock && r.stock > 0) {
        await bumpStock(ctx, { variantId, locationId, bucket: "available", change: r.stock, reason: "Opening stock (import)", byName: me.staff.name })
      }
      created++
    }
    if (created || updated) await marketingChanged(ctx, { all: true })
    return { created, updated, skipped }
  },
})

/** Variant search for the create-order screen and stock-in. */
/** All active sizes of one product (used to drop a freshly created product into a purchase). */
export const productSizes = query({
  args: { productId: v.id("products") },
  handler: async (ctx, { productId }) => {
    if (!(await currentStaff(ctx))) return []
    const p = await ctx.db.get(productId)
    if (!p) return []
    const vs = await ctx.db.query("variants").withIndex("by_product", (x) => x.eq("productId", productId)).collect()
    return vs.filter((x) => x.active).sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }))
      .map((x) => ({ _id: x._id, sku: x.sku, title: x.title, purchasePrice: x.purchasePrice, productName: p.name }))
  },
})

/** Variant name with every option (e.g. "Khaki Green / 39"): some products keep only the size in the title and the color in the website options. */

export const searchVariants = query({
  args: { q: v.string(), locationId: v.optional(v.id("locations")) },
  handler: async (ctx, { q, locationId }) => {
    const s = await currentStaff(ctx)
    if (!s) return []
    // "BlackBole" is on every product but not always in the Ops name (e.g. "Brinkley Breeze Sandal for Men New"): leave it out of the search
    const term = q.trim().toLowerCase().split(/\s+/).filter((w) => w !== "blackbole").join(" ")
    // Read only what can match (was: every product, variant and stock row on each keystroke)
    let variants: Doc<"variants">[] = []
    if (!term) variants = await ctx.db.query("variants").take(120)
    else {
      const up = term.toUpperCase()
      const bySku = await ctx.db.query("variants").withIndex("by_sku", (x) => x.gte("sku", up).lt("sku", up + "\uffff")).take(60)
      const words = term.split(/\s+/).filter(Boolean)
      const hits = await ctx.db.query("products").withSearchIndex("search_name", (x) => x.search("name", term)).take(15)
      const byName: Doc<"variants">[] = []
      for (const p of hits) {
        for (const vr of await ctx.db.query("variants").withIndex("by_product", (x) => x.eq("productId", p._id)).take(40)) {
          const text = `${p.name} ${vr.title} ${vr.sku}`.toLowerCase()
          if (words.every((w) => text.includes(w))) byName.push(vr)
        }
      }
      const seen = new Set<string>()
      variants = [...bySku, ...byName].filter((x) => (seen.has(x._id) ? false : (seen.add(x._id), true)))
      // SKU typed from the middle (e.g. "RCS-BR"): fall back to a full scan only when nothing else matched
      if (!variants.length) variants = (await ctx.db.query("variants").collect()).filter((vr) => vr.sku.toLowerCase().includes(term))
    }
    const pmap = new Map<string, Doc<"products"> | null>()
    for (const vr of variants) if (!pmap.has(vr.productId)) pmap.set(vr.productId, await ctx.db.get(vr.productId))
    const picked = variants.filter((vr) => vr.active && pmap.get(vr.productId)?.active !== false).slice(0, 40)
    const stock = new Map<string, StockSum>()
    for (const vr of picked) {
      const rows = locationId
        ? await ctx.db.query("stock").withIndex("by_variant_location", (x) => x.eq("variantId", vr._id).eq("locationId", locationId)).collect()
        : await ctx.db.query("stock").withIndex("by_variant_location", (x) => x.eq("variantId", vr._id)).collect()
      const s = emptySum()
      for (const r of rows) s.available += r.available
      stock.set(vr._id, s)
    }
    return picked
      .map((vr) => {
        const p = pmap.get(vr.productId)
        return {
          _id: vr._id, productId: vr.productId, sku: vr.sku, title: variantLabel(vr), attrs: vr.attrs, price: vr.price, purchasePrice: vr.purchasePrice,
          weightKg: vr.weightKg, productName: p?.name ?? "", imageUrl: ((vr.web?.image as string | undefined) || vr.imageUrl || p?.imageUrl) as string | undefined,
          available: stock.get(vr._id)?.available ?? 0,
        }
      })
  },
})

export const inventory = query({
  // q / only / limit (Dec 2026): the page used to download all ~5,300 sizes (2.3 MB) on every open and filter in the
  // browser. Search and the Low/Shortage filters now run here and only the rows on screen are sent. Without them
  // every row comes back, as before. Totals always cover every row, whatever is filtered.
  args: {
    locationId: v.optional(v.id("locations")),
    q: v.optional(v.string()),
    only: v.optional(v.union(v.literal("all"), v.literal("low"), v.literal("short"))),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, { locationId, q, only, limit }) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    // Products, sizes and stock: from the small summary rows (convex/invMeta.ts) once they're filled, otherwise
    // straight from the tables. Both give exactly the same page; the summary skips the big website data and the
    // ~40,000 stock rows, which every viewer re-read on every stock change.
    const variants: { _id: Id<"variants">; productId: Id<"products">; sku: string; label: string; price: number; purchasePrice: number; active: boolean }[] = []
    const pmap = new Map<string, { name: string; gone: boolean }>()
    type StockLine = { variantId: string; locationId: string; available: number; processing: number; inTransit: number; returning: number; damaged: number }
    let stock: Map<string, StockSum>
    let srows: StockLine[] // used for the warehouse badges
    const ready = await ctx.db.query("cache").withIndex("by_key", (q) => q.eq("key", INV_META_READY)).unique()
    if (ready) {
      const metas = await ctx.db.query("invMeta").collect()
      const all: (InvMetaVariant & { productId: Id<"products"> })[] = []
      for (const m of metas) {
        pmap.set(m.productId, { name: m.name, gone: m.gone })
        for (const x of m.v) all.push({ ...x, productId: m.productId })
      }
      all.sort((a, b) => a.ct - b.ct) // table order, so equal names keep the same order as before
      stock = new Map()
      srows = []
      for (const x of all) {
        variants.push({ _id: x.id, productId: x.productId, sku: x.sku, label: x.label, price: x.price, purchasePrice: x.cost, active: x.active })
        for (const st of x.s ?? []) {
          if (locationId && st.l !== locationId) continue
          const sum = stock.get(x.id) ?? emptySum()
          sum.available += st.a; sum.processing += st.p; sum.inTransit += st.t; sum.returning += st.r; sum.damaged += st.d; sum.fake += st.f
          stock.set(x.id, sum)
          srows.push({ variantId: x.id, locationId: st.l, available: st.a, processing: st.p, inTransit: st.t, returning: st.r, damaged: st.d })
        }
      }
    } else {
      for (const p of await ctx.db.query("products").collect()) pmap.set(p._id, { name: p.name, gone: metaGone(p) })
      for (const vr of await ctx.db.query("variants").collect()) variants.push({ _id: vr._id, productId: vr.productId, sku: vr.sku, label: variantLabel(vr), price: vr.price, purchasePrice: vr.purchasePrice, active: vr.active })
      const rows = await stockRows(ctx, locationId) // read once, used for both the sums and the warehouse badges
      stock = await stockByVariant(ctx, locationId, rows)
      srows = rows
    }
    // which warehouses hold this product (any stock in any bucket), with their available count
    const locName = new Map((await ctx.db.query("locations").collect()).map((l) => [l._id as string, l.name]))
    const whOf = new Map<string, { name: string; available: number }[]>()
    for (const r of srows) {
      if (!r.available && !r.processing && !r.inTransit && !r.returning && !r.damaged) continue
      const list = whOf.get(r.variantId) ?? []
      list.push({ name: locName.get(r.locationId) ?? "Warehouse", available: r.available })
      whOf.set(r.variantId, list)
    }
    // Retired sizes (deleted, switched off, or an old "-DELETED" SKU) and sizes of deleted products are not listed
    // any more — unless some stock is still sitting on them, which must never be hidden.
    const retired = (vr: (typeof variants)[number]) => {
      const p = pmap.get(vr.productId)
      return !vr.active || /-DELETED$/i.test(vr.sku) || !p || p.gone
    }
    let costValue = 0
    const rows = variants.filter((vr) => {
      if (!retired(vr)) return true
      const st = stock.get(vr._id) ?? emptySum()
      return !!(st.available || st.processing || st.inTransit || st.returning || st.damaged)
    }).map((vr) => {
      const st = stock.get(vr._id) ?? emptySum()
      const p = pmap.get(vr.productId)
      costValue += Math.max(0, st.available * vr.purchasePrice)
      return {
        wh: (whOf.get(vr._id) ?? []).sort((a, b) => byText.compare(a.name, b.name)),
        _id: vr._id, sku: vr.sku, title: vr.label, productName: p?.name ?? "", ...st,
        stockValue: st.available * vr.price,
      }
    })
    const totals = rows.reduce(
      (t, r) => ({
        ...t,
        available: t.available + Math.max(0, r.available),
        shortage: t.shortage + (r.available < 0 ? -r.available : 0),
        processing: t.processing + r.processing,
        inTransit: t.inTransit + r.inTransit,
        returning: t.returning + r.returning,
        damaged: t.damaged + r.damaged,
        stockValue: t.stockValue + Math.max(0, r.stockValue),
      }),
      { available: 0, shortage: 0, processing: 0, inTransit: 0, returning: 0, damaged: 0, stockValue: 0, costValue },
    )
    rows.sort((a, b) => byText.compare(a.productName, b.productName) || byNumberText.compare(a.title, b.title))
    const t = (q ?? "").trim().toLowerCase()
    const filtered = rows
      .filter((r) => !t || r.sku.toLowerCase().includes(t) || `${r.productName} ${r.title}`.toLowerCase().includes(t))
      .filter((r) => !only || only === "all" || (only === "low" ? r.available >= 0 && r.available <= 2 : r.available < 0))
    return { rows: limit === undefined ? filtered : filtered.slice(0, Math.max(0, Math.floor(limit))), count: filtered.length, totals }
  },
})

export const receiveStock = mutation({
  args: {
    locationId: v.id("locations"),
    supplier: v.optional(v.string()),
    note: v.optional(v.string()),
    updateCost: v.boolean(),
    items: v.array(v.object({ variantId: v.id("variants"), qty: v.number(), unitCost: v.number() })),
    // After receiving into `locationId`, send some pairs on to other places (e.g. outlets): the rest stays for online.
    splits: v.optional(v.array(v.object({ variantId: v.id("variants"), locationId: v.id("locations"), qty: v.number() }))),
  },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "inventory.receive")
    const items = a.items.filter((i) => i.qty > 0)
    for (const s of a.splits ?? []) {
      const got = items.filter((i) => i.variantId === s.variantId).reduce((n, i) => n + i.qty, 0)
      const planned = (a.splits ?? []).filter((x) => x.variantId === s.variantId).reduce((n, x) => n + x.qty, 0)
      if (!Number.isInteger(s.qty) || s.qty < 0 || planned > got) throw new ConvexError("The pairs sent to outlets can't be more than the pairs received")
    }
    if (items.length === 0) throw new ConvexError("Add at least one item with a quantity")
    const code = await nextCounter(ctx, "receipt", 1)
    const full: { variantId: Id<"variants">; sku: string; name: string; qty: number; unitCost: number }[] = []
    for (const i of items) {
      const vr = await ctx.db.get(i.variantId)
      if (!vr) continue
      const p = await ctx.db.get(vr.productId)
      full.push({ variantId: i.variantId, sku: vr.sku, name: `${p?.name ?? ""} - ${vr.title}`, qty: i.qty, unitCost: i.unitCost })
    }
    const receiptId = await ctx.db.insert("receipts", {
      code, locationId: a.locationId, supplier: a.supplier, note: a.note, items: full,
      totalQty: full.reduce((s, i) => s + i.qty, 0),
      totalCost: full.reduce((s, i) => s + i.qty * i.unitCost, 0),
      byName: me.staff.name, at: Date.now(),
    })
    for (const i of full) {
      await receiveAvailable(ctx, { variantId: i.variantId, locationId: a.locationId, qty: i.qty, reason: `Stock in GRN-${code}`, byName: me.staff.name, receiptId })
      if (a.updateCost && i.unitCost > 0) await ctx.db.patch(i.variantId, { purchasePrice: i.unitCost })
    }
    for (const s of (a.splits ?? []).filter((x) => x.qty > 0 && x.locationId !== a.locationId)) {
      await moveOne(ctx, { variantId: s.variantId, fromId: a.locationId, toId: s.locationId, qty: s.qty, note: `GRN-${code} split` }, me.staff.name)
    }
    return code
  },
})

export const adjustStock = mutation({
  args: {
    variantId: v.id("variants"),
    locationId: v.id("locations"),
    bucket: v.union(v.literal("available"), v.literal("damaged")),
    change: v.number(),
    note: v.string(),
  },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "inventory.adjust")
    if (!a.note.trim()) throw new ConvexError("Write a reason for the adjustment")
    // Taking pairs off: real pairs go first; anything beyond them was fake (test) stock, so the fake count drops too.
    // Without this the fake count stayed and the next received purchase was swallowed by it (PO-0020 Sidmouth, 7 Dec 2026).
    if (a.bucket === "available" && a.change < 0) {
      const row = await ctx.db.query("stock").withIndex("by_variant_location", (q) => q.eq("variantId", a.variantId).eq("locationId", a.locationId)).unique()
      if (row) {
        const fake = fakeOf(row), real = row.available - fake, virt = Math.max(0, row.virtual ?? 0)
        const over = Math.min(virt, Math.max(0, -a.change - real))
        if (over > 0) {
          await ctx.db.patch(row._id, { virtual: virt - over })
          await ctx.db.insert("stockLogs", { variantId: a.variantId, locationId: a.locationId, bucket: "virtual", change: -over, reason: "Manual adjustment", note: `${over} fake pair${over === 1 ? "" : "s"} removed`, byName: me.staff.name, at: Date.now() })
        }
      }
    }
    await bumpStock(ctx, { variantId: a.variantId, locationId: a.locationId, bucket: a.bucket, change: a.change, reason: "Manual adjustment", note: a.note, byName: me.staff.name })
  },
})

export const listReceipts = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const locs = await ctx.db.query("locations").collect()
    const rows = await ctx.db.query("receipts").withIndex("by_at").order("desc").take(100)
    return rows.map((r) => ({ ...r, locationName: locs.find((l) => l._id === r.locationId)?.name ?? "" }))
  },
})

export const stockLogs = query({
  args: { variantId: v.optional(v.id("variants")), locationId: v.optional(v.id("locations")) },
  handler: async (ctx, { variantId, locationId }) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const rows = variantId
      ? (await ctx.db.query("stockLogs").withIndex("by_variant", (q) => q.eq("variantId", variantId)).order("desc").take(400)).filter((r) => !locationId || r.locationId === locationId).slice(0, 200)
      : locationId
        ? await ctx.db.query("stockLogs").withIndex("by_location", (q) => q.eq("locationId", locationId)).order("desc").take(200)
        : await ctx.db.query("stockLogs").withIndex("by_at").order("desc").take(200)
    const locs = await ctx.db.query("locations").collect()
    const skuOf = new Map<string, string>() // many movements share a size: read each size once
    for (const r of rows) if (!skuOf.has(r.variantId)) skuOf.set(r.variantId, (await ctx.db.get(r.variantId))?.sku ?? "")
    return rows.map((r) => ({ ...r, sku: skuOf.get(r.variantId) ?? "", locationName: locs.find((l) => l._id === r.locationId)?.name ?? "" }))
  },
})

/** Internal product page (Nuport-style): one product with its size variants, live stock per size, and the
 *  bulleted features. Read-only. Powers the Order View line-item link so a CX agent can check stock and
 *  product details without leaving Ops. Additive — reads existing tables only, changes nothing.
 *
 *  Accepts any of: a product id, a variant id, or an SKU. Older order line items often carry only a SKU
 *  (no variantId), so the SKU path keeps those links working instead of falling back to the catalog. */
export const productDetail = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const product = await findProduct(ctx, id)
    if (!product) return null
    const productId = product._id
    const variants = await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", productId)).collect()
    const stock = await stockByVariant(ctx)
    const locations = await ctx.db.query("locations").collect()
    const locById = new Map(locations.map((l) => [l._id as string, l]))
    // Every ACTIVE warehouse is listed for every size, even when it has no stock row for that size — a row
    // that is simply absent would otherwise look like "we don't know", when the truth is 0. Default warehouse
    // first, then alphabetical, so the table reads the same on every product page.
    const activeLocs = locations
      .filter((l) => l.active)
      .sort((a, b) => Number(!!b.isDefault) - Number(!!a.isDefault) || a.name.localeCompare(b.name))
    const variantIds = new Set(variants.map((v) => v._id as string))
    // Older line items carry only a SKU — map it back to the variant so their units still land on the right size.
    const variantBySku = new Map(variants.map((v) => [v.sku.trim().toUpperCase(), v._id as string]))

    // Committed = units on orders that have not shipped yet, per variant AND per warehouse. Read from live
    // orders rather than the `stock.processing` bucket: Pending and On Hold sit in `available` (STATUS_BUCKET),
    // so the bucket alone would miss every unapproved order. Mirrors inventoryReport.summary so the two pages
    // always agree on the same number.
    const committedByVariant = new Map<string, number>()
    const committedByLoc = new Map<string, Map<string, number>>() // variantId -> locationId -> qty
    for (const status of COMMITTED_STATUSES) {
      const rows = await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", status)).collect()
      for (const o of rows) {
        if (o.deletedAt) continue
        for (const i of o.items) {
          const vid = i.variantId ? (i.variantId as string) : variantBySku.get((i.sku ?? "").trim().toUpperCase())
          if (!vid || !variantIds.has(vid)) continue
          committedByVariant.set(vid, (committedByVariant.get(vid) ?? 0) + i.qty)
          const perLoc = committedByLoc.get(vid) ?? new Map<string, number>()
          const lid = o.locationId as string
          perLoc.set(lid, (perLoc.get(lid) ?? 0) + i.qty)
          committedByLoc.set(vid, perLoc)
        }
      }
    }

    type Wh = { locationId: string; locationName: string; available: number; committed: number; inTransit: number; returning: number; active: boolean; isDefault: boolean }
    const byVariant = new Map<string, Map<string, Wh>>()
    const seed = (variantId: string) => {
      let m = byVariant.get(variantId)
      if (!m) {
        m = new Map()
        for (const l of activeLocs) {
          m.set(l._id as string, { locationId: l._id as string, locationName: l.name, available: 0, committed: 0, inTransit: 0, returning: 0, active: true, isDefault: !!l.isDefault })
        }
        byVariant.set(variantId, m)
      }
      return m
    }
    // Seed every size up front, so a size with no stock rows at all still lists each active warehouse at 0
    // (rather than rendering as "no warehouse rows", which reads as "unknown").
    for (const v of variants) seed(v._id as string)
    for (const r of await ctx.db.query("stock").collect()) {
      if (!variantIds.has(r.variantId as string)) continue
      const loc = locById.get(r.locationId as string)
      const m = seed(r.variantId as string)
      const row = m.get(r.locationId as string)
      if (row) {
        row.available = r.available
        row.inTransit = r.inTransit
        row.returning = r.returning
      } else {
        // Stock sitting in a warehouse that has since been deactivated — keep it visible (flagged) rather
        // than silently dropping real inventory off the page.
        m.set(r.locationId as string, {
          locationId: r.locationId as string, locationName: loc?.name ?? "Warehouse",
          available: r.available, committed: 0, inTransit: r.inTransit, returning: r.returning,
          active: false, isDefault: !!loc?.isDefault,
        })
      }
    }
    // Committed units can sit at a warehouse that has no stock row at all (nothing ever received there), so
    // add those rows too — otherwise the table would not add up to the Committed card above it.
    for (const [vid, perLoc] of committedByLoc) {
      const m = seed(vid)
      for (const [lid, qty] of perLoc) {
        const row = m.get(lid)
        if (row) { row.committed = qty; continue }
        const loc = locById.get(lid)
        m.set(lid, {
          locationId: lid, locationName: loc?.name ?? "Warehouse",
          available: 0, committed: qty, inTransit: 0, returning: 0,
          active: !!loc?.active, isDefault: !!loc?.isDefault,
        })
      }
    }
    return {
      _id: product._id,
      name: product.name,
      category: product.category ?? "",
      description: product.description ?? "",
      imageUrl: product.imageUrl,
      active: product.active,
      features: product.features ?? [],
      variants: variants
        .map((vr) => ({ vr, label: variantLabel(vr) }))
        .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
        .map(({ vr, label }) => {
          const sum = stock.get(vr._id) ?? emptySum()
          return {
            _id: vr._id,
            sku: vr.sku,
            title: label,
            imageUrl: ((vr.web?.image as string | undefined) || vr.imageUrl || undefined) as string | undefined,
            attrs: vr.attrs,
            price: vr.price,
            purchasePrice: vr.purchasePrice,
            active: vr.active,
            stock: sum,
            // The four headline metrics, in the order the Operations Director specified. `returning` is the
            // stock bucket fed by `pending_returned` only — already-`returned` units have rolled back into
            // `available`, so they are never counted twice.
            metrics: {
              available: sum.available,
              committed: committedByVariant.get(vr._id as string) ?? 0,
              inTransit: sum.inTransit,
              returning: sum.returning,
            },
            warehouses: [...(byVariant.get(vr._id as string)?.values() ?? [])]
              .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || Number(b.active) - Number(a.active) || a.locationName.localeCompare(b.locationName)),
          }
        }),
    }
  },
})

/** Resolve a free-form string to a product: product id first, then variant id, then SKU.
 *
 *  A cast id is not a table check — Convex can hand back a document from ANY table for a given id, so each
 *  result is validated by SHAPE (a product has `name`; a variant has `productId`) instead of trusting the
 *  generic. Without this, a variant id resolved "successfully" to a variant row and the page rendered a
 *  nameless product. A malformed id makes db.get throw, so each lookup is guarded. */
async function findProduct(ctx: any, id: string): Promise<Doc<"products"> | null> {
  const raw = (id ?? "").trim()
  if (!raw) return null
  const isProduct = (d: any): Doc<"products"> | null =>
    d && typeof d.name === "string" && d.productId === undefined ? d : null
  const isVariant = (d: any): Doc<"variants"> | null =>
    d && d.productId !== undefined && typeof d.sku === "string" ? d : null

  let doc: any = null
  try { doc = await ctx.db.get(raw as any) } catch { doc = null }
  const direct = isProduct(doc)
  if (direct) return direct
  const vr = isVariant(doc)
  if (vr) {
    const owner: Doc<"products"> | null = await ctx.db.get(vr.productId)
    return isProduct(owner)
  }
  // Older line items only carry the SKU — look the variant up by SKU and hop to its product.
  const bySku = await ctx.db.query("variants").withIndex("by_sku", (q: any) => q.eq("sku", raw)).first()
  if (bySku) {
    const owner: Doc<"products"> | null = await ctx.db.get(bySku.productId)
    return isProduct(owner)
  }
  return null
}

/** Link target for an order line item. Resolves in priority order — explicit productId, then the line's
 *  variantId, then the SKU — and returns both the id to put in `/products/$productId` and which rule won,
 *  so the UI can open the exact size and tests can prove the fallback. One batched call per Order View,
 *  never one per row. Read-only. */
export const resolveProductLinks = query({
  args: {
    items: v.array(v.object({
      productId: v.optional(v.string()),
      variantId: v.optional(v.string()),
      sku: v.optional(v.string()),
    })),
  },
  handler: async (ctx, { items }) => {
    const s = await currentStaff(ctx)
    if (!s) return items.map(() => null)
    // Look up only what the page needs (a handful of rows) instead of reading the whole products and variants
    // tables on every Order View — that full scan was one of the biggest database readers.
    const productIds = new Set<string>()
    const variantIds = new Map<string, Doc<"variants">>()
    const bySku = new Map<string, Doc<"variants">>()
    for (const item of items) {
      const pid = item.productId?.trim()
      if (pid) {
        const id = ctx.db.normalizeId("products", pid)
        if (id && !productIds.has(pid) && (await ctx.db.get(id))) productIds.add(pid)
      }
      const vid = item.variantId?.trim()
      if (vid && !variantIds.has(vid)) {
        const id = ctx.db.normalizeId("variants", vid)
        const vr = id ? await ctx.db.get(id) : null
        if (vr) variantIds.set(vid, vr)
      }
      const sku = item.sku?.trim()
      if (sku && !bySku.has(sku.toLowerCase())) {
        for (const candidate of new Set([sku, sku.toUpperCase(), sku.toLowerCase()])) {
          const vr = await ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", candidate)).first()
          if (vr) { bySku.set(sku.toLowerCase(), vr); break }
        }
      }
    }
    const products = { has: (id: string) => productIds.has(id) }
    const variants = { has: (id: string) => variantIds.has(id) }

    return items.map((item) => {
      const pid = item.productId?.trim()
      if (pid && products.has(pid)) return { id: pid, via: "productId" as const }
      const vid = item.variantId?.trim()
      if (vid && variants.has(vid)) return { id: vid, via: "variantId" as const }
      const sku = item.sku?.trim().toLowerCase()
      if (sku) {
        const vr = bySku.get(sku)
        if (vr) return { id: vr._id as string, via: "sku" as const }
      }
      return null
    })
  },
})

/** Save the bulleted features shown on the internal product page. Additive field only — never touches
 *  variants, prices or stock, so live operational data is unaffected. */
export const saveProductFeatures = mutation({
  args: { productId: v.id("products"), features: v.array(v.string()) },
  handler: async (ctx, { productId, features }) => {
    await requirePerm(ctx, "products.manage")
    const product = await ctx.db.get(productId)
    if (!product) throw new ConvexError("Product not found")
    const clean = features.map((f) => f.trim()).filter(Boolean)
    await ctx.db.patch(productId, { features: clean.length ? clean : undefined })
    return productId
  },
})

/** Orders that contain one size of a product — customer, date, status — newest first, for the product page. Called
 *  once per size (not live). Every order of the size, however old (up to 200 on screen), from the orders-of-one-size
 *  rows (convex/orderLines.ts); until those are filled, the newest 500 orders as before. */
export const recentOrdersForVariant = query({
  args: { variantId: v.id("variants") },
  handler: async (ctx, { variantId }) => {
    const s = await currentStaff(ctx)
    if (!s) return []
    const variant = await ctx.db.get(variantId)
    if (!variant) return []
    const sku = variant.sku.trim().toUpperCase()
    const out: { _id: Id<"orders">; invoice: string; customerName: string; phone: string; createdAt: number; status: string; qty: number; source: string }[] = []
    const row = (o: Doc<"orders">, qty: number) => ({ _id: o._id, invoice: invoiceLabel(o), customerName: o.customerName, phone: o.phone, createdAt: o.createdAt, status: o.status, qty, source: o.source })
    if (await orderLinesReady(ctx)) {
      const { rows } = await ordersOfVariant(ctx, variantId, sku, RECENT_ORDERS_MAX)
      const docs = await Promise.all(rows.map((r) => ctx.db.get(r.orderId)))
      docs.forEach((o, i) => { if (o && !o.deletedAt) out.push(row(o, rows[i].qty)) })
      return out
    }
    // newest 500 orders (~2 weeks): reading 1500 full orders took up to 30 s on the single-CPU server
    for (const o of await newestByCreated(ctx, "orders", 500)) {
      if (o.deletedAt) continue
      let qty = 0
      for (const i of o.items) if ((i.variantId as string | undefined) === (variantId as string) || (!i.variantId && (i.sku ?? "").trim().toUpperCase() === sku)) qty += i.qty
      if (!qty) continue
      out.push(row(o, qty))
      if (out.length >= 20) break
    }
    return out
  },
})
const RECENT_ORDERS_MAX = 200

/** One-time: a product's colour was named wrongly. Swaps the colour word in the product name and its variants' title / attrs. */
export const renameColour = internalMutation({
  args: { productMatch: v.string(), from: v.string(), to: v.string() },
  handler: async (ctx, a) => {
    const swap = (t?: string) => (t && t.includes(a.from) ? t.split(a.from).join(a.to) : t)
    const want = a.productMatch.trim().toLowerCase()
    let products = 0, variants = 0
    for (const p of await ctx.db.query("products").collect()) {
      if (p.deletedAt || !p.name.toLowerCase().includes(want)) continue
      const name = swap(p.name)!
      if (name !== p.name) { await ctx.db.patch(p._id, { name }); products++ }
      for (const vr of await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", p._id)).collect()) {
        const title = swap(vr.title)!, attrs = swap(vr.attrs)
        if (title !== vr.title || attrs !== vr.attrs) { await ctx.db.patch(vr._id, { title, attrs }); variants++ }
      }
      await marketingChanged(ctx, { productId: p._id })
    }
    return { products, variants }
  },
})

/** One-time: a colour was renamed on Shopify (same SKUs). Renames it on the product (name, website title, options) and its variants,
 *  then walks the orders in small batches (renameColourInOrders). Reads only the SKUs it needs, so it never hits Convex's read limit. */
export const renameColourBySku = internalMutation({
  args: { skuPrefix: v.string(), from: v.string(), to: v.string() },
  handler: async (ctx, a) => {
    const pre = a.skuPrefix.trim().toUpperCase()
    const swap = (t?: string) => (t && t.includes(a.from) ? t.split(a.from).join(a.to) : t)
    const productIds = new Set<Id<"products">>()
    let variants = 0
    for (const vr of await ctx.db.query("variants").withIndex("by_sku", (q) => q.gte("sku", pre).lt("sku", pre + "~")).collect()) {
      productIds.add(vr.productId)
      const title = swap(vr.title)!, attrs = swap(vr.attrs)
      const web = vr.web ? { ...vr.web, options: Object.fromEntries(Object.entries(vr.web.options ?? {}).map(([k, val]) => [k, swap(String(val))])) } : undefined
      if (title !== vr.title || attrs !== vr.attrs || web) { await ctx.db.patch(vr._id, { title, attrs, ...(web ? { web } : {}) }); variants++ }
    }
    for (const id of productIds) {
      const p = await ctx.db.get(id)
      if (!p) continue
      const name = swap(p.name)!
      await ctx.db.patch(id, { name, ...(p.web ? { web: { ...p.web, title: swap(p.web.title) ?? p.web.title } } : {}) })
      await marketingChanged(ctx, { productId: id })
    }
    await ctx.scheduler.runAfter(0, internal.catalog.renameColourInOrders, { skuPrefix: pre, from: a.from, to: a.to })
    return { products: productIds.size, variants }
  },
})

/** One-time: Shopify changed a product's URL handle (same SKUs). Gives the Ops product the same handle so links to the
 *  new address find it. Does nothing if another live product already uses that handle. */
export const setHandleBySku = internalMutation({
  args: { sku: v.string(), handle: v.string() },
  handler: async (ctx, a) => {
    const vr = await ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", a.sku.trim().toUpperCase())).first()
    const p = vr ? await ctx.db.get(vr.productId) : null
    if (!p || p.deletedAt) return { done: false, why: "product not found" }
    if (p.handle === a.handle) return { done: true, why: "already set" }
    const taken = await ctx.db.query("products").withIndex("by_handle", (q) => q.eq("handle", a.handle)).first()
    if (taken && taken._id !== p._id && !taken.deletedAt) return { done: false, why: "handle used by another product" }
    await ctx.db.patch(p._id, { handle: a.handle })
    await marketingChanged(ctx, { productId: p._id })
    return { done: true, from: p.handle ?? null }
  },
})

/** Sets the purchase price (product cost per pair) of every size whose SKU starts with `skuPrefix`. Used when the
 *  owner gives the real cost from his own records (Fly-Knit, 26 Dec: ৳3,72,300 + ৳4,700 freight for 1,020 pairs). */
export const setPurchasePriceBySku = internalMutation({
  args: { skuPrefix: v.string(), price: v.number() },
  handler: async (ctx, a) => {
    const pre = a.skuPrefix.trim().toUpperCase()
    if (!(a.price > 0)) throw new ConvexError("Price must be above 0")
    const out: { sku: string; from: number }[] = []
    for (const vr of await ctx.db.query("variants").withIndex("by_sku", (q) => q.gte("sku", pre).lt("sku", pre + "\uffff")).collect()) {
      if (vr.purchasePrice === a.price) continue
      out.push({ sku: vr.sku, from: vr.purchasePrice })
      await ctx.db.patch(vr._id, { purchasePrice: a.price })
    }
    return { changed: out }
  },
})

/** Walks every order (newest first, 100 at a time) and renames the colour on the lines whose SKU starts with `skuPrefix`. */
export const renameColourInOrders = internalMutation({
  args: { skuPrefix: v.string(), from: v.string(), to: v.string(), cursor: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const pre = a.skuPrefix.toUpperCase()
    const swap = (t?: string) => (t && t.includes(a.from) ? t.split(a.from).join(a.to) : t)
    const page = await ctx.db.query("orders").withIndex("by_created").order("desc").paginate({ numItems: 100, cursor: a.cursor ?? null })
    let changed = 0
    for (const o of page.page) {
      if (!o.items.some((i) => i.sku.toUpperCase().startsWith(pre))) continue
      const items = o.items.map((i) => (i.sku.toUpperCase().startsWith(pre) ? { ...i, name: swap(i.name)!, attrs: swap(i.attrs) } : i))
      await ctx.db.patch(o._id, { items }); changed++
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.catalog.renameColourInOrders, { ...a, cursor: page.continueCursor })
    return { changed, done: page.isDone }
  },
})

/** One-time: a new colour of an existing product. Copies the sibling's sizes, prices, cost, weight and website fields, swaps the colour
 *  word and SKU code, and adds fake (not-in-hand) pairs in every size. Safe to re-run: does nothing if the new product already exists. */
export const cloneColour = internalMutation({
  args: { productMatch: v.string(), from: v.string(), to: v.string(), fromCode: v.string(), toCode: v.string(), handle: v.string(), html: v.string(), imageUrls: v.array(v.string()), fakeQty: v.number(), seoTitle: v.optional(v.string()), seoDescription: v.optional(v.string()), newName: v.optional(v.string()), price: v.optional(v.number()), compareAt: v.optional(v.number()), weightKg: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const swap = (t?: string) => (t ? t.split(a.from).join(a.to) : t)
    const want = a.productMatch.trim().toLowerCase()
    const all = (await ctx.db.query("products").collect()).filter((p) => !p.deletedAt && p.name.toLowerCase().includes(want))
    if (all.some((p) => p.name.includes(a.to)) || (a.newName && (await ctx.db.query("products").collect()).some((p) => !p.deletedAt && p.name === a.newName))) return { skipped: "already exists" }
    const src = all.find((p) => p.name.includes(a.from))
    if (!src) throw new ConvexError("Source product not found")
    const now = Date.now()
    const name = a.newName ?? swap(src.name)!
    const web = src.web ? { ...src.web, id: "ops:new", title: name, html: a.html, handle: undefined, images: a.imageUrls.map((url) => ({ url, alt: "", w: null, h: null })), seo: { title: a.seoTitle ?? src.web.seo?.title ?? "", description: a.seoDescription ?? src.web.seo?.description ?? "" }, createdAt: new Date().toISOString(), updatedAt: now } : undefined
    const { _id, _creationTime, ...rest } = src as any
    const productId = await ctx.db.insert("products", { ...rest, name, description: a.html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim(), imageUrl: a.imageUrls[0], handle: a.handle, web, createdAt: now, preOrder: undefined, preOrderFrom: undefined, waVideoUrl: undefined, features: undefined, stockCheckSkip: undefined })
    if (web) await ctx.db.patch(productId, { web: { ...web, id: `ops:${productId}` } })
    const items: { variantId: Id<"variants">; qty: number }[] = []
    const vars = (await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", src._id)).collect()).filter((x) => x.active && !(x as any).deletedAt)
    for (const [i, vr] of vars.entries()) {
      const { _id: _v, _creationTime: _c, shopifyItemId: _s, ...vrest } = vr as any
      const variantId = await ctx.db.insert("variants", {
        ...vrest, productId, sku: vr.sku.replace(a.fromCode, a.toCode), title: swap(vr.title)!, attrs: swap(vr.attrs), imageUrl: a.imageUrls[0], createdAt: now,
        ...(a.price != null ? { price: a.price } : {}), ...(a.weightKg != null ? { weightKg: a.weightKg } : {}),
        web: vr.web ? { ...vr.web, id: String(9e12 + Math.floor(now) + i), image: null, ...(a.price != null ? { price: a.price } : {}), ...(a.compareAt != null ? { compareAt: a.compareAt } : {}), options: Object.fromEntries(Object.entries(vr.web.options ?? {}).map(([k, val]) => [k, swap(String(val))])) } : undefined,
      })
      items.push({ variantId, qty: a.fakeQty })
    }
    await applyTestStock(ctx, items, "System")
    await marketingChanged(ctx, { productId })
    return { productId, sizes: items.length }
  },
})

/** One-time: send the stock of every size whose SKU contains `skuPart` to Shopify (stock written by a one-time job doesn't mark itself for the sync). */
export const syncStockToShopify = internalMutation({
  args: { skuPart: v.string() },
  handler: async (ctx, { skuPart }) => {
    const part = skuPart.toUpperCase()
    let n = 0
    for (const vr of await ctx.db.query("variants").collect()) {
      if (!vr.sku.toUpperCase().includes(part)) continue
      if (!(await ctx.db.query("shopifyDirty").withIndex("by_variant", (q) => q.eq("variantId", vr._id)).first())) await ctx.db.insert("shopifyDirty", { variantId: vr._id, at: Date.now() })
      n++
    }
    if (n) await ctx.scheduler.runAfter(3000, internal.shopifyStock.flush, {})
    return { queued: n }
  },
})

/** One-time: give an existing (website-imported) product real SKUs and a weight, and add fake (not-in-hand) pairs in every size.
 *  Finds the product by its website handle; if Ops has none yet, makes it (the website import links it later by SKU). Safe to re-run. */
export const skuAndFakeStock = internalMutation({
  args: { handle: v.string(), title: v.string(), skuPrefix: v.string(), sizes: v.array(v.string()), weightKg: v.number(), fakeQty: v.number(), price: v.number(), costFrom: v.optional(v.string()), bareTitle: v.optional(v.boolean()), itemIds: v.optional(v.record(v.string(), v.string())) },
  handler: async (ctx, a) => {
    const now = Date.now()
    let prod = await ctx.db.query("products").withIndex("by_handle", (q) => q.eq("handle", a.handle)).first()
    if (prod?.deletedAt) prod = null
    const productId = prod?._id ?? (await ctx.db.insert("products", { name: a.title, active: true, createdAt: now, handle: a.handle }))
    const existing = (await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", productId)).collect()).filter((x) => !(x as any).deletedAt)
    // cost: same size of a sibling colour (the new colour's own cost is not known yet)
    const sib = a.costFrom ? (await ctx.db.query("products").collect()).find((p) => !p.deletedAt && p.name.includes(a.costFrom!)) : null
    const sibVars = sib ? await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", sib._id)).collect() : []
    const items: { variantId: Id<"variants">; qty: number }[] = []
    for (const size of a.sizes) {
      const sku = `${a.skuPrefix}-${size}`
      let vr = existing.find((x) => x.sku === sku) ?? existing.find((x) => x.active && new RegExp(`(^|[^0-9])${size}\\s*$`).test(x.title))
      const cost = sibVars.find((x) => x.active && x.sku.endsWith(`-${size}`))?.purchasePrice ?? 0
      if (vr) {
        await ctx.db.patch(vr._id, { sku, weightKg: a.weightKg, active: true, ...(vr.purchasePrice ? {} : { purchasePrice: cost }), ...(a.itemIds?.[size] ? { shopifyItemId: a.itemIds[size] } : {}) })
      } else {
        // itemIds = the size's existing Shopify inventory item: linking it directly means the sync never has to look it up by SKU (and can never make a second listing)
        const id = await ctx.db.insert("variants", { productId, sku, title: a.bareTitle ? size : `Bronze / ${size}`, weightKg: a.weightKg, price: a.price, purchasePrice: cost, active: true, createdAt: now, ...(a.itemIds?.[size] ? { shopifyItemId: a.itemIds[size] } : {}) })
        vr = (await ctx.db.get(id))!
      }
      items.push({ variantId: vr._id, qty: a.fakeQty })
    }
    await applyTestStock(ctx, items, "System")
    for (const it of items) if (!(await ctx.db.query("shopifyDirty").withIndex("by_variant", (q) => q.eq("variantId", it.variantId)).first())) await ctx.db.insert("shopifyDirty", { variantId: it.variantId, at: now })
    await ctx.scheduler.runAfter(3000, internal.shopifyStock.flush, {})
    await marketingChanged(ctx, { productId })
    return { productId, sizes: items.length, created: !prod }
  },
})

/** One-time: a product that had sizes only now has colours on Shopify. Puts the colour in front of size-only titles ("40" → "Black / 40")
 *  for the sizes whose SKU starts with `skuPrefix`, and links each size to its Shopify inventory item when given. Safe to re-run. */
export const prefixColourTitles = internalMutation({
  args: { skuPrefix: v.string(), colour: v.string(), itemIds: v.optional(v.record(v.string(), v.string())) },
  handler: async (ctx, a) => {
    const pre = a.skuPrefix.trim().toUpperCase()
    const productIds = new Set<Id<"products">>()
    let titles = 0, links = 0
    for (const vr of await ctx.db.query("variants").withIndex("by_sku", (q) => q.gte("sku", pre).lt("sku", pre + "~")).collect()) {
      const size = vr.sku.slice(vr.sku.lastIndexOf("-") + 1)
      const patch: Record<string, string> = {}
      if (!vr.title.includes(a.colour)) { patch.title = `${a.colour} / ${vr.title}`; titles++ }
      if (a.itemIds?.[size] && vr.shopifyItemId !== a.itemIds[size]) { patch.shopifyItemId = a.itemIds[size]; links++ }
      if (Object.keys(patch).length) { await ctx.db.patch(vr._id, patch); productIds.add(vr.productId) }
    }
    for (const id of productIds) await marketingChanged(ctx, { productId: id })
    return { titles, links }
  },
})

/** One-time: a new colour on an EXISTING product (same website page). Copies the sibling colour's sizes (price, cost, weight, website fields) under
 *  the new colour's SKUs and adds fake (not-in-hand) pairs in every size. Safe to re-run: sizes that already exist are only topped up by nothing. */
export const addColourVariants = internalMutation({
  args: { siblingSkuPrefix: v.string(), from: v.string(), to: v.string(), skuPrefix: v.string(), sizes: v.array(v.string()), fakeQty: v.number(), price: v.optional(v.number()), compareAt: v.optional(v.number()), weightKg: v.optional(v.number()), imageUrl: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const swap = (t?: string) => (t ? t.split(a.from).join(a.to) : t)
    const now = Date.now()
    const items: { variantId: Id<"variants">; qty: number }[] = []
    let made = 0
    for (const [i, size] of a.sizes.entries()) {
      const sib = await ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", `${a.siblingSkuPrefix}-${size}`)).first()
      if (!sib) throw new ConvexError(`Sibling size ${size} not found`)
      const sku = `${a.skuPrefix}-${size}`
      if (await ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", sku)).first()) continue
      const { _id, _creationTime, shopifyItemId: _s, ...rest } = sib as any
      const variantId = await ctx.db.insert("variants", {
        ...rest, sku, title: sib.title.includes(a.from) ? swap(sib.title)! : `${a.to} / ${sib.title}`, attrs: swap(sib.attrs), createdAt: now, active: true, // a size-only sibling title ("40") becomes "Burgundy / 40"
        ...(a.imageUrl ? { imageUrl: a.imageUrl } : {}),
        ...(a.price != null ? { price: a.price } : {}), ...(a.weightKg != null ? { weightKg: a.weightKg } : {}),
        web: sib.web ? { ...sib.web, id: String(9e12 + Math.floor(now) + i), image: null, ...(a.price != null ? { price: a.price } : {}), ...(a.compareAt != null ? { compareAt: a.compareAt } : {}), options: Object.fromEntries(Object.entries(sib.web.options ?? {}).map(([k, val]) => [k, swap(String(val))])) } : undefined,
      })
      items.push({ variantId, qty: a.fakeQty })
      made++
    }
    if (!items.length) return { skipped: "already exists" }
    // fakeQty 0 = real stock only (none yet): no fake pairs, and nothing to send to Shopify until real pairs are received
    if (a.fakeQty > 0) {
      await applyTestStock(ctx, items, "System")
      for (const it of items) if (!(await ctx.db.query("shopifyDirty").withIndex("by_variant", (q) => q.eq("variantId", it.variantId)).first())) await ctx.db.insert("shopifyDirty", { variantId: it.variantId, at: now })
      await ctx.scheduler.runAfter(3000, internal.shopifyStock.flush, {})
    }
    const first = await ctx.db.get(items[0].variantId)
    if (first) await marketingChanged(ctx, { productId: first.productId })
    return { sizes: made }
  },
})

/** Repair: Processing, In transit and Returning are only ever the pairs of open orders (approved/packed, with the
 *  courier, coming back). Old moves from before Ops tracked these buckets (and hand adjustments) left some of them
 *  off, even below zero. This sets each one to exactly what the open orders hold, logs every change on the
 *  Movements tab, and never touches Available, Damaged or Shopify. Safe to re-run: a second run changes nothing. */
export const repairOrderBuckets = internalMutation({
  args: { dryRun: v.optional(v.boolean()) },
  handler: async (ctx, { dryRun }) => {
    const BUCKETS = ["processing", "inTransit", "returning"] as const
    type B = (typeof BUCKETS)[number]
    const want = new Map<string, Record<B, number>>() // variantId|locationId -> expected
    const STATUSES: Record<string, B> = {
      approved: "processing", processing: "processing", pre_order: "processing", pre_order_bd: "processing", ready_to_ship: "processing",
      in_transit: "inTransit", pending_returned: "returning",
    }
    for (const [status, bucket] of Object.entries(STATUSES)) {
      for (const o of await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", status as any)).collect()) {
        if (o.deletedAt) continue
        for (const i of o.items) {
          if (!i.variantId) continue
          const k = `${i.variantId}|${o.locationId}`
          const w = want.get(k) ?? { processing: 0, inTransit: 0, returning: 0 }
          w[bucket] += i.qty
          want.set(k, w)
        }
      }
    }
    const changes: { sku: string; bucket: B; from: number; to: number }[] = []
    const seen = new Set<string>()
    const fix = async (variantId: Id<"variants">, locationId: Id<"locations">, row: Doc<"stock"> | null) => {
      const k = `${variantId}|${locationId}`
      seen.add(k)
      const w = want.get(k) ?? { processing: 0, inTransit: 0, returning: 0 }
      for (const b of BUCKETS) {
        const cur = (row?.[b] as number | undefined) ?? 0
        if (cur === w[b]) continue
        const sku = (await ctx.db.get(variantId))?.sku ?? ""
        changes.push({ sku, bucket: b, from: cur, to: w[b] })
        if (dryRun) continue
        await bumpStock(ctx, { variantId, locationId, bucket: b, change: w[b] - cur, reason: "Repair: matched to open orders", note: `was ${cur}, open orders hold ${w[b]}`, byName: "System" })
      }
    }
    for (const row of await ctx.db.query("stock").collect()) await fix(row.variantId, row.locationId, row)
    for (const k of want.keys()) if (!seen.has(k)) { const [vId, lId] = k.split("|"); await fix(vId as Id<"variants">, lId as Id<"locations">, null) }
    return { changed: changes.length, negativeBefore: changes.filter((c) => c.from < 0).length, sample: changes.slice(0, 40) }
  },
})

/** Split a product that holds several colours ("Black / 42", "Chocolate Brown / 42") into one Ops product per colour.
 *  The first colour stays on this product; every other colour moves to a new product with the same details.
 *  Sizes are MOVED, not copied: same variant rows, so SKUs, prices, cost, weight, stock, fake pairs, order history
 *  and the Shopify link (matched by SKU) all stay exactly as they are. Nothing is sent to Shopify. On the website the
 *  moved sizes keep showing on the original product page (variants.web.parent). */
export const splitColours = mutation({
  args: { productId: v.id("products") },
  handler: async (ctx, { productId }) => {
    await requirePerm(ctx, "products.manage")
    const p = await ctx.db.get(productId)
    if (!p || p.deletedAt) throw new ConvexError("Product not found")
    const vs = (await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", productId)).collect())
      .filter((x) => !(x as any).deletedAt)
    const colourOf = (t: string) => { const parts = t.split(" / "); return parts.length >= 2 ? parts[0].trim() : "" }
    const order: string[] = []
    for (const x of [...vs].sort((a, b) => (a.createdAt ?? a._creationTime) - (b.createdAt ?? b._creationTime))) {
      const c = colourOf(x.title)
      if (!c) throw new ConvexError(`Size "${x.title}" (${x.sku}) has no colour, so the product can't be split by colour`)
      if (!order.includes(c)) order.push(c)
    }
    if (order.length < 2) throw new ConvexError("This product has only one colour")
    const base = order.reduce((n, c) => n.replace(new RegExp(`\\s*[-–]\\s*${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i"), ""), p.name.trim())
    const videoFor = (c: string) => p.waVideos?.[c] ?? p.waVideoUrl
    const [keep, ...move] = order
    await ctx.db.patch(productId, { name: `${base} - ${keep}`, ...(p.waVideos ? { waVideoUrl: videoFor(keep), waVideos: undefined } : {}) })
    const made: { id: Id<"products">; name: string; sizes: number }[] = []
    for (const c of move) {
      const name = `${base} - ${c}`
      const id = await ctx.db.insert("products", {
        name, category: p.category, description: p.description, features: p.features, imageUrl: p.imageUrl, active: p.active,
        preOrder: p.preOrder, preOrderFrom: p.preOrderFrom, waVideoUrl: videoFor(c), stockCheckSkip: p.stockCheckSkip, createdAt: Date.now(),
      })
      let n = 0
      for (const x of vs) {
        if (colourOf(x.title) !== c) continue
        await ctx.db.patch(x._id, { productId: id, ...(x.web ? { web: { ...x.web, parent: x.web.parent ?? productId } } : {}) })
        n++
      }
      made.push({ id, name, sizes: n })
      await marketingChanged(ctx, { productId: id })
    }
    await marketingChanged(ctx, { productId })
    return { kept: `${base} - ${keep}`, made }
  },
})
