// One-time switch (Emon, 1 Dec 2026): pre-orders are booked with the delivery charge only (Tk 90 inside Dhaka,
// Tk 130 outside), not a flat Tk 200 (China, watches) / Tk 700 (women's). On Shopify the price of a pre-order IS its
// booking money, so every pre-order size gets price Tk 90 ("from Tk 90") and keeps its full price as compare-at;
// the product text that still says "book with just Tk 200/700" is rewritten. Drops (preorder-cod) are not touched.
// Run with dryRun first: it only reports what would change.
import { v } from "convex/values"
import { action } from "./_generated/server"
import { internal } from "./_generated/api"
import { shopifyGql } from "./shopifyStock"
import { BOOKING } from "./chinaImport"

const BODY_RE = /Book your (\w+) today with just Tk ?[\d,]+\.\s*It reaches you in ([^.<]+?), and you pay the rest on delivery\./g
const SEO_RE = /Pre-order: book with Tk ?[\d,]+, pay the rest on delivery in ([^.]+)\./g

export function rewriteBody(html: string) {
  return html.replace(BODY_RE, (_m, what, when) => `Book your ${what} today by paying only the delivery charge (Tk 90 inside Dhaka, Tk 130 outside Dhaka). It reaches you in ${when}, and you pay the price on delivery.`)
}
export function rewriteSeo(text: string) {
  return text.replace(SEO_RE, (_m, when) => `Pre-order: book with just the delivery charge, pay the price on delivery in ${when}.`)
}

export const run = action({
  args: { dryRun: v.boolean(), after: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, { dryRun, after, limit }) => {
    await ctx.runQuery(internal.pathao.checkPerm, { perm: "settings.manage" })
    const take = Math.min(limit ?? 40, 60)
    const d = await shopifyGql(ctx, `query($after: String, $n: Int!) { products(first: $n, after: $after, query: "tag:pre-order") { pageInfo { hasNextPage endCursor }
      nodes { id handle tags descriptionHtml seo { title description } variants(first: 100) { nodes { id price compareAtPrice } } } } }`, { after: after ?? null, n: take })
    const page = d.products
    const report: { handle: string; prices: number; text: boolean; seo: boolean; leftover?: string }[] = []
    for (const p of page.nodes) {
      const tags = (p.tags as string[]).map((t) => t.toLowerCase())
      if (tags.includes("preorder-cod")) continue // drops: full cash on delivery, no booking
      const vs = (p.variants.nodes as any[]).filter((x) => Number(x.price) !== BOOKING)
      const body = rewriteBody(p.descriptionHtml ?? "")
      const seoD = p.seo?.description ? rewriteSeo(p.seo.description) : p.seo?.description
      const textChanged = body !== (p.descriptionHtml ?? "")
      const seoChanged = !!p.seo?.description && seoD !== p.seo.description
      const left = /book[^.<]{0,40}Tk ?(200|500|700)\b/i.exec(body) ?? /Tk ?(200|700)\b[^.<]{0,40}(book|booking)/i.exec(body)
      report.push({ handle: p.handle, prices: vs.length, text: textChanged, seo: seoChanged, leftover: left ? left[0] : undefined })
      if (dryRun) continue
      if (vs.length) {
        const variants = vs.map((x) => {
          const price = Number(x.price), cmp = Number(x.compareAtPrice ?? 0)
          // the full price must stay as compare-at; very old items had none (full = 2 × booking)
          return { id: x.id, price: String(BOOKING), ...(cmp > price ? {} : { compareAtPrice: String(price * 2) }) }
        })
        const r = await shopifyGql(ctx, `mutation($id: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $id, variants: $v) { userErrors { message } } }`, { id: p.id, v: variants })
        const errs = r?.productVariantsBulkUpdate?.userErrors ?? []
        if (errs.length) throw new Error(`${p.handle}: ${errs.map((e: any) => e.message).join("; ")}`)
      }
      if (textChanged || seoChanged) {
        const input: any = { id: p.id }
        if (textChanged) input.descriptionHtml = body
        if (seoChanged) input.seo = { title: p.seo?.title ?? undefined, description: seoD }
        const r = await shopifyGql(ctx, `mutation($p: ProductUpdateInput!) { productUpdate(product: $p) { userErrors { message } } }`, { p: input })
        const errs = r?.productUpdate?.userErrors ?? []
        if (errs.length) throw new Error(`${p.handle}: ${errs.map((e: any) => e.message).join("; ")}`)
      }
    }
    return { report, next: page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null }
  },
})

