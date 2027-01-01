import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { api, internal } from "../../convex/_generated/api"
import type { Id } from "../../convex/_generated/dataModel"
import { cleanSize, leadTime, leadsFromCsv, successCounts } from "../../convex/tiktokLeads"

/** 1 Jan 2027: TikTok COD form leads become Pending orders tagged TikTok (Emon). */
const makeT = () => convexTest(schema, import.meta.glob("../../convex/**/*.*s"))

const CSV = `\uFEFFlead_id,created_time,ad_id,ad_name,adgroup_id,adgroup_name,campaign_id,campaign_name,form_id,form_name,Address,City,Name,Phone number,Your shoe size,AI-generated overview
9001,2027-01-01 11:35:39(UTC+00:00),1,Olive Fajr VO 23s,2,BD 18+,1886164899568049,Olive Fly-Knit | Fajr VO | COD Form,7724651645497262354,Olive Fly-Knit COD Order Form Copy,"House 49, Shah Ali bag , mirpur 1 ",Dhaka,Riazul Test ,+880 1711-000001,42,
9002,2027-01-01 11:30:49(UTC+00:00),1,Olive Fajr VO 23s,2,BD 18+,1886164899568049,Olive Fly-Knit | Fajr VO | COD Form,7724651645497262354,Olive Fly-Knit COD Order Form Copy,Dhaka ,Dhaka,Fifat Test,+880 1711-000002,,
9003,2027-01-01 11:01:41(UTC+00:00),1,Olive Fajr VO 23s,2,BD 18+,1886164899568049,Olive Fly-Knit | Fajr VO | COD Form,9999,New Loafer Form,Road 5 Agrabad,Chattogram,New Form Test,+880 1711-000003,41,
`

async function setup() {
  const t = makeT()
  const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
  const as = t.withIdentity({ subject: `${userId}|s1` })
  await as.mutation(api.team.claim, { name: "Emon" })
  await as.mutation(api.team.saveLocation, { name: "BlackBole CTG Warehouse", isDefault: true, active: true })
  const dhaka = await as.mutation(api.team.saveLocation, { name: "BlackBole Dhaka Warehouse", isDefault: false, active: true }) as Id<"locations">
  await as.mutation(api.catalog.saveProduct, { name: "BlackBole Zapatillas Fly-Knit Mesh Sneaker - Olive", active: true, variants: [
    { sku: "BB-SN-ZFKM-OLIVE-42", title: "42", weightKg: 0.3, price: 1580, purchasePrice: 700, active: true },
  ] })
  return { t, as, dhaka }
}

describe("TikTok lead file", () => {
  it("reads the form columns, quoted commas and the UTC time", () => {
    const leads = leadsFromCsv(CSV)
    expect(leads).toHaveLength(3)
    expect(leads[0]).toMatchObject({ leadId: "9001", name: "Riazul Test", phone: "+880 1711-000001", address: "House 49, Shah Ali bag , mirpur 1", city: "Dhaka", size: "42", formId: "7724651645497262354" })
    expect(leads[0].createdAt).toBe(Date.UTC(2027, 0, 1, 11, 35, 39))
    expect(leadTime("2027-01-01 11:35:39(UTC+06:00)")).toBe(Date.UTC(2027, 0, 1, 5, 35, 39))
    expect(cleanSize("Size ৪৩")).toBe("43")
  })
})

