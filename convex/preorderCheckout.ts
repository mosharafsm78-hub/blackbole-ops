// Pre-order checkout (Emon, 1 Dec 2026). Every pre-order on the website (China, Bangladesh-made, women's, watches) is
// booked by paying ONLY the delivery charge now: Tk 90 anywhere in Bangladesh (Tk 130 outside Dhaka until 12 Dec 2026). The whole product price is
// collected on delivery. China pre-orders can instead be paid in full now: price −15% plus the same delivery charge,
// and nothing is collected on delivery.
// The website calls this endpoint; Ops builds a Shopify checkout (draft order) with exactly those amounts and sends
// the customer to it. Prices always come from Shopify, never from the browser.
// (Until 30 Nov 2026 China pre-orders were booked with a flat Tk 200 and the Tk 90 delivery was collected on delivery.)
import { httpAction } from "./_generated/server"
import { shopifyGql } from "./shopifyStock"

export const PRE_FULL_OFF = 0.15
/** Delivery charge = the booking money: inside Dhaka / outside Dhaka. */
export const PRE_DELIVERY = { dhaka: 90, outside: 90 } as const
export type PreZone = keyof typeof PRE_DELIVERY

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } })
const fmt = (n: number) => `Tk ${Math.round(n).toLocaleString("en-IN")}`

/** China pre-order = tagged pre-order with a China supplier tag (or made-in-china), not made-in-bangladesh, not a delivery-charge booking. */
export function isChinaPreorder(tags: string[], preFee: unknown): boolean {
  const t = tags.map((x) => x.toLowerCase())
  if (!t.includes("pre-order") || t.includes("made-in-bangladesh") || preFee) return false
  return t.some((x) => x.startsWith("supplier-") || x === "made-in-china")
}

/** Any pre-order booked online (not a "drop" sold as full cash on delivery). */
export function isBookablePreorder(tags: string[]): boolean {
  const t = tags.map((x) => x.toLowerCase())
  return t.includes("pre-order") && !t.includes("preorder-cod")
}

/** Full product price of a pre-order: the compare-at price (very old items: twice the Shopify price). */
export function preorderFullPrice(price: number, compareAt: number) {
  return compareAt > price ? compareAt : price * 2
}

/** What the customer pays now (delivery charge, or the paid-in-full price) and what the rider collects, for one unit. */
export function preorderAmounts(price: number, compareAt: number, mode: "book" | "full", zone: PreZone = "dhaka") {
  const full = preorderFullPrice(price, compareAt)
  const shipping = PRE_DELIVERY[zone]
  if (mode === "full") {
    const unit = Math.round(full * (1 - PRE_FULL_OFF))
    return { full, unit, shipping, dueOnDelivery: 0 }
  }
  // booking: the product line is Tk 0 now (its full price is noted on the line); only the delivery charge is paid
  return { full, unit: 0, shipping, dueOnDelivery: full }
}