// Second switch (Emon, 1 Dec 2026, 22:39): ALL pre-orders become full cash on delivery, no advance. On Shopify the
// price becomes the full price (from compare-at), compare-at is cleared, and the text says pay on delivery.
const COD_BODY_RE = /Book your (\w+) today by paying only the delivery charge \(Tk 90 inside Dhaka, Tk 130 outside Dhaka\)\. It reaches you in ([^.<]+?), and you pay the price on delivery\./g
export function codBody(html: string) {
  return rewriteBody(html).replace(COD_BODY_RE, (_m, what, when) => `Order your ${what} today with cash on delivery, no advance needed. It reaches you in ${when}, and you pay the rider when it arrives.`)
}
export function codSeo(text: string) {
  return rewriteSeo(text).replace(/Pre-order: book with just the delivery charge, pay the price on delivery in ([^.]+)\./g, (_m, when) => `Pre-order with cash on delivery, no advance. Arrives in ${when}.`)
}

export const toCod = action({
  args: { dryRun: v.boolean(), after: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, { dryRun, after, limit }) => {
    await ctx.runQuery(internal.pathao.checkPerm, { perm: "settings.manage" })
    const take = Math.min(limit ?? 25, 50)
    const d = await shopifyGql(ctx, `query($after: String, $n: Int!) { products(first: $n, after: $after, query: "tag:pre-order") { pageInfo { hasNextPage endCursor }
      nodes { id handle tags descriptionHtml seo { title description } variants(first: 100) { nodes { id price compareAtPrice } } } } }`, { after: after ?? null, n: take })
    const page = d.products
    const report: { handle: string; prices: number; text: boolean; noFull?: boolean }[] = []
    for (const p of page.nodes) {
      const vs = (p.variants.nodes as any[]).filter((x) => Number(x.compareAtPrice ?? 0) > Number(x.price))
      const noFull = (p.variants.nodes as any[]).some((x) => !(Number(x.compareAtPrice ?? 0) > Number(x.price)) && Number(x.price) <= 700)
      const body = codBody(p.descriptionHtml ?? "")
      const seoD = p.seo?.description ? codSeo(p.seo.description) : p.seo?.description
      const textChanged = body !== (p.descriptionHtml ?? "")
      const seoChanged = !!p.seo?.description && seoD !== p.seo.description
      report.push({ handle: p.handle, prices: vs.length, text: textChanged, noFull: noFull || undefined })
      if (dryRun) continue
      if (vs.length) {
        const r = await shopifyGql(ctx, `mutation($id: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $id, variants: $v) { userErrors { message } } }`,
          { id: p.id, v: vs.map((x) => ({ id: x.id, price: String(Number(x.compareAtPrice)), compareAtPrice: null })) })
        const errs = r?.productVariantsBulkUpdate?.userErrors ?? []
        if (errs.length) throw new Error(`${p.handle}: ${errs.map((e: any) => e.message).join("; ")}`)
      }
      if (textChanged || seoChanged) {
        const input: any = { id: p.id }
        if (textChanged) input.descriptionHtml = body
        if (seoChanged) input.seo = { title: p.seo?.title ?? undefined, description: seoD }
        const r = await shopifyGql(ctx, `mutation($p: ProductUpdateInput!) { productUpdate(product: $p) { userErrors { message } } }`, { p: input })
        const errs = r?.productUpdate?.userErrors ?? []
        if (errs.length) throw new Error(`${p.handle}: ${errs.map((e: any) => e.message).join("; ")}`)
      }
    }
    return { report, next: page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null }
  },
})
