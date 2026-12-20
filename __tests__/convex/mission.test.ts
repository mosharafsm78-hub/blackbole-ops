import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { api, internal } from "../../convex/_generated/api"
import type { Id } from "../../convex/_generated/dataModel"
import { byProduct, sumMission } from "../../convex/mission"

/** Operation Delta Force: mission orders ship from Dhaka on the mission's own Pathao account; nothing else changes. */
const makeT = () => convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
const today = () => new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 10)

async function setup() {
  const t = makeT()
  const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
  const as = t.withIdentity({ subject: `${userId}|s1` })
  await as.mutation(api.team.claim, { name: "Emon" })
  const ctg = (await as.query(api.team.listLocations, {})).find((l) => l.isDefault)!._id as Id<"locations">
  const dhaka = (await as.mutation(api.team.saveLocation, { name: "BlackBole Dhaka Warehouse", isDefault: false, active: true })) as Id<"locations">
  const ctgPartner = await as.mutation(api.partners.save, { name: "Pathao Ctg", provider: "pathao", locationId: ctg, pathaoStoreId: 65507, isExchange: false, active: true, useOwnCredentials: false })
  const dhkPartner = await as.mutation(api.partners.save, { name: "Pathao Dhaka", provider: "pathao", locationId: dhaka, pathaoStoreId: 328179, isExchange: false, active: true, useOwnCredentials: false })
  const mk = async (name: string, sku: string) => (await as.mutation(api.purchasing.createProductWithSizes, {
    name, category: "Sneakers", price: 1580, purchasePrice: 450, weightKg: 0.5, attrLabel: "Size", variants: [{ title: "41", sku }],
  }))
  const knit = await mk("Fly-Knit Mesh Sneaker", "BB-SN-ZFKM-OLIVE-41")
  const loafer = await mk("Cohagen Loafer", "BB-CO-41")
  const knitVar = knit.variants[0].variantId as Id<"variants">
  const loaferVar = loafer.variants[0].variantId as Id<"variants">
  const knitProduct = (await t.run((ctx) => ctx.db.get(knitVar)))!.productId
  return { t, as, ctg, dhaka, ctgPartner, dhkPartner, knitVar, loaferVar, knitProduct }
}

const order = (as: any, locationId: Id<"locations">, items: { variantId: Id<"variants">; qty: number }[], phone = "01711000000") =>
  as.mutation(api.orders.create, {
    source: "Facebook", customerName: "Rahim", phone, address: "House 1, Road 2, Uttara Sector 7", locationId,
    deliveryType: "regular", items: items.map((i) => ({ ...i, price: 1580, discount: 0 })), discount: 0, deliveryFee: 90, advanceAmount: 0, advanceMethod: "bKash", approve: false,
  })