export const preorderCheckoutHttp = httpAction(async (ctx, req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  try {
    const text = await req.text()
    if (text.length > 5000) return json({ ok: false, error: "Too big" }, 413)
    const b = JSON.parse(text)
    const mode: "book" | "full" = b.mode === "full" ? "full" : "book"
    const zone: PreZone = b.zone === "outside" ? "outside" : "dhaka"
    const variantNum = String(b.variantId ?? "").replace(/\D/g, "")
    const qty = Math.min(3, Math.max(1, Math.floor(Number(b.qty) || 1)))
    if (!variantNum) return json({ ok: false, error: "Choose a size first" }, 400)
    const preDays = String(b.preDays ?? "15–20").slice(0, 20)

    const d = await shopifyGql(ctx, `query($id: ID!) { productVariant(id: $id) { id sku price compareAtPrice availableForSale product { title tags metafield(namespace: "bb26", key: "pre_fee") { value } } } }`, { id: `gid://shopify/ProductVariant/${variantNum}` })
    const v = d?.productVariant
    if (!v) return json({ ok: false, error: "This size was not found" }, 404)
    if (!v.availableForSale) return json({ ok: false, error: "That size is sold out" }, 409)
    const tags: string[] = v.product.tags ?? []
    if (!isBookablePreorder(tags)) return json({ ok: false, error: "Not available for this product" }, 400)
    const china = isChinaPreorder(tags, v.product.metafield?.value)
    if (mode === "full" && !china) return json({ ok: false, error: "Paying in full is only for China pre-orders" }, 400)

    const a = preorderAmounts(Number(v.price), Number(v.compareAtPrice ?? 0), mode, zone)
    const where = "anywhere in Bangladesh" // flat Tk 90 since 12 Dec 2026
    const attrs: { key: string; value: string }[] = [{ key: "Pre-order", value: `Arrives in ${preDays} days` }, { key: "Full price", value: fmt(a.full) }]
    if (mode === "full") attrs.push({ key: "Paid in full", value: `15% off · ${fmt(a.unit)}` }, { key: "Due on delivery", value: "Tk 0 (paid in full)" })
    else attrs.push({ key: "Due on delivery", value: fmt(a.full) })
    // the shopper's ad link (utm_*, fbclid, landing page) goes on the order so Ops can match it to the Meta campaign
    const extra: { key: string; value: string }[] = []
    if (b.attrs && typeof b.attrs === "object") {
      for (const [k, val] of Object.entries(b.attrs as Record<string, unknown>).slice(0, 12)) {
        if (typeof val === "string" && val && /^[a-z_ ]{2,30}$/i.test(k)) extra.push({ key: k, value: val.slice(0, 900) })
      }
    }
    const input: any = {
      lineItems: [{
        variantId: v.id, quantity: qty, customAttributes: attrs,
        // booking: the pair is Tk 0 now, its full price is paid on delivery. Pay in full: the full price is shown crossed
        // out with a "15% off" discount, so the customer sees the saving
        ...(mode === "full" ? {
          priceOverride: { amount: String(a.full), currencyCode: "BDT" },
          appliedDiscount: { title: "15% off · paid in full", description: "15% off for paying in full", valueType: "FIXED_AMOUNT", value: a.full - a.unit },
        } : { priceOverride: { amount: "0", currencyCode: "BDT" } }),
      }],
      shippingLine: { title: mode === "full" ? `Delivery (${where})` : `Delivery charge ${where} (booking, paid now)`, priceWithCurrency: { amount: String(a.shipping), currencyCode: "BDT" } },
      tags: ["pre-order", "pre-order-delivery-advance", ...(china ? ["china-pre-order"] : []), mode === "full" ? "pre-order-paid-full" : "pre-order-booking"],
      customAttributes: [{ key: "Pre-order payment", value: mode === "full" ? "Paid in full (15% off)" : `Delivery charge only (${where})` }, ...extra],
      note: mode === "full"
        ? `Pre-order paid in full: ${fmt(a.unit * qty)} + ${fmt(a.shipping)} delivery (${where}). Nothing to collect on delivery.`
        : `Pre-order booking: delivery charge ${fmt(a.shipping)} (${where}) paid. Collect ${fmt(a.full * qty)} on delivery.`,
      allowDiscountCodesInCheckout: false,
    }
    const r = await shopifyGql(ctx, `mutation($input: DraftOrderInput!) { draftOrderCreate(input: $input) { draftOrder { id invoiceUrl totalPriceSet { shopMoney { amount } } } userErrors { field message } } }`, { input })
    const res = r?.draftOrderCreate
    if (res?.userErrors?.length) return json({ ok: false, error: res.userErrors.map((e: any) => e.message).join("; ") }, 400)
    return json({ ok: true, url: res.draftOrder.invoiceUrl, total: Number(res.draftOrder.totalPriceSet?.shopMoney?.amount ?? 0) })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return json({ ok: false, error: msg.includes("ACCESS_DENIED") ? "Checkout is not set up yet" : "Could not start checkout. Please try again.", detail: msg.slice(0, 300) }, 500)
  }
})
