// Pay in advance (Emon, 12 Dec 2026): paid orders reach the customer far more often than cash on delivery, but only
// about 1 in 25 people who opened Shopify's own checkout finished paying (long address form, two delivery options).
// Now the website asks for the same three things as the cash-on-delivery form (phone, name, address), sends them here,
// and Ops makes a Shopify checkout (draft order) with the address already filled, the online-payment discount code
// (ADVANCE6) and the flat Tk 90 delivery. The customer lands on the payment step and only has to pay.
import { httpAction } from "./_generated/server"
import { shopifyGql } from "./shopifyStock"
import { normalizePhone } from "./rules"

export const PREPAY_DELIVERY = 90

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } })
const clean = (s: unknown, max: number) => String(s ?? "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max)

/** Only the online-payment codes (ADVANCE…) and the Winter bundle codes (WINTER10/15, 2+ pairs) may be sent from the
 *  website; Shopify still checks which items they fit and how many pairs they need. */
export function prepayCode(raw: unknown): string {
  const c = String(raw ?? "").trim().toUpperCase()
  return /^(ADVANCE|WINTER)[A-Z0-9]{0,12}$/.test(c) ? c : "ADVANCE6"
}

/** Best guess at the district for Shopify's "City" box: the last part of the address that isn't a number. */
export function cityFromAddress(address: string): string {
  if (/dhaka/i.test(address)) return "Dhaka"
  const parts = address.split(/[,،।\n]/).map((p) => p.trim()).filter((p) => p && !/^[\d\s\-+]+$/.test(p))
  const last = parts[parts.length - 1] ?? ""
  return last.replace(/\b(bangladesh|sadar|district|zila|jela)\b/gi, "").trim().slice(0, 40) || "Bangladesh"
}

export function splitName(name: string) {
  const parts = name.split(" ").filter(Boolean)
  return parts.length > 1 ? { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] } : { firstName: name, lastName: "-" }
}

export const prepayCheckoutHttp = httpAction(async (ctx, req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  try {
    const text = await req.text()
    if (text.length > 8000) return json({ ok: false, error: "Too big" }, 413)
    const b = JSON.parse(text)
    const raw = Array.isArray(b.items) ? b.items.slice(0, 10) : []
    const items = raw
      .map((it: any) => ({ id: String(it?.variant_id ?? it?.variantId ?? "").replace(/\D/g, ""), qty: Math.min(10, Math.max(1, Math.floor(Number(it?.quantity ?? 1) || 1))) }))
      .filter((it: { id: string }) => it.id)
    if (!items.length) return json({ ok: false, error: "Please choose your size again." }, 400)
    const name = clean(b.name, 80)
    const phone = normalizePhone(String(b.phone ?? ""))
    const address = clean(b.address, 250)
    const emailRaw = clean(b.email, 120).toLowerCase()
    const email = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(emailRaw) ? emailRaw : ""
    if (!/^01[3-9]\d{8}$/.test(phone)) return json({ ok: false, error: "Please give a valid mobile number, like 01712345678.", field: "phone" }, 400)
    if (name.length < 2) return json({ ok: false, error: "Please write your name.", field: "name" }, 400)
    if (address.length < 8) return json({ ok: false, error: "Please write your area, thana and district.", field: "address" }, 400)

    const d = await shopifyGql(ctx, `query($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id title availableForSale product { title tags } } } }`, { ids: items.map((i: { id: string }) => `gid://shopify/ProductVariant/${i.id}`) })
    const found = (d?.nodes ?? []).filter(Boolean)
    if (found.length !== items.length) return json({ ok: false, error: "This size was not found. Please choose it again." }, 404)
    const out = found.find((v: any) => !v.availableForSale)
    if (out) return json({ ok: false, error: `${out.product.title} (${out.title}) just sold out.` }, 409)
    if (found.some((v: any) => (v.product.tags ?? []).map((t: string) => t.toLowerCase()).includes("pre-order"))) {
      return json({ ok: false, error: "Pre-orders are booked from their own button on the product page." }, 400)
    }

    const extra: { key: string; value: string }[] = []
    if (b.attrs && typeof b.attrs === "object") {
      for (const [k, val] of Object.entries(b.attrs as Record<string, unknown>).slice(0, 12)) {
        if (typeof val === "string" && val && /^[a-z_ ]{2,30}$/i.test(k)) extra.push({ key: k, value: val.slice(0, 900) })
      }
    }
    const { firstName, lastName } = splitName(name)
    const addr = { firstName, lastName, phone: "+88" + phone, address1: address, city: cityFromAddress(address), countryCode: "BD" }
    const code = prepayCode(b.code)
    const input: any = {
      lineItems: items.map((i: { id: string; qty: number }) => ({ variantId: `gid://shopify/ProductVariant/${i.id}`, quantity: i.qty })),
      discountCodes: [code],
      shippingLine: { title: "Delivery anywhere in Bangladesh", priceWithCurrency: { amount: String(PREPAY_DELIVERY), currencyCode: "BDT" } },
      shippingAddress: addr,
      billingAddress: addr,
      phone: "+88" + phone,
      ...(email ? { email } : {}),
      tags: ["prepay-form", "pay-in-advance"],
      customAttributes: [{ key: "Name", value: name }, { key: "Phone", value: phone }, { key: "Full Address", value: address }, { key: "Payment", value: "Pay in advance (online)" }, ...extra],
      note: `Pay in advance from the website form. Full address: ${address}`,
    }
    const r = await shopifyGql(ctx, `mutation($input: DraftOrderInput!) { draftOrderCreate(input: $input) { draftOrder { id invoiceUrl totalPriceSet { shopMoney { amount } } totalDiscountsSet { shopMoney { amount } } } userErrors { field message } } }`, { input })
    const res = r?.draftOrderCreate
    if (res?.userErrors?.length) return json({ ok: false, error: res.userErrors.map((e: any) => e.message).join("; ") }, 400)
    return json({
      ok: true,
      url: res.draftOrder.invoiceUrl,
      total: Number(res.draftOrder.totalPriceSet?.shopMoney?.amount ?? 0),
      discount: Number(res.draftOrder.totalDiscountsSet?.shopMoney?.amount ?? 0),
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return json({ ok: false, error: "Could not open the payment page. Please try again, or choose cash on delivery.", detail: msg.slice(0, 300) }, 500)
  }
})