describe("Operation Delta Force", () => {
  it("routes only-mission orders to Dhaka; uses the mission Pathao only once it has a login and store", async () => {
    const { t, as, ctg, dhaka, dhkPartner, ctgPartner, knitVar, loaferVar, knitProduct } = await setup()
    await as.mutation(api.mission.saveConfig, { active: true, productIds: [knitProduct], locationId: dhaka, startDay: today() })
    const mp = await as.mutation(api.mission.ensurePartner, {})

    // mission Pathao not connected yet: Dhaka warehouse, Dhaka's usual Pathao
    const a = await order(as, ctg, [{ variantId: knitVar, qty: 1 }])
    let o = (await t.run((ctx) => ctx.db.get(a.orderId as Id<"orders">)))!
    expect(o).toMatchObject({ locationId: dhaka, deliveryPartnerId: dhkPartner, mission: "delta" })

    // the mission partner is never anyone's default
    const plain = await order(as, dhaka, [{ variantId: loaferVar, qty: 1 }], "01711000001")
    o = (await t.run((ctx) => ctx.db.get(plain.orderId as Id<"orders">)))!
    expect(o.deliveryPartnerId).toBe(dhkPartner)
    expect(o.mission).toBeUndefined()

    // half-filled login is refused, nothing saved
    await expect(as.mutation(api.mission.savePartnerLogin, { clientId: "id-only" })).rejects.toThrow()
    // login + store saved: now mission orders go on the mission's own Pathao account
    await as.mutation(api.mission.savePartnerLogin, { env: "production", clientId: "c", clientSecret: "s", username: "u@x.com", password: "p" })
    expect((await as.query(api.mission.config, {}))!.partner).toMatchObject({ ready: false, login: "Live · u@x.com" })
    await as.mutation(api.mission.savePartnerLogin, { pathaoStoreId: 999001 })
    expect((await as.query(api.mission.config, {}))!.partner).toMatchObject({ ready: true, storeId: 999001 })

    const b = await order(as, ctg, [{ variantId: knitVar, qty: 2 }], "01711000002")
    o = (await t.run((ctx) => ctx.db.get(b.orderId as Id<"orders">)))!
    expect(o).toMatchObject({ locationId: dhaka, deliveryPartnerId: mp, mission: "delta", courier: "pathao" })
    const g = await t.mutation(internal.orders.internalGet, { id: b.orderId as Id<"orders"> })
    expect(g).toMatchObject({ pathaoStoreId: 999001, partnerId: mp })

    // mixed order: counted for the mission, but keeps its usual route
    const c = await order(as, ctg, [{ variantId: knitVar, qty: 1 }, { variantId: loaferVar, qty: 1 }], "01711000003")
    o = (await t.run((ctx) => ctx.db.get(c.orderId as Id<"orders">)))!
    expect(o).toMatchObject({ locationId: ctg, deliveryPartnerId: ctgPartner, mission: "delta" })

    // page numbers
    const ov: any = await as.query(api.mission.overview, {})
    expect(ov.totals.orders).toBe(3)
    expect(ov.totals.pairs).toBe(5)
    expect(ov.now.waiting).toBe(3)
    expect(ov.stock[0].sizes[0]).toMatchObject({ sku: "BB-SN-ZFKM-OLIVE-41", ordered: 4, open: 4 })
    expect(ov.stock[0].all).toMatchObject({ orders: 3, pairs: 4, waiting: 3 })
    expect(ov.stock[0].today.orders).toBe(3)
    expect(ov.hours.reduce((t: number, h: any) => t + h.orders, 0)).toBe(3)
    await as.mutation(api.orders.changeStatus, { ids: [c.orderId as Id<"orders">], to: "cancelled", reason: "Customer changed mind" } as any)
    const ov2: any = await as.query(api.mission.overview, {})
    expect(ov2.totals.cancelled).toBe(1)
    expect(ov2.reasons).toEqual([{ reason: "Customer changed mind", n: 1 }])
    expect(ov2.stock[0].sizes[0]).toMatchObject({ ordered: 4, open: 3, cancelled: 1 })

    // status sync and money sync know the mission account
    const rows = await t.mutation(internal.orders.shippedForSync, {})
    expect(rows).toEqual([])
    const own = await t.query(internal.pathao.ownLoginPartners, {})
    expect(own).toEqual([mp])

    // a product taken off the list takes its orders off the mission
    await as.mutation(api.mission.saveConfig, { active: true, productIds: [], locationId: dhaka, startDay: today() })
    expect(((await as.query(api.mission.overview, {})) as any).totals.orders).toBe(0)
  })

  it("no mission set up: orders are made exactly as before", async () => {
    const { t, as, ctg, ctgPartner, knitVar } = await setup()
    const a = await order(as, ctg, [{ variantId: knitVar, qty: 1 }])
    const o = (await t.run((ctx) => ctx.db.get(a.orderId as Id<"orders">)))!
    expect(o).toMatchObject({ locationId: ctg, deliveryPartnerId: ctgPartner })
    expect(o.mission).toBeUndefined()
  })

  it("profit counts only finished mission orders", () => {
    const report = {
      sync: null,
      orders: [
        { id: "a", outcome: "delivered", revenue: 1670, cogs: 450, courier: 90, packaging: 57, meta: 300, profit: 773, value: 1670, productCost: 450 },
        { id: "b", outcome: "returned", revenue: 0, cogs: 0, courier: 50, packaging: 57, meta: 300, profit: -407, value: 1670, productCost: 450 },
        { id: "c", outcome: "open", revenue: 0, cogs: 0, courier: 0, packaging: 0, meta: 300, profit: null, value: 1670, productCost: 450 },
        { id: "x", outcome: "delivered", revenue: 9999, cogs: 0, courier: 0, packaging: 0, meta: 0, profit: 9999, value: 9999, productCost: 0 },
      ],
    }
    const s = sumMission(report, new Set(["a", "b", "c"]))
    expect(s).toMatchObject({ orders: 3, delivered: 1, returned: 1, inProgress: 1, profit: 366, meta: 600, revenue: 1670, perDelivered: 366 })
    expect(s.held).toMatchObject({ orders: 1, meta: 300, value: 1670 })
    const bp = byProduct(report, [
      { id: "a", lines: [{ p: "olive", value: 1000 }, { p: "blue", value: 1000 }] },
      { id: "b", lines: [{ p: "olive", value: 1580 }] },
      { id: "c", lines: [{ p: "blue", value: 1680 }] },
    ])
    expect(bp.olive).toMatchObject({ delivered: 1, returned: 1, profit: Math.round(773 / 2 - 407), meta: 450 })
    expect(bp.blue).toMatchObject({ delivered: 1, returned: 0, profit: Math.round(773 / 2), heldMeta: 300 })
  })
})
