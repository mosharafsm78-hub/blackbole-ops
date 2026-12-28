// Stock in → Shopify. When goods are received in Ops (purchase receive or Stock in), the same good pairs
// are added to "available" at the matching Shopify location. Only additions from receipts are sent;
// Shopify already takes stock off by itself when an order is placed on the website.
// Uses a Dev Dashboard app (client credentials grant): client ID + secret → 24h token, cached.
import { v, ConvexError } from "convex/values"
// plain builders on purpose: functions.ts imports markDirty from here (no circular import), and nothing here writes orders/stock
import { internalAction, internalQuery, query, action } from "./_generated/server"
import { internalMutation, mutation } from "./metaWrap"
import { internal } from "./_generated/api"
import type { Id } from "./_generated/dataModel"
import { currentStaff, getSetting, mainWarehouseFor, requirePerm, setSetting } from "./lib"

const API = "2026-04"
type Conf = { shop: string; clientId: string; on: boolean }

// ---------- settings ----------
export const status = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const conf = (await getSetting<Conf>(ctx, "shopifyApi")) ?? { shop: "", clientId: "", on: false }
    const locs = (await ctx.db.query("locations").collect()).filter((l) => l.active)
    return {
      shop: conf.shop, clientId: conf.clientId, on: !!conf.on,
      hasSecret: !!(await getSetting<string>(ctx, "shopifyApiSecret")),
      lastError: (await getSetting<any>(ctx, "shopifyApiError")) ?? null,
      last: (await getSetting<{ at: number; count: number }>(ctx, "shopifyStockLast")) ?? null,
      warehouses: locs.map((l) => ({ _id: l._id, name: l.name, exchange: !!l.noCourier && !l.isOutlet, shopifyLocationId: l.shopifyLocationId ?? "" })),
    }
  },
})

export const save = mutation({
  args: { shop: v.string(), clientId: v.string(), secret: v.optional(v.string()), on: v.boolean(), map: v.array(v.object({ id: v.id("locations"), shopifyLocationId: v.string() })) },
  handler: async (ctx, a) => {
    await requirePerm(ctx, "settings.manage")
    const shop = a.shop.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "")
    if (a.on && (!shop || !a.clientId.trim())) throw new ConvexError("Enter the shop domain and client ID first")
    const before = await getSetting<Conf>(ctx, "shopifyApi")
    await setSetting(ctx, "shopifyApi", { shop, clientId: a.clientId.trim(), on: a.on })
    if (a.on && !before?.on) {
      // Switching on: update the website right away for everything received in the last 14 days
      // (other products update the next time their stock changes in Ops — no big one-shot change).
      const since = Date.now() - 14 * 86400000
      const ids = new Set<string>()
      for (const r of await ctx.db.query("receipts").withIndex("by_at", (q) => q.gte("at", since)).collect()) for (const i of r.items) ids.add(i.variantId)
      for (const id of ids) {
        if (!(await ctx.db.query("shopifyDirty").withIndex("by_variant", (q) => q.eq("variantId", id as Id<"variants">)).first()))
          await ctx.db.insert("shopifyDirty", { variantId: id as Id<"variants">, at: Date.now() })
      }
      if (ids.size) await ctx.scheduler.runAfter(3000, internal.shopifyStock.flush, {})
    }
    if (a.secret?.trim()) { await setSetting(ctx, "shopifyApiSecret", a.secret.trim()); await setSetting(ctx, "shopifyApiToken", null) }
    for (const m of a.map) await ctx.db.patch(m.id, { shopifyLocationId: m.shopifyLocationId || undefined })
  },
})

// ---------- token + GraphQL ----------
export const creds = internalQuery({
  args: {},
  handler: async (ctx) => ({
    conf: (await getSetting<Conf>(ctx, "shopifyApi")) ?? null,
    secret: (await getSetting<string>(ctx, "shopifyApiSecret")) ?? null,
    token: (await getSetting<{ token: string; exp: number }>(ctx, "shopifyApiToken")) ?? null,
  }),
})
/** Forget the saved Shopify inventory item id of these sizes; the next sync looks it up again by SKU. */
export const forgetItemIds = internalMutation({
  args: { variantIds: v.array(v.id("variants")) },
  handler: async (ctx, { variantIds }) => {
    for (const id of variantIds) await ctx.db.patch(id, { shopifyItemId: undefined })
  },
})
/** One-time helper: these sizes now live on a different Shopify listing. Forget the saved Shopify item and sync them
 *  again, so the next push finds the right item by SKU. Changes nothing else. */
export const relinkBySku = internalMutation({
  args: { skus: v.array(v.string()) },
  handler: async (ctx, { skus }) => {
    let n = 0
    for (const sku of skus) {
      const vr = await ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", sku.toUpperCase())).first()
      if (!vr) continue
      await ctx.db.patch(vr._id, { shopifyItemId: undefined })
      if (!(await ctx.db.query("shopifyDirty").withIndex("by_variant", (q) => q.eq("variantId", vr._id)).first())) await ctx.db.insert("shopifyDirty", { variantId: vr._id, at: Date.now() })
      n++
    }
    if (n) await ctx.scheduler.runAfter(3000, internal.shopifyStock.flush, {})
    return n
  },
})
export const putToken = internalMutation({
  args: { token: v.optional(v.any()), error: v.optional(v.any()) },
  handler: async (ctx, { token, error }) => {
    if (token !== undefined) await setSetting(ctx, "shopifyApiToken", token)
    if (error !== undefined) await setSetting(ctx, "shopifyApiError", error)
  },
})

/** Reusable Admin API caller (same creds/token as the stock sync) for anything else that needs to talk to the
 *  live Shopify store — e.g. winback.ts mirroring an Ops discount code into Shopify so it actually works at
 *  checkout. Throws if Shopify sync isn't configured; callers that are best-effort should catch. */
export async function shopifyGql(ctx: any, query: string, variables: any = {}) {
  return gql(ctx, query, variables)
}