describe("TikTok leads → Pending orders", () => {
  it("places a Pending TikTok order, skips repeats, lists problems and counts success", async () => {
    const { t, as, dhaka } = await setup()
    const [a, b, c] = leadsFromCsv(CSV)
    expect(await t.mutation(internal.tiktokLeads.placeLead, { lead: a })).toBe("ordered")
    const o = (await t.run((ctx) => ctx.db.query("orders").withIndex("by_external", (q) => q.eq("externalId", "tiktok:9001")).unique()))!
    expect(o).toMatchObject({ status: "pending", source: "TikTok", phone: "01711000001", locationId: dhaka, deliveryFee: 90, total: 1670, paymentMethod: "Cash On Delivery" })
    expect(o.items[0].sku).toBe("BB-SN-ZFKM-OLIVE-42")
    expect(o.customerNote).toContain("call to confirm")
    // the same lead again (next pull) does nothing
    expect(await t.mutation(internal.tiktokLeads.placeLead, { lead: a })).toBe("known")
    // a second lead from the same phone within 5 days is skipped, not ordered twice
    expect(await t.mutation(internal.tiktokLeads.placeLead, { lead: { ...a, leadId: "9009" } })).toBe("skipped")
    // no size → problem; unknown form → problem (no product guessed)
    expect(await t.mutation(internal.tiktokLeads.placeLead, { lead: b })).toBe("problem")
    expect(await t.mutation(internal.tiktokLeads.placeLead, { lead: c })).toBe("problem")
    const view = await as.query(api.tiktokLeads.overview, {})
    expect(view!.totals).toMatchObject({ total: 1, waiting: 1, confirmed: 0 })
    expect(view!.recent.map((r) => r.result).sort()).toEqual(["ordered", "problem", "problem", "skipped"])
    expect(view!.hasToken).toBe(false)
    // nothing runs without a token
    expect(await t.action(internal.tiktokLeads.pull, {})).toEqual({ ran: false })
  })

  it("tags orders placed by hand so they count", async () => {
    const { t, as, dhaka } = await setup()
    const v = (await t.run((ctx) => ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", "BB-SN-ZFKM-OLIVE-42")).unique()))!
    const r = await as.mutation(api.orders.create, {
      source: "TikTok", customerName: "Md Test", phone: "01711000005", address: "Gulshan 2, Road 41, Dhaka", locationId: dhaka, deliveryType: "regular",
      items: [{ variantId: v._id, qty: 1, price: 1580, discount: 0 }], discount: 0, deliveryFee: 90, advanceAmount: 0, advanceMethod: "bKash", approve: false,
    })
    await t.mutation(internal.tiktokLeads.tagExisting, { items: [{ invoiceNo: r.invoiceNo, leadId: "7001", leadAt: 0, formId: "f", formName: "Form", campaignName: "COD Form v2", size: "42" }] })
    const view = await as.query(api.tiktokLeads.overview, {})
    expect(view!.totals.total).toBe(1)
    expect(view!.campaigns[0].name).toBe("COD Form v2")
    // the lead itself is now known
    expect(await t.mutation(internal.tiktokLeads.placeLead, { lead: { ...leadsFromCsv(CSV)[0], leadId: "7001" } })).toBe("known")
  })

  it("links an order placed by hand with the TikTok tag instead of skipping it", async () => {
    const { t, as, dhaka } = await setup()
    const v = (await t.run((ctx) => ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", "BB-SN-ZFKM-OLIVE-42")).unique()))!
    const mk = (phone: string, source: string) => as.mutation(api.orders.create, {
      source, customerName: "Hand", phone, address: "Road 5, Mymensingh sadar", locationId: dhaka, deliveryType: "regular",
      items: [{ variantId: v._id, qty: 1, price: 1580, discount: 0 }], discount: 0, deliveryFee: 90, advanceAmount: 0, advanceMethod: "bKash", approve: false,
    })
    await mk("01711000001", "TikTok")
    await mk("01711000002", "Facebook")
    const [a] = leadsFromCsv(CSV)
    const lead = { ...a, createdAt: Date.now() - 3600000 }
    expect(await t.mutation(internal.tiktokLeads.placeLead, { lead })).toBe("ordered")
    expect(await t.run((ctx) => ctx.db.query("orders").withIndex("by_external", (q) => q.eq("externalId", "tiktok:9001")).unique())).toMatchObject({ customerName: "Hand" })
    expect(await t.run((ctx) => ctx.db.query("orders").collect())).toHaveLength(2) // no second order
    // a Facebook order by the same number is not this lead: skipped, not linked
    expect(await t.mutation(internal.tiktokLeads.placeLead, { lead: { ...lead, leadId: "9100", phone: "01711000002" } })).toBe("skipped")
    expect((await as.query(api.tiktokLeads.overview, {}))!.totals.total).toBe(1)
  })

  it("counts success by status", () => {
    const s = (st: string) => ({ status: st as any })
    expect(successCounts([s("pending"), s("cancelled"), s("approved"), s("delivered_paid"), s("returned"), s("in_transit")]))
      .toEqual({ total: 6, waiting: 1, cancelled: 1, confirmed: 4, onTheWay: 2, delivered: 1, returned: 1 })
  })
})