async function gql(ctx: any, query: string, variables: any = {}) {
  const c = await ctx.runQuery(internal.shopifyStock.creds, {})
  if (!c.conf?.shop || !c.conf.clientId || !c.secret) throw new Error("Shopify stock sync is not set up (Settings → Shopify)")
  let token = c.token && c.token.exp > Date.now() + 60_000 ? c.token.token : null
  if (!token) {
    // a pasted Admin API token (shpat_…) also works
    if (c.secret.startsWith("shpat_")) token = c.secret
    else {
      const r = await fetch(`https://${c.conf.shop}/admin/oauth/access_token`, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: c.conf.clientId, client_secret: c.secret }),
      })
      const j: any = await r.json().catch(() => ({}))
      if (!r.ok || !j.access_token) throw new Error(`Shopify login failed (${r.status}): ${j.error_description ?? j.error ?? "check client ID / secret and that the app is installed"}`)
      token = j.access_token as string
      await ctx.runMutation(internal.shopifyStock.putToken, { token: { token, exp: Date.now() + (Number(j.expires_in) || 86399) * 1000 } })
    }
  }
  const r = await fetch(`https://${c.conf.shop}/admin/api/${API}/graphql.json`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token! },
    body: JSON.stringify({ query, variables }),
  })
  const j: any = await r.json().catch(() => ({}))
  // 401, or "access denied" (e.g. a permission was added after this 24h token was issued): drop the token so the next call logs in again
  if (r.status === 401 || JSON.stringify(j.errors ?? "").includes("ACCESS_DENIED")) await ctx.runMutation(internal.shopifyStock.putToken, { token: null })
  if (!r.ok || j.errors) throw new Error(`Shopify API ${r.status}: ${JSON.stringify(j.errors ?? j).slice(0, 600)}`)
  return j.data
}

/** Settings button: check the connection and list Shopify locations to link warehouses. */
export const test = action({
  args: {},
  handler: async (ctx): Promise<{ shop: string; locations: { id: string; name: string }[] }> => {
    const me = await ctx.runQuery(internal.shopifyStock.isAdmin, {})
    if (!me) throw new ConvexError("Not allowed")
    try {
      const d = await gql(ctx, `{ shop { name } locations(first: 50) { nodes { id name isActive } } }`)
      await ctx.runMutation(internal.shopifyStock.putToken, { error: null })
      return { shop: d.shop.name, locations: d.locations.nodes.filter((l: any) => l.isActive).map((l: any) => ({ id: l.id, name: l.name })) }
    } catch (e: any) {
      throw new ConvexError(String(e?.message ?? e))
    }
  },
})
export const isAdmin = internalQuery({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    return !!s && (s.perms.includes("*") || s.perms.includes("settings.manage"))
  },
})

// ---------- live stock mirror ----------
// Shopify "available" for each SKU = sellable stock in Ops for the warehouses linked to that Shopify location:
//   Ops available − pairs in Pending / On Hold orders (Shopify already took those off when the order was placed).
// Any change to stock or to a pending order marks the product "dirty"; a flush a few seconds later sets the
// exact number in Shopify. Setting the number (not adding) means it can never drift or double count.

const HELD = ["pending", "on_hold"]

/** Called by triggers (stock rows + orders). Cheap: one read of the switch, one small insert. */
export async function markDirty(ctx: any, variantIds: (Id<"variants"> | undefined)[]) {
  const ids = [...new Set(variantIds.filter(Boolean) as Id<"variants">[])]
  if (!ids.length) return
  const conf = await getSetting<Conf>(ctx, "shopifyApi")
  if (!conf?.on) return
  const wasEmpty = !(await ctx.innerDb.query("shopifyDirty").first())
  for (const id of ids) {
    if (!(await ctx.innerDb.query("shopifyDirty").withIndex("by_variant", (q: any) => q.eq("variantId", id)).first()))
      await ctx.innerDb.insert("shopifyDirty", { variantId: id, at: Date.now() })
  }
  if (wasEmpty) await ctx.scheduler.runAfter(5000, internal.shopifyStock.flush, {})
}

export const claimDirty = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("shopifyDirty").take(150)
    for (const r of rows) await ctx.db.delete(r._id)
    return { ids: rows.map((r) => r.variantId), more: rows.length === 150 }
  },
})

/** What each variant should show in Shopify, per Shopify location. */
export const targets = internalQuery({
  args: { variantIds: v.optional(v.array(v.id("variants"))) },
  handler: async (ctx, { variantIds }) => {
    // outlets and exchange warehouses (no courier) are never sold online: their pairs stay off the website
    const locs = (await ctx.db.query("locations").collect()).filter((l) => l.shopifyLocationId && !l.noCourier)
    const shopLocOf = new Map(locs.map((l) => [l._id as string, l.shopifyLocationId!]))
    const held = new Map<string, number>() // variantId|shopLoc -> pairs in pending/on hold orders
    // A pending exchange order's pair sits in its main warehouse's Available (lib.ts moveOrderStock), so it is held there
    const exchangeShopLoc = new Map<string, string>()
    for (const l of await ctx.db.query("locations").collect()) {
      if (!l.noCourier || l.isOutlet) continue
      const main = await mainWarehouseFor(ctx, l)
      const sl = main ? shopLocOf.get(main._id) : undefined
      if (sl) exchangeShopLoc.set(l._id as string, sl)
    }
    for (const st of HELD) {
      for (const o of await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", st as any)).collect()) {
        if (o.deletedAt) continue
        const sl = shopLocOf.get(o.locationId) ?? exchangeShopLoc.get(o.locationId as string)
        if (!sl) continue
        for (const i of o.items) if (i.variantId) held.set(`${i.variantId}|${sl}`, (held.get(`${i.variantId}|${sl}`) ?? 0) + i.qty)
      }
    }
    // An exchange warehouse (not an outlet) that goes below zero means its orders took pairs that physically sit in
    // the main warehouse: that shortfall must come off the website too, or the same pair is sold twice.
    const allLocs = await ctx.db.query("locations").collect()
    const exchangeIds = new Set(allLocs.filter((l) => l.noCourier && !l.isOutlet).map((l) => l._id as string))
    const homeLoc = allLocs.find((l) => l.isDefault && l.shopifyLocationId && !l.noCourier) ?? locs[0]
    const homeSl = homeLoc?.shopifyLocationId
    const variants = variantIds
      ? (await Promise.all(variantIds.map((id) => ctx.db.get(id)))).filter(Boolean) as any[]
      : await ctx.db.query("variants").collect()
    const out: { variantId: string; sku: string; itemId?: string; shopLoc: string; qty: number }[] = []
    for (const vr of variants) {
      const sums = new Map<string, number>()
      for (const sl of new Set(shopLocOf.values())) sums.set(sl, 0)
      for (const r of await ctx.db.query("stock").withIndex("by_variant", (q) => q.eq("variantId", vr._id)).collect()) {
        const sl = shopLocOf.get(r.locationId)
        if (sl) sums.set(sl, (sums.get(sl) ?? 0) + r.available)
        else if (homeSl && r.available < 0 && exchangeIds.has(r.locationId as string)) sums.set(homeSl, (sums.get(homeSl) ?? 0) + r.available)
      }
      for (const [sl, n] of sums) out.push({ variantId: vr._id, sku: vr.sku, itemId: vr.shopifyItemId, shopLoc: sl, qty: Math.max(0, n - (held.get(`${vr._id}|${sl}`) ?? 0)) })
    }
    return out
  },
})

export const saveItemIds = internalMutation({
  args: { list: v.array(v.object({ id: v.id("variants"), itemId: v.string() })) },
  handler: async (ctx, { list }) => { for (const x of list) await ctx.db.patch(x.id, { shopifyItemId: x.itemId }) },
})

async function itemIds(ctx: any, rows: { variantId: string; sku: string; itemId?: string }[]) {
  const need = [...new Set(rows.filter((r) => !r.itemId).map((r) => r.sku))]
  const found = new Map<string, string>()
  for (let k = 0; k < need.length; k += 40) {
    const part = need.slice(k, k + 40)
    const res = await gql(ctx, `query($q: String!) { productVariants(first: 250, query: $q) { nodes { sku inventoryItem { id } } } }`, { q: part.map((s) => `sku:"${s.replace(/"/g, "")}"`).join(" OR ") })
    // Shopify SKUs are sometimes typed in a different case than in Ops (e.g. "BLk" vs "BLK"): match ignoring case
    const byUp = new Map(part.map((s) => [s.toUpperCase(), s] as [string, string]))
    for (const n of res.productVariants.nodes) { const mine = n.sku ? byUp.get(String(n.sku).toUpperCase()) : undefined; if (mine) found.set(mine, n.inventoryItem.id) }
  }
  const save: { id: any; itemId: string }[] = []
  for (const r of rows) if (!r.itemId && found.has(r.sku)) { r.itemId = found.get(r.sku); save.push({ id: r.variantId, itemId: r.itemId! }) }
  if (save.length) await ctx.runMutation(internal.shopifyStock.saveItemIds, { list: [...new Map(save.map((x) => [x.id, x])).values()] })
}

/** Push a SKU rename made in Ops onto the matching Shopify inventory item, so a product renamed here doesn't
 *  keep showing its old SKU on the website forever — until now nothing did this: editing a SKU in the product
 *  form only ever changed Ops' own record, never Shopify's. Scheduled from catalog.ts's saveProduct right after
 *  a SKU actually changes on a variant that's already linked to Shopify (has a cached shopifyItemId). */
export const pushSkuRename = internalAction({
  args: { list: v.array(v.object({ itemId: v.string(), sku: v.string() })) },
  handler: async (ctx, { list }) => {
    for (const { itemId, sku } of list) {
      try {
        const res = await gql(ctx, `mutation($id: ID!, $input: InventoryItemInput!) { inventoryItemUpdate(id: $id, input: $input) { userErrors { field message } } }`, { id: itemId, input: { sku } })
        const errs = res.inventoryItemUpdate.userErrors
        if (errs?.length) throw new Error(errs.map((e: any) => e.message).join("; "))
      } catch (e: any) {
        await ctx.runMutation(internal.shopifyStock.putToken, { error: `${new Date().toISOString()} SKU rename to Shopify failed for ${sku}: ${String(e?.message ?? e)}`.slice(0, 400) })
      }
    }
  },
})

async function setQuantities(ctx: any, rows: { itemId?: string; shopLoc: string; qty: number; sku?: string; variantId?: string }[], reason = "correction", fails?: { sku: string; variantId?: string; msg: string }[]) {
  const ok = rows.filter((r) => r.itemId)
  const push = async (part: typeof ok) => {
    const res = await gql(ctx, `mutation($input: InventorySetQuantitiesInput!) {
        inventorySetQuantities(input: $input) @idempotent(key: "${crypto.randomUUID()}") { userErrors { field message } }
      }`, { input: { name: "available", reason, referenceDocumentUri: "bbops://stock-sync", quantities: part.map((r) => ({ inventoryItemId: r.itemId, locationId: r.shopLoc, quantity: r.qty, changeFromQuantity: null })) } })
    const errs = res.inventorySetQuantities.userErrors
    if (errs?.length) throw new Error(errs.map((e: any) => e.message).join("; ").slice(0, 300))
  }
  for (let k = 0; k < ok.length; k += 200) {
    const part = ok.slice(k, k + 200)
    try { await push(part) } catch (e: any) {
      // One bad item (e.g. a size deleted in Shopify) must not block every other size: push them one by one and report only the bad ones.
      if (!fails || part.length === 1) { if (!fails) throw e }
      for (const r of part) {
        try { await push([r]) } catch (e2: any) { fails?.push({ sku: String(r.sku ?? r.itemId), variantId: r.variantId, msg: String(e2?.message ?? e2).slice(0, 80) }) }
      }
    }
  }
  return ok.length
}

// ---------- products → Shopify ----------
// A product that has stock in Ops (a received purchase, a stock-in, test pairs) but is not in Shopify yet is
// created there automatically, matched by SKU from then on. Product with some sizes already in Shopify gets the new sizes added.

/** The products behind these variants, with all their active sizes. */
export const productGroups = internalQuery({
  args: { variantIds: v.array(v.id("variants")) },
  handler: async (ctx, { variantIds }) => {
    const seen = new Set<string>()
    const out: {
      productId: string; name: string; handle: string; category: string; vendor: string; tags: string[]; html: string; description: string
      images: string[]; status: "ACTIVE" | "DRAFT"; seo: { title: string; description: string }; optionNames: string[]
      variants: { id: string; sku: string; title: string; price: number; compareAt: number; cost: number; options: Record<string, string> }[]
    }[] = []
    for (const id of variantIds) {
      const vr = await ctx.db.get(id)
      if (!vr || seen.has(vr.productId)) continue
      seen.add(vr.productId)
      const p = await ctx.db.get(vr.productId)
      if (!p || p.deletedAt || !p.active) continue
      const w: any = p.web ?? {}
      const vs = (await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", p._id)).collect()).filter((x) => x.active)
        .sort((x: any, y: any) => (x.web?.pos ?? 1e9) - (y.web?.pos ?? 1e9) || x.title.localeCompare(y.title, undefined, { numeric: true }))
      const shown: string[] = Array.isArray(w.images) && w.images.length ? w.images.map((i: any) => String(i?.url ?? "")) : [p.imageUrl ?? vs.find((x) => x.imageUrl)?.imageUrl ?? ""]
      const images = shown.filter((u) => /^https:\/\//.test(u)).slice(0, 10)
      // Website → Products has its own Active/Draft switch ("published"); the plain product form has none (a photo decides)
      const status = w.archived ? "DRAFT" : typeof w.published === "boolean" ? (w.published ? "ACTIVE" : "DRAFT") : images.length ? "ACTIVE" : "DRAFT"
      out.push({
        productId: p._id as string, name: w.title || p.name, handle: p.handle ?? "", category: w.type || p.category || "",
        vendor: w.vendor || "BlackBole", tags: Array.isArray(w.tags) ? w.tags.map(String) : [], html: typeof w.html === "string" ? w.html : "", description: p.description ?? "",
        images, status, seo: { title: w.seo?.title ?? "", description: w.seo?.description ?? "" },
        optionNames: (Array.isArray(w.options) ? w.options : []).map((o: any) => String(o?.name ?? "")).filter(Boolean),
        variants: vs.map((x: any) => ({
          id: x._id as string, sku: x.sku, title: x.title, cost: x.purchasePrice, options: (x.web?.options ?? {}) as Record<string, string>,
          price: typeof x.web?.price === "number" && x.web.price > 0 ? Math.round(x.web.price) : x.price, // the website's selling price, else the Ops price
          compareAt: typeof x.web?.compareAt === "number" && x.web.compareAt > 0 ? Math.round(x.web.compareAt) : 0,
        })),
      })
    }
    return out
  },
})

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/** "Black / 42" → options. Same shape for every size, else one plain option. */
function optionsOf(titles: string[]) {
  const parts = titles.map((t) => t.split("/").map((x) => x.trim()).filter(Boolean))
  const n = parts[0]?.length ?? 0
  if (n < 1 || n > 3 || parts.some((x) => x.length !== n)) return { names: ["Size"], values: titles.map((t) => [t.trim() || "Default"]) }
  const names = n === 1 ? ["Size"] : n === 2 ? ["Color", "Size"] : ["Option 1", "Option 2", "Option 3"].slice(0, n)
  return { names, values: parts }
}

const normOpt = (x: string) => String(x ?? "").toLowerCase().replace(/\s+/g, " ").trim()

/** Pairs each Ops size with a size of an existing Shopify listing: by option values ("Chocolate Brown / 39"), else by
 *  the Ops size title, else by the last option (the size) when that is unique on the listing. A Shopify size that
 *  already carries a different SKU is a conflict (never overwritten). Pure: no reads or writes. */
export function matchListing(
  ops: { sku: string; title: string; values: string[] }[],
  shop: { id: string; sku: string | null; itemId: string; options: string[] }[],
): { link: { sku: string; variantId: string; itemId: string; setSku: boolean }[]; missing: string[]; conflicts: string[] } {
  const keyOf = (vals: string[]) => vals.map(normOpt).filter((x) => x && x !== "default title" && x !== "default").join("|")
  const used = new Set<string>()
  const link: { sku: string; variantId: string; itemId: string; setSku: boolean }[] = []
  const missing: string[] = [], conflicts: string[] = []
  for (const o of ops) {
    const free = shop.filter((n) => !used.has(n.id))
    const byKey = (k: string) => (k ? free.filter((n) => keyOf(n.options) === k) : [])
    let hit = byKey(keyOf(o.values))
    if (hit.length !== 1) hit = byKey(keyOf(o.title.split("/")))
    if (hit.length !== 1) {
      const size = normOpt(o.title.split("/").pop() ?? "")
      const same = free.filter((n) => normOpt(n.options[n.options.length - 1] ?? "") === size)
      hit = size && same.length === 1 && shop.filter((n) => normOpt(n.options[n.options.length - 1] ?? "") === size).length === 1 ? same : []
    }
    if (hit.length !== 1) { missing.push(o.sku); continue }
    const n = hit[0]
    used.add(n.id)
    const theirs = String(n.sku ?? "").trim()
    if (theirs && theirs.toUpperCase() !== o.sku.toUpperCase()) { conflicts.push(`${o.sku} (Shopify has ${theirs})`); continue }
    link.push({ sku: o.sku, variantId: n.id, itemId: n.itemId, setSku: !theirs })
  }
  return { link, missing, conflicts }
}

/** Before Ops makes a new Shopify listing, look for one that is already there: same URL handle, else exactly the same
 *  title (not archived). Made by hand in Shopify, such a listing often has blank SKUs, so the SKU check misses it. */
async function findListing(ctx: any, handle: string, title: string): Promise<{ hit: any | null; ambiguous: boolean }> {
  const sel = `nodes { id handle title status options { name } variants(first: 100) { nodes { id sku selectedOptions { name value } inventoryItem { id } } } }`
  if (handle) {
    const r = await gql(ctx, `query($q: String!) { products(first: 5, query: $q) { ${sel} } }`, { q: `handle:${handle}` })
    const hit = r.products.nodes.find((n: any) => n.handle === handle && n.status !== "ARCHIVED")
    if (hit) return { hit, ambiguous: false }
  }
  const t = normOpt(title)
  if (!t) return { hit: null, ambiguous: false }
  const r = await gql(ctx, `query($q: String!) { products(first: 10, query: $q) { ${sel} } }`, { q: `title:"${title.replace(/["\\]/g, " ")}"` })
  const same = r.products.nodes.filter((n: any) => normOpt(n.title) === t && n.status !== "ARCHIVED")
  if (same.length > 1) return { hit: null, ambiguous: true }
  return { hit: same[0] ?? null, ambiguous: false }
}

/** The Ops product takes the URL handle of the Shopify listing it was linked to, unless another Ops product holds it. */
export const setHandleIfFree = internalMutation({
  args: { productId: v.id("products"), handle: v.string() },
  handler: async (ctx, { productId, handle }) => {
    const p = await ctx.db.get(productId)
    if (!p || p.handle) return false
    const taken = await ctx.db.query("products").withIndex("by_handle", (q) => q.eq("handle", handle)).first()
    if (taken && !taken.deletedAt) return false
    await ctx.db.patch(productId, { handle })
    return true
  },
})

/** One-time repair: these Ops sizes belong to this Shopify listing (an earlier sync linked them to a duplicate).
 *  Saves each size's Shopify inventory item, gives the Ops product the listing's handle if it has none, and pushes
 *  the Ops stock to the listing. Changes no stock in Ops. Safe to re-run. */
export const linkListing = internalMutation({
  args: { handle: v.string(), links: v.array(v.object({ sku: v.string(), itemId: v.string() })) },
  handler: async (ctx, { handle, links }) => {
    let n = 0
    let productId: Id<"products"> | null = null
    for (const l of links) {
      const vr = await ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", l.sku.toUpperCase())).first()
      if (!vr) continue
      productId = vr.productId
      await ctx.db.patch(vr._id, { shopifyItemId: l.itemId })
      if (!(await ctx.db.query("shopifyDirty").withIndex("by_variant", (q) => q.eq("variantId", vr._id)).first())) await ctx.db.insert("shopifyDirty", { variantId: vr._id, at: Date.now() })
      n++
    }
    let handleSet = false
    if (productId) {
      const p = await ctx.db.get(productId)
      const taken = await ctx.db.query("products").withIndex("by_handle", (q) => q.eq("handle", handle)).first()
      if (p && !p.handle && !(taken && !taken.deletedAt)) { await ctx.db.patch(productId, { handle }); handleSet = true }
    }
    if (n) await ctx.scheduler.runAfter(3000, internal.shopifyStock.flush, {})
    return { linked: n, handleSet }
  },
})

async function ensureProducts(ctx: any, rows: { variantId: string; sku: string; itemId?: string; shopLoc: string; qty: number }[]): Promise<string[]> {
  const notes: string[] = []
  const missing = [...new Set(rows.filter((r) => !r.itemId).map((r) => r.variantId))]
  if (!missing.length) return notes
  const groups = await ctx.runQuery(internal.shopifyStock.productGroups, { variantIds: missing })
  const save: { id: any; itemId: string }[] = []
  for (const g of groups) {
    try {
      const ids = g.variants.map((x: any) => x.id)
      const qrows = await ctx.runQuery(internal.shopifyStock.targets, { variantIds: ids })
      if (!qrows.some((r: any) => r.qty > 0)) continue // nothing in hand yet: no product on the website
      // a size with no price AND no stock (e.g. a size that doesn't really exist) is simply left out; only a size
      // that has stock but no price blocks the product
      const stocked = new Set(qrows.filter((r: any) => r.qty > 0).map((r: any) => r.variantId))
      g.variants = g.variants.filter((x: any) => x.price > 0 || stocked.has(x.id))
      const bad = g.variants.find((x: any) => !(x.price > 0))
      if (bad) { notes.push(`"${g.name}" is not in Shopify yet: set a selling price on ${bad.sku}`); continue }
      // which of its sizes are already in Shopify?
      const q = g.variants.map((x: any) => `sku:"${x.sku.replace(/"/g, "")}"`).join(" OR ")
      const res = await gql(ctx, `query($q: String!) { productVariants(first: 250, query: $q) { nodes { sku product { id } inventoryItem { id } } } }`, { q })
      const have = new Map<string, { productId: string; itemId: string }>()
      for (const n of res.productVariants.nodes) if (n.sku) have.set(String(n.sku).toUpperCase(), { productId: n.product.id, itemId: n.inventoryItem.id })
      // option names/values as set on the Website page (Color / Size…), else worked out from the size titles
      const opts = g.optionNames.length
        ? { names: g.optionNames as string[], values: g.variants.map((x: any) => g.optionNames.map((n: string, k: number) => x.options[n] || (k === g.optionNames.length - 1 ? x.title : "Default"))) }
        : optionsOf(g.variants.map((x: any) => x.title))
      const stockOf = (id: string) => [...new Map(qrows.filter((r: any) => r.variantId === id).map((r: any) => [r.shopLoc, { locationId: r.shopLoc, name: "available", quantity: r.qty }])).values()]
      const variantInput = (x: any, i: number) => ({
        optionValues: opts.names.map((name, k) => ({ optionName: name, name: opts.values[i][k] })),
        sku: x.sku, price: String(x.price), ...(x.compareAt > x.price ? { compareAtPrice: String(x.compareAt) } : {}),
        inventoryItem: { sku: x.sku, tracked: true, ...(x.cost > 0 ? { cost: String(x.cost) } : {}) },
        inventoryQuantities: stockOf(x.id),
      })
      // productVariantsBulkCreate takes a different shape than productSet: no top-level sku (it lives in inventoryItem)
      // and quantities as { locationId, availableQuantity }
      const bulkInput = (x: any, i: number) => {
        const { sku: _sku, inventoryQuantities, ...rest } = variantInput(x, i)
        return { ...rest, inventoryQuantities: inventoryQuantities.map((q: any) => ({ locationId: q.locationId, availableQuantity: q.quantity })) }
      }
      const found: { sku: string; itemId: string }[] = []
      let target: string | null = have.size ? [...have.values()][0].productId : null
      if (!target) {
        // None of its SKUs is in Shopify. A listing made by hand in Shopify (blank SKUs) or an earlier import may
        // still be there under the same handle or title: link to it instead of making a second copy.
        const { hit, ambiguous } = await findListing(ctx, g.handle, g.name)
        if (ambiguous) { notes.push(`"${g.name}" is not linked to Shopify: more than one Shopify product has this name. Put the SKUs on the right one in Shopify.`); continue }
        if (hit) {
          const shop = hit.variants.nodes.map((n: any) => ({ id: n.id, sku: n.sku, itemId: n.inventoryItem.id, options: n.selectedOptions.map((o: any) => String(o.value)) }))
          const m = matchListing(g.variants.map((x: any, i: number) => ({ sku: x.sku, title: x.title, values: opts.values[i] })), shop)
          if (m.conflicts.length) { notes.push(`"${g.name}" is not linked to Shopify: its Shopify sizes have other SKUs: ${m.conflicts.join(", ")}`.slice(0, 400)); continue }
          const put = m.link.filter((l) => l.setSku)
          if (put.length) {
            const r = await gql(ctx, `mutation($id: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $id, variants: $v) { productVariants { id } userErrors { field message } } }`, { id: hit.id, v: put.map((l) => ({ id: l.variantId, inventoryItem: { sku: l.sku } })) })
            const errs = r.productVariantsBulkUpdate.userErrors
            if (errs?.length) throw new Error(errs.map((e: any) => e.message).join("; "))
          }
          for (const l of m.link) { found.push({ sku: l.sku, itemId: l.itemId }); have.set(l.sku.toUpperCase(), { productId: hit.id, itemId: l.itemId }) }
          target = hit.id
          if (!g.handle && hit.handle) await ctx.runMutation(internal.shopifyStock.setHandleIfFree, { productId: g.productId, handle: hit.handle })
        }
      }
      const todo = g.variants.map((x: any, i: number) => ({ x, i })).filter(({ x }: any) => !have.has(String(x.sku).toUpperCase()))
      if (!target) {
        const r = await gql(ctx, `mutation($input: ProductSetInput!) { productSet(input: $input, synchronous: true) { product { id variants(first: 100) { nodes { sku inventoryItem { id } } } } userErrors { field message } } }`, {
          input: {
            title: g.name, vendor: g.vendor, ...(g.category ? { productType: g.category } : {}),
            descriptionHtml: g.html || (g.description ? `<p>${esc(g.description)}</p>` : ""),
            status: g.status, // the Website page's Active/Draft; the plain form: photo → active, none → draft
            ...(g.handle ? { handle: g.handle } : {}), ...(g.tags.length ? { tags: g.tags } : {}),
            ...(g.seo.title || g.seo.description ? { seo: { title: g.seo.title || undefined, description: g.seo.description || undefined } } : {}),
            productOptions: opts.names.map((name: string, k: number) => ({ name, values: [...new Set(opts.values.map((v: string[]) => v[k]))].map((n) => ({ name: n })) })),
            variants: g.variants.map((x: any, i: number) => variantInput(x, i)),
            ...(g.images.length ? { files: g.images.map((u: string) => ({ originalSource: u, contentType: "IMAGE" })) } : {}),
          },
        })
        const errs = r.productSet.userErrors
        if (errs?.length) throw new Error(errs.map((e: any) => e.message).join("; "))
        for (const n of r.productSet.product.variants.nodes) found.push({ sku: n.sku, itemId: n.inventoryItem.id })
        // Shopify now downloads the photo and keeps its own copy; Ops lets go of its file a little later (adoptImage)
        if (g.images.length) await ctx.scheduler.runAfter(45_000, internal.shopifyStock.adoptImage, { productId: g.productId, shopifyProductId: r.productSet.product.id, oldUrls: g.images, tries: 0 })
      } else if (todo.length) {
        const productId = target
        const r = await gql(ctx, `mutation($id: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkCreate(productId: $id, variants: $v) { productVariants { sku inventoryItem { id } } userErrors { field message } } }`, { id: productId, v: todo.map(({ x, i }: any) => bulkInput(x, i)) })
        const errs = r.productVariantsBulkCreate.userErrors
        if (errs?.length) throw new Error(errs.map((e: any) => e.message).join("; "))
        for (const n of r.productVariantsBulkCreate.productVariants) found.push({ sku: n.sku, itemId: n.inventoryItem.id })
      }
      for (const f of found) {
        for (const r of rows) if (r.sku === f.sku && !r.itemId) r.itemId = f.itemId
        const vr = g.variants.find((x: any) => x.sku === f.sku) // every size of the product, not only the one that changed
        if (vr) save.push({ id: vr.id, itemId: f.itemId })
      }
    } catch (e: any) {
      if (String(e?.message ?? e).includes("ACCESS_DENIED")) throw e // stale token: flush retries in a minute with a fresh one
      notes.push(`"${g.name}" could not be created in Shopify: ${String(e?.message ?? e).slice(0, 700)}`)
    }
  }
  if (save.length) await ctx.runMutation(internal.shopifyStock.saveItemIds, { list: [...new Map(save.map((x) => [x.id, x])).values()] })
  return notes
}

/** Once Shopify has copied the photos, point the Ops product at Shopify's copies and delete the files Ops stored. */
export const adoptImage = internalAction({
  args: { productId: v.id("products"), shopifyProductId: v.string(), oldUrls: v.array(v.string()), tries: v.number() },
  handler: async (ctx, a) => {
    try {
      const d = await gql(ctx, `query($id: ID!) { product(id: $id) { media(first: 20) { nodes { status ... on MediaImage { image { url } } } } } }`, { id: a.shopifyProductId })
      const media: any[] = d.product?.media?.nodes ?? []
      if (media.some((m) => m.status === "FAILED")) return // keep Ops' copies; a photo did not reach Shopify
      if (media.length >= a.oldUrls.length && media.slice(0, a.oldUrls.length).every((m) => m.status === "READY" && m.image?.url)) {
        await ctx.runMutation(internal.shopifyStock.swapImage, { productId: a.productId, pairs: a.oldUrls.map((u, i) => ({ oldUrl: u, newUrl: media[i].image.url as string })) })
        return
      }
    } catch { /* try again below */ }
    if (a.tries < 6) await ctx.scheduler.runAfter(60_000, internal.shopifyStock.adoptImage, { ...a, tries: a.tries + 1 })
  },
})
const STORAGE_ID = /^https:\/\/[^/]+\.convex\.(?:cloud|site)\/api\/storage\/([^/?#]+)/
export const swapImage = internalMutation({
  args: { productId: v.id("products"), pairs: v.array(v.object({ oldUrl: v.string(), newUrl: v.string() })) },
  handler: async (ctx, { productId, pairs }) => {
    const p = await ctx.db.get(productId)
    if (!p) return
    const vs = await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", productId)).collect()
    const w: any = p.web ?? {}
    const patch: any = {}
    for (const { oldUrl, newUrl } of pairs) {
      // only a picture that belongs to this product alone: uploaded from a product form, or straight on the Website page.
      // A picture picked from the Website → Files library stays where it is.
      const f = await ctx.db.query("webFiles").withIndex("by_url", (q) => q.eq("url", oldUrl)).first()
      const sid = f?.storageId ?? (oldUrl.match(STORAGE_ID)?.[1] as any)
      const own = f ? f.src === "product" : !!sid
      const others = (await ctx.db.query("products").collect()).some((o) => o._id !== productId && (o.imageUrl === oldUrl || (Array.isArray((o.web as any)?.images) && (o.web as any).images.some((i: any) => i?.url === oldUrl))))
      if (!own || others || vs.some((x: any) => x.imageUrl === oldUrl || x.web?.image === oldUrl)) continue
      if (p.imageUrl === oldUrl) patch.imageUrl = newUrl
      if (Array.isArray(w.images) && w.images.some((i: any) => i?.url === oldUrl)) patch.web = { ...(patch.web ?? w), images: (patch.web ?? w).images.map((i: any) => (i?.url === oldUrl ? { ...i, url: newUrl } : i)) }
      try { await ctx.storage.delete(sid) } catch { /* already gone */ }
      if (f) await ctx.db.delete(f._id)
    }
    if (Object.keys(patch).length) await ctx.db.patch(productId, patch)
  },
})

export const flush = internalAction({
  args: {},
  handler: async (ctx) => {
    const { ids, more } = await ctx.runMutation(internal.shopifyStock.claimDirty, {})
    if (ids.length) {
      try {
        const rows = await ctx.runQuery(internal.shopifyStock.targets, { variantIds: ids })
        await itemIds(ctx, rows)
        const notes = await ensureProducts(ctx, rows) // new products go to Shopify by themselves
        const fails: { sku: string; variantId?: string; msg: string }[] = []
        await setQuantities(ctx, rows, "correction", fails)
        if (fails.length) {
          // A saved Shopify item id can go stale (size re-created in Shopify). Forget it so the next sync finds the item again by SKU.
          const stale = [...new Set(fails.filter((f) => f.variantId && /could not be found/i.test(f.msg)).map((f) => f.variantId as string))]
          if (stale.length) {
            await ctx.runMutation(internal.shopifyStock.forgetItemIds, { variantIds: stale as any })
            await ctx.runMutation(internal.shopifyStock.requeue, { ids: stale as any })
            await ctx.scheduler.runAfter(30_000, internal.shopifyStock.flush, {})
          }
          notes.push(`Not updated in Shopify (retrying by SKU): ${fails.map((f) => f.sku).join(", ")}`)
        }
        await ctx.runMutation(internal.shopifyStock.putToken, { error: notes.length ? `${new Date().toISOString()} ${notes.join(" | ")}`.slice(0, 900) : null })
        await ctx.runMutation(internal.shopifyStock.putLast, { at: Date.now(), count: rows.length })
      } catch (e: any) {
        await ctx.runMutation(internal.shopifyStock.putToken, { error: `${new Date().toISOString()} ${String(e?.message ?? e)}`.slice(0, 400) })
        await ctx.runMutation(internal.shopifyStock.requeue, { ids }) // try again shortly
        await ctx.scheduler.runAfter(60_000, internal.shopifyStock.flush, {})
        return
      }
    }
    if (more) await ctx.scheduler.runAfter(1000, internal.shopifyStock.flush, {})
  },
})
export const requeue = internalMutation({
  args: { ids: v.array(v.id("variants")) },
  handler: async (ctx, { ids }) => {
    for (const id of ids) if (!(await ctx.db.query("shopifyDirty").withIndex("by_variant", (q) => q.eq("variantId", id)).first())) await ctx.db.insert("shopifyDirty", { variantId: id, at: Date.now() })
  },
})
export const putLast = internalMutation({
  args: { at: v.number(), count: v.number() },
  handler: async (ctx, a) => { await setSetting(ctx, "shopifyStockLast", a) },
})

/** Preview before switching on: what would change on the website. Changes nothing. */
export const preview = action({
  args: {},
  handler: async (ctx): Promise<{ total: number; same: number; notInShopify: number; changes: { sku: string; shopify: number; ops: number }[] }> => {
    if (!(await ctx.runQuery(internal.shopifyStock.isAdmin, {}))) throw new ConvexError("Not allowed")
    try {
      const rows = await ctx.runQuery(internal.shopifyStock.targets, {})
      const want = new Map<string, number>(rows.map((r: { sku: string; shopLoc: string; qty: number }) => [`${String(r.sku).toUpperCase()}|${r.shopLoc}`, r.qty] as [string, number]))
      const have = new Map<string, number>()
      let after: string | null = null
      for (let page = 0; page < 60; page++) {
        const d: any = await gql(ctx, `query($after: String) { productVariants(first: 200, after: $after) { pageInfo { hasNextPage endCursor } nodes { sku inventoryItem { inventoryLevels(first: 5) { nodes { location { id } quantities(names: ["available"]) { quantity } } } } } } }`, { after })
        for (const n of d.productVariants.nodes) {
          if (!n.sku) continue
          for (const l of n.inventoryItem.inventoryLevels.nodes) have.set(`${String(n.sku).toUpperCase()}|${l.location.id}`, l.quantities[0]?.quantity ?? 0)
        }
        if (!d.productVariants.pageInfo.hasNextPage) break
        after = d.productVariants.pageInfo.endCursor
      }
      const changes: { sku: string; shopify: number; ops: number }[] = []
      let same = 0, notIn = 0
      for (const [k, q] of want) {
        if (!have.has(k)) { notIn++; continue }
        const h = have.get(k)!
        if (h === q) same++
        else changes.push({ sku: k.split("|")[0], shopify: h, ops: q })
      }
      return { total: want.size, same, notInShopify: notIn, changes: changes.sort((a, b) => Math.abs(b.ops - b.shopify) - Math.abs(a.ops - a.shopify)) }
    } catch (e: any) { throw new ConvexError(String(e?.message ?? e)) }
  },
})

/** Shared by the "Push all now" button and the nightly repair cron. Unlike the automatic per-change flush
 *  (which only ever processes the handful of variants that just changed), this also creates any product in
 *  Shopify that has stock in Ops but was never created there — the gap that let a backlog of products quietly
 *  drift out of sync (never pushed once, or missed before "Live stock → Shopify" was switched on) and just sit
 *  that way forever, since nothing else ever re-checked them. */
/** One page of variant ids (the full push goes in pages so no single read is too big). */
export const variantIdPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { cursor }) => {
    const r = await ctx.db.query("variants").paginate({ cursor, numItems: 150 })
    return { ids: r.page.map((x) => x._id), cursor: r.continueCursor, done: r.isDone }
  },
})

async function reconcileAll(ctx: any): Promise<{ pushed: number; missing: number; notes: string[] }> {
  let cursor: string | null = null, n = 0, total = 0
  const notes: string[] = []
  for (;;) {
    const pg: any = await ctx.runQuery(internal.shopifyStock.variantIdPage, { cursor })
    if (pg.ids.length) {
      const rows = await ctx.runQuery(internal.shopifyStock.targets, { variantIds: pg.ids })
      total += rows.length
      await itemIds(ctx, rows)
      notes.push(...(await ensureProducts(ctx, rows)))
      // one stale Shopify item must not stop the whole push: skip it, forget its id so the next sync finds it by SKU
      const fails: { sku: string; variantId?: string; msg: string }[] = []
      n += await setQuantities(ctx, rows, "correction", fails)
      const stale = [...new Set(fails.filter((f) => f.variantId).map((f) => f.variantId as string))]
      if (stale.length) { await ctx.runMutation(internal.shopifyStock.forgetItemIds, { variantIds: stale as any }); await ctx.runMutation(internal.shopifyStock.requeue, { ids: stale as any }) }
      if (fails.length) notes.push(`Skipped: ${fails.map((f) => f.sku).join(", ")}`.slice(0, 300))
    }
    if (pg.done) break
    cursor = pg.cursor
  }
  const rows = { length: total }
  await ctx.runMutation(internal.shopifyStock.putToken, { error: notes.length ? `${new Date().toISOString()} ${notes.join(" | ")}`.slice(0, 900) : null })
  await ctx.runMutation(internal.shopifyStock.putLast, { at: Date.now(), count: n })
  return { pushed: n, missing: rows.length - n, notes }
}

/** Push every product now (the Settings page button). */
export const pushAll = action({
  args: {},
  handler: async (ctx): Promise<{ pushed: number; missing: number; notes: string[] }> => {
    if (!(await ctx.runQuery(internal.shopifyStock.isAdmin, {}))) throw new ConvexError("Not allowed")
    try { return await reconcileAll(ctx) } catch (e: any) { throw new ConvexError(String(e?.message ?? e)) }
  },
})

/** Every 30 min: read what Shopify shows, compare with what Ops says it should be, and re-queue only the sizes that
 *  differ (someone edited stock in Shopify by hand, a push failed, a webhook was missed). Fixes drift within minutes
 *  instead of waiting for the nightly repair. Reads only; the normal flush does the writing. */
export const driftRepair = internalAction({
  args: {},
  handler: async (ctx) => {
    const conf = await ctx.runQuery(internal.shopifyStock.creds, {})
    if (!conf.conf?.on) return
    try {
      const have = new Map<string, number>()
      let after: string | null = null
      for (let page = 0; page < 60; page++) {
        const d: any = await gql(ctx, `query($after: String) { productVariants(first: 200, after: $after) { pageInfo { hasNextPage endCursor } nodes { sku inventoryItem { inventoryLevels(first: 5) { nodes { location { id } quantities(names: ["available"]) { quantity } } } } } } }`, { after })
        for (const n of d.productVariants.nodes) {
          if (!n.sku) continue
          for (const l of n.inventoryItem.inventoryLevels.nodes) have.set(`${String(n.sku).toUpperCase()}|${l.location.id}`, l.quantities[0]?.quantity ?? 0)
        }
        if (!d.productVariants.pageInfo.hasNextPage) break
        after = d.productVariants.pageInfo.endCursor
      }
      let cursor: string | null = null
      const bad = new Set<string>()
      for (;;) {
        const pg: any = await ctx.runQuery(internal.shopifyStock.variantIdPage, { cursor })
        if (pg.ids.length) {
          const rows = await ctx.runQuery(internal.shopifyStock.targets, { variantIds: pg.ids })
          for (const r of rows) { const h = have.get(`${String(r.sku).toUpperCase()}|${r.shopLoc}`); if (h !== undefined && h !== r.qty) bad.add(r.variantId) }
        }
        if (pg.done) break
        cursor = pg.cursor
      }
      const list = [...bad].slice(0, 300)
      if (list.length) {
        await ctx.runMutation(internal.shopifyStock.requeue, { ids: list as any })
        await ctx.scheduler.runAfter(2000, internal.shopifyStock.flush, {})
      }
    } catch { /* next run tries again */ }
  },
})

/** Nightly: same full repair, run automatically so a product that fell out of sync (a one-off failed push, or
 *  one that never had a stock change since sync went on) doesn't just sit wrong until someone notices and
 *  clicks "Push all now" by hand. No-op if Shopify sync isn't configured/on. */
export const nightlyReconcile = internalAction({
  args: {},
  handler: async (ctx) => {
    const conf = await ctx.runQuery(internal.shopifyStock.creds, {})
    if (!conf.conf?.on) return
    try { await reconcileAll(ctx) } catch { /* flush() retries transient failures on its own cadence; this is best-effort */ }
  },
})
