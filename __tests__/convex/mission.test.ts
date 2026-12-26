import { convexTest } from "convex-test"
import { afterEach, describe, expect, it, vi } from "vitest"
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

  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  it("scan to In Transit books a mission order on the mission's Pathao account, never the main one", async () => {
    vi.useFakeTimers()
    const { t, as, ctg, dhaka, dhkPartner, knitVar, loaferVar, knitProduct } = await setup()
    await t.run((ctx) => ctx.db.insert("settings", { key: "pathao", value: { env: "production", clientId: "MAIN", clientSecret: "MAIN", username: "main@x.com", password: "m" } }))
    await as.mutation(api.mission.saveConfig, { active: true, productIds: [knitProduct], locationId: dhaka, startDay: today() })
    // order came in before the mission account was connected: it got Dhaka's usual Pathao
    const early = await order(as, ctg, [{ variantId: knitVar, qty: 1 }], "01711000010")
    expect((await t.run((ctx) => ctx.db.get(early.orderId as Id<"orders">)))!.deliveryPartnerId).toBe(dhkPartner)
    const mp = await as.mutation(api.mission.ensurePartner, {})
    await as.mutation(api.mission.savePartnerLogin, { env: "production", clientId: "DELTA", clientSecret: "s", username: "Mosharaf@x.com", password: "p" })
    await as.mutation(api.mission.savePartnerLogin, { pathaoStoreId: 528868 })
    // a mixed order whose other pair is in Dhaka also ships from Dhaka on the mission account
    await as.mutation(api.stockCheck.addTestStock, { items: [{ variantId: loaferVar, locationId: dhaka, qty: 3 }] })
    const mixed = await order(as, ctg, [{ variantId: knitVar, qty: 1 }, { variantId: loaferVar, qty: 1 }], "01711000011")
    expect((await t.run((ctx) => ctx.db.get(mixed.orderId as Id<"orders">)))!).toMatchObject({ locationId: dhaka, deliveryPartnerId: mp })

    const calls: { url: string; body: any; auth: string }[] = []
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      const body = init?.body ? JSON.parse(init.body) : null
      calls.push({ url, body, auth: String(init?.headers?.Authorization ?? "") })
      if (url.endsWith("/issue-token")) {
        if (body.username !== "mosharaf@x.com") return new Response(JSON.stringify({ message: "The user credentials were incorrect" }), { status: 400 })
        return new Response(JSON.stringify({ access_token: "tok-" + body.client_id, expires_in: 3600 }), { status: 200 })
      }
      if (url.endsWith("/aladdin/api/v1/orders")) return new Response(JSON.stringify({ data: { consignment_id: "DT" + calls.length, order_status: "Pending", delivery_fee: 60 } }), { status: 200 })
      return new Response(JSON.stringify({ data: {} }), { status: 200 })
    })
    for (const id of [early.orderId, mixed.orderId]) await as.mutation(api.orders.changeStatus, { ids: [id as Id<"orders">], to: "approved" })
    const inv = async (id: any) => (await t.run((ctx) => ctx.db.get(id as Id<"orders">)))!.invoiceNo
    await as.mutation(api.orders.fastAction, { codes: [`BB-${await inv(early.orderId)}`, `BB-${await inv(mixed.orderId)}`], to: "in_transit" })
    await t.finishAllScheduledFunctions(vi.runAllTimers)

    const booked = calls.filter((c) => c.url.endsWith("/aladdin/api/v1/orders"))
    expect(booked).toHaveLength(2)
    expect(booked.every((c) => c.body.store_id === 528868)).toBe(true)
    // the main account is used only for address lookup (the same for every merchant), never to book or read mission parcels
    expect(calls.filter((c) => c.auth.includes("tok-MAIN") && !c.url.includes("address-parser"))).toEqual([])
    expect(booked.every((c) => c.auth === "Bearer tok-DELTA")).toBe(true)
    for (const id of [early.orderId, mixed.orderId]) {
      const o = (await t.run((ctx) => ctx.db.get(id as Id<"orders">)))!
      expect(o.deliveryPartnerId).toBe(mp)
      expect(o.consignmentId).toMatch(/^DT/)
    }
    // every mission parcel is on the mission account, so the page lists none as off it
    const ov: any = await as.query(api.mission.overview, {})
    expect(ov.offAccountCount).toBe(0)
  })

  it("Ship from Dhaka moves earlier mission orders and their reserved pairs to the mission warehouse", async () => {
    const { t, as, ctg, dhaka, knitVar, knitProduct } = await setup()
    await as.mutation(api.stockCheck.addTestStock, { items: [{ variantId: knitVar, locationId: ctg, qty: 5 }] })
    const a = await order(as, ctg, [{ variantId: knitVar, qty: 1 }], "01711000020") // before the mission existed
    await as.mutation(api.orders.changeStatus, { ids: [a.orderId as Id<"orders">], to: "approved" })
    await as.mutation(api.mission.saveConfig, { active: true, productIds: [knitProduct], locationId: dhaka, startDay: today() })
    const mp = await as.mutation(api.mission.ensurePartner, {})
    await as.mutation(api.mission.savePartnerLogin, { env: "production", clientId: "c", clientSecret: "s", username: "u@x.com", password: "p" })
    await as.mutation(api.mission.savePartnerLogin, { pathaoStoreId: 528868 })
    let ov: any = await as.query(api.mission.overview, {})
    expect(ov.totals.orders).toBe(1)
    expect(ov.movable).toEqual([a.orderId])
    const r = await as.mutation(api.mission.moveToMission, { ids: ov.movable })
    expect(r.moved).toHaveLength(1)
    const o = (await t.run((ctx) => ctx.db.get(a.orderId as Id<"orders">)))!
    expect(o).toMatchObject({ locationId: dhaka, deliveryPartnerId: mp, status: "approved" })
    const stock = await t.run((ctx) => ctx.db.query("stock").withIndex("by_variant", (q) => q.eq("variantId", knitVar)).collect())
    expect(stock.find((x) => x.locationId === ctg)).toMatchObject({ processing: 0 })
    expect(stock.find((x) => x.locationId === dhaka)).toMatchObject({ processing: 1 })
    ov = await as.query(api.mission.overview, {})
    expect(ov.offAccountCount).toBe(0)
  })

  it("relocate moves stock (fake pairs stay fake) and open orders to the mission warehouse, totals unchanged", async () => {
    const { t, as, ctg, dhaka, knitVar, knitProduct } = await setup()
    await as.mutation(api.stockCheck.addTestStock, { items: [{ variantId: knitVar, locationId: ctg, qty: 6 }] })
    const a = await order(as, ctg, [{ variantId: knitVar, qty: 2 }], "01711000030")
    await as.mutation(api.orders.changeStatus, { ids: [a.orderId as Id<"orders">], to: "approved" })
    const before = await t.run((ctx) => ctx.db.query("stock").withIndex("by_variant_location", (q) => q.eq("variantId", knitVar).eq("locationId", ctg)).unique())
    await as.mutation(api.mission.saveConfig, { active: true, productIds: [knitProduct], locationId: dhaka, startDay: today() })
    const r = await as.mutation(api.mission.relocateToMission, {})
    expect(r.orders).toHaveLength(1)
    const rows = await t.run((ctx) => ctx.db.query("stock").withIndex("by_variant", (q) => q.eq("variantId", knitVar)).collect())
    const c = rows.find((x) => x.locationId === ctg)!, d = rows.find((x) => x.locationId === dhaka)!
    expect({ a: c.available, p: c.processing, v: c.virtual ?? 0 }).toEqual({ a: 0, p: 0, v: 0 })
    expect({ a: d.available, p: d.processing, v: d.virtual ?? 0 }).toEqual({ a: before!.available, p: before!.processing, v: before!.virtual ?? 0 })
    expect((await t.run((ctx) => ctx.db.get(a.orderId as Id<"orders">)))!.locationId).toBe(dhaka)
  })

  it("a new window counts only orders from its start day; earlier orders keep their Pathao account", async () => {
    const { t, as, dhaka, knitVar, knitProduct, ctg } = await setup()
    const yesterday = new Date(Date.now() + 6 * 3600000 - 86400000).toISOString().slice(0, 10)
    await as.mutation(api.mission.saveConfig, { active: true, productIds: [knitProduct], locationId: dhaka, startDay: yesterday })
    const mp = await as.mutation(api.mission.ensurePartner, {})
    await as.mutation(api.mission.savePartnerLogin, { env: "production", clientId: "c", clientSecret: "s", username: "u@x.com", password: "p" })
    await as.mutation(api.mission.savePartnerLogin, { pathaoStoreId: 528868 })
    const a = await order(as, ctg, [{ variantId: knitVar, qty: 1 }], "01711000040")
    await t.run((ctx) => ctx.db.patch(a.orderId as Id<"orders">, { createdAt: Date.now() - 86400000 })) // made yesterday
    const b = await order(as, ctg, [{ variantId: knitVar, qty: 1 }], "01711000041")
    expect(((await as.query(api.mission.overview, {})) as any).totals.orders).toBe(2)
    const r = await t.mutation(internal.mission.setWindow, { startDay: today(), endDay: "2099-01-01" })
    expect(r.cleared).toBe(1)
    const ov: any = await as.query(api.mission.overview, {})
    expect(ov.totals.orders).toBe(1)
    expect(ov.days.map((d: any) => d.day)).toEqual([today()])
    const oa = (await t.run((ctx) => ctx.db.get(a.orderId as Id<"orders">)))!
    expect(oa).toMatchObject({ deliveryPartnerId: mp, locationId: dhaka })
    expect(oa.mission).toBeUndefined()
    expect((await t.run((ctx) => ctx.db.get(b.orderId as Id<"orders">)))!.mission).toBe("delta")
  })

  it("Delta Force tab lists only Approved orders on the mission account; print moves them to Processing", async () => {
    const { t, as, ctg, dhaka, knitVar, loaferVar, knitProduct } = await setup()
    await as.mutation(api.mission.saveConfig, { active: true, productIds: [knitProduct], locationId: dhaka, startDay: today() })
    await as.mutation(api.mission.ensurePartner, {})
    await as.mutation(api.mission.savePartnerLogin, { env: "production", clientId: "c", clientSecret: "s", username: "u@x.com", password: "p" })
    await as.mutation(api.mission.savePartnerLogin, { pathaoStoreId: 528868 })
    const k1 = await order(as, ctg, [{ variantId: knitVar, qty: 1 }], "01711000050")
    const k2 = await order(as, ctg, [{ variantId: knitVar, qty: 1 }], "01711000051")
    const other = await order(as, ctg, [{ variantId: loaferVar, qty: 1 }], "01711000052")
    await as.mutation(api.orders.changeStatus, { ids: [k1.orderId, other.orderId] as Id<"orders">[], to: "approved" })
    const counts: any = await as.query(api.orders.counts, {})
    expect(counts.delta).toBe(1)
    expect(counts.approved).toBe(1) // the Delta Force one moved to its own tab
    const approved: any = await as.query(api.orders.list, { tab: "approved", limit: 50 })
    expect(approved.rows.map((r: any) => r._id)).toEqual([other.orderId])
    const list: any = await as.query(api.orders.list, { tab: "delta", limit: 50 })
    expect(list.rows.map((r: any) => r._id)).toEqual([k1.orderId])
    expect(await as.query(api.orders.sameNumberCount, { tab: "delta" })).toBe(0)
    await as.mutation(api.orders.markPrinted, { ids: [k1.orderId as Id<"orders">] })
    expect((await t.run((ctx) => ctx.db.get(k1.orderId as Id<"orders">)))!.status).toBe("processing")
    expect(((await as.query(api.orders.counts, {})) as any).delta).toBe(0)
    void k2
  })

  it("cash Pathao collected counts every delivered order (not only paid ones); dispatch keeps the booked amount", async () => {
    const { t, as, ctg, dhaka, knitVar, knitProduct } = await setup()
    await as.mutation(api.mission.saveConfig, { active: true, productIds: [knitProduct], locationId: dhaka, startDay: today() })
    const mp = (await as.mutation(api.mission.ensurePartner, {})) as Id<"deliveryPartners">
    const a = await order(as, ctg, [{ variantId: knitVar, qty: 1 }], "01711000101")
    const b = await order(as, ctg, [{ variantId: knitVar, qty: 1 }], "01711000102")
    const c = await order(as, ctg, [{ variantId: knitVar, qty: 1 }], "01711000103")
    const now = Date.now()
    await t.run(async (ctx) => {
      // a: delivered and already on a Pathao invoice; b: delivered, not paid yet, ৳200 paid online first; c: on hold after approval
      await ctx.db.patch(a.orderId as Id<"orders">, { status: "delivered_paid", deliveryPartnerId: mp, consignmentId: "DB1", shippedAt: now, courierCollected: 1670, courierInvoiceId: "INV1", courierPaid: true, courierCost: 70, paidAmount: 1670, due: 0, approvedAt: now })
      await ctx.db.insert("payments", { orderId: a.orderId as Id<"orders">, method: "Cash On Delivery", amount: 1670, byName: "Pathao sync", at: now })
      await ctx.db.patch(b.orderId as Id<"orders">, { status: "delivered_due", deliveryPartnerId: mp, consignmentId: "DB2", shippedAt: now, paidAmount: 1670, due: 0, approvedAt: now })
      await ctx.db.insert("payments", { orderId: b.orderId as Id<"orders">, method: "bKash", amount: 200, byName: "Emon", at: now })
      await ctx.db.insert("payments", { orderId: b.orderId as Id<"orders">, method: "Cash On Delivery", amount: 1470, byName: "Pathao sync", at: now })
      await ctx.db.patch(c.orderId as Id<"orders">, { status: "on_hold", approvedAt: now })
    })
    const ov: any = await as.query(api.mission.overview, {})
    expect(ov.totals.codCollected).toBe(1670 + 1470)
    expect(ov.totals).toMatchObject({ delivered: 2, unpaidParcels: 1, unpaidCash: 1470, confirmed: 2 })
    // orders = confirmed + waiting + cancelled
    expect(ov.todayRow.confirmed + ov.todayRow.waiting + ov.todayRow.cancelled).toBe(ov.todayRow.orders)
    const todayRow = ov.dispatch.rows.find((r: any) => r.day === today())
    expect(todayRow).toMatchObject({ parcels: 2, cod: 1670 + 1470 })
    // Pathao paid parcel a (its sheet not readable): payout added up from the parcel = collected − fee
    expect(ov.account).toMatchObject({ paid: 1, fromParcels: 1, paidAmount: 1600 })
  })

  it("a returned exchange parcel's pair goes into the main warehouse's stock, scanned or marked by hand, without a reason", async () => {
    const { t, as, dhaka, knitVar } = await setup()
    const exDhaka = await t.run((ctx) => ctx.db.insert("locations", { name: "Blackbole Exchange Dhaka", active: true, noCourier: true }))
    const mk = async (phone: string) => {
      const o = await order(as, dhaka, [{ variantId: knitVar, qty: 1 }], phone)
      await t.run(async (ctx) => {
        await ctx.db.patch(o.orderId as Id<"orders">, { locationId: exDhaka, isExchange: true, status: "in_transit", reason: undefined })
        const st = await ctx.db.query("stock").withIndex("by_variant_location", (q) => q.eq("variantId", knitVar).eq("locationId", exDhaka)).unique()
        if (st) await ctx.db.patch(st._id, { inTransit: st.inTransit + 1 })
        else await ctx.db.insert("stock", { variantId: knitVar, locationId: exDhaka, available: -1, processing: 0, inTransit: 1, returning: 0, damaged: 0 })
      })
      return o.orderId as Id<"orders">
    }
    const stockAt = (loc: Id<"locations">) => t.run(async (ctx) => (await ctx.db.query("stock").withIndex("by_variant_location", (q) => q.eq("variantId", knitVar).eq("locationId", loc)).unique())?.available ?? 0)
    const before = await stockAt(dhaka)
    const a = await mk("01711000201")
    const inv = (await t.run((ctx) => ctx.db.get(a)))!.invoiceNo
    const r = await as.mutation(api.orders.fastAction, { codes: [String(inv)], to: "returned" })
    expect(r.errors).toEqual([])
    expect(await stockAt(dhaka)).toBe(before + 1)
    expect(await stockAt(exDhaka)).toBe(-1) // inTransit -1 → available +1, then that pair moved to Dhaka
    // marked Returned by hand, no reason given
    const b = await mk("01711000202")
    const res = await as.mutation(api.orders.changeStatus, { ids: [b], to: "returned" })
    expect(res.errors).toEqual([])
    expect(await stockAt(dhaka)).toBe(before + 2)
  })

  it("after the last counted day, mission products still ship from Dhaka on the mission account, but the page doesn't count them", async () => {
    const { t, as, ctg, dhaka, knitVar, knitProduct } = await setup()
    const day = (n: number) => new Date(Date.now() + 6 * 3600000 + n * 86400000).toISOString().slice(0, 10)
    await as.mutation(api.mission.saveConfig, { active: true, productIds: [knitProduct], locationId: dhaka, startDay: day(-3), endDay: day(-1) })
    const a = await order(as, ctg, [{ variantId: knitVar, qty: 1 }], "01711000301")
    const o = (await t.run((ctx) => ctx.db.get(a.orderId as Id<"orders">)))!
    expect(o).toMatchObject({ locationId: dhaka, mission: "delta" })
    const ov: any = await as.query(api.mission.overview, {})
    expect(ov.totals.orders).toBe(0)
    // re-checking the window keeps it tagged (so it still books on the mission account)
    await as.mutation(api.mission.recheck, {})
    expect((await t.run((ctx) => ctx.db.get(a.orderId as Id<"orders">)))!.mission).toBe("delta")
  })

  it("an edit that leaves only mission products moves the order to the mission warehouse", async () => {
    const { t, as, ctg, dhaka, knitVar, loaferVar, knitProduct } = await setup()
    await as.mutation(api.mission.saveConfig, { active: true, productIds: [knitProduct], locationId: dhaka, startDay: today() })
    const a = await order(as, ctg, [{ variantId: loaferVar, qty: 1 }], "01711000401")
    let o = (await t.run((ctx) => ctx.db.get(a.orderId as Id<"orders">)))!
    expect(o.locationId).toBe(ctg)
    await as.mutation(api.orders.update, {
      id: o._id, customerName: o.customerName, phone: o.phone, address: o.address, locationId: ctg, deliveryType: "regular", source: o.source,
      items: [{ variantId: knitVar, qty: 1, price: 1580, discount: 0 }], keepUnmatched: [], discount: 0, deliveryFee: 90,
    } as any)
    o = (await t.run((ctx) => ctx.db.get(a.orderId as Id<"orders">)))!
    expect(o).toMatchObject({ locationId: dhaka, mission: "delta" })
  })

  it("no mission set up: orders are made exactly as before", async () => {
    const { t, as, ctg, ctgPartner, knitVar } = await setup()
    expect(((await as.query(api.orders.counts, {})) as any).delta).toBeUndefined()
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

describe("missionCampaigns", () => {
  it("finds the mission's own campaigns and gives each to the colour it names", async () => {
    const { missionCampaigns } = await import("../../convex/mission")
    const keys = [
      { id: "olive", name: "BlackBole Zapatillas Fly-Knit Mesh Sneaker - Olive", skus: ["BB-SN-ZFKM-OLIVE-40"] },
      { id: "black", name: "BlackBole Zapatillas Fly-Knit Mesh Sneaker - Black", skus: ["BB-SN-ZFKM-BLUE-40"] },
    ]
    const rows = [
      { day: "2026-12-21", campaignId: "1", campaignName: "Zapatillas Fly-Knit Mesh Sneaker – Olive", spend: 100 },
      { day: "2026-12-21", campaignId: "2", campaignName: "Zapatillas Fly-Knit Mesh Sneaker – Olive", spend: 50 },
      { day: "2026-12-21", campaignId: "3", campaignName: "Zapatillas Fly-Knit Mesh Sneaker –Blue", spend: 30 },
      { day: "2026-12-21", campaignId: "4", campaignName: "Zapatillas Fly-Knit Mesh Sneaker – Black 1", spend: 20 },
      { day: "2026-12-21", campaignId: "5", campaignName: "Zapatillas Fly-Knit Mesh Sneaker", spend: 10 },
      { day: "2026-12-21", campaignId: "6", campaignName: "BlackBole Mens Cohagen Loafer", spend: 999 },
    ]
    const c = missionCampaigns(keys, rows)
    const by = Object.fromEntries(c.map((x) => [x.id, x.product]))
    expect(c.length).toBe(5)
    expect(by).toEqual({ "1": "olive", "2": "olive", "3": "black", "4": "black", "5": null })
    expect(c.reduce((t, x) => t + x.spend, 0)).toBe(210)
  })
})

describe("campaigns linked by their ads", () => {
  it("counts a campaign named otherwise when its ads link to the mission product", async () => {
    const { missionCampaigns, missionBases, adsMatchMission } = await import("../../convex/mission")
    const keys = [
      { id: "olive", name: "BlackBole Zapatillas Fly-Knit Mesh Sneaker - Olive", skus: ["BB-SN-ZFKM-OLIVE-40"] },
      { id: "black", name: "BlackBole Zapatillas Fly-Knit Mesh Sneaker - Black", skus: ["BB-SN-ZFKM-BLUE-40"] },
    ]
    const bases = missionBases(keys)
    const heroAds = [{ name: "Black (hero)", creative: { object_story_spec: { link_data: { link: "https://blackbole.top/products/blackbole-zapatillas-fly-knit-mesh-sneaker" } } } }]
    const otherAds = [{ name: "Loafer", creative: { object_story_spec: { link_data: { link: "https://blackbole.top/products/blackbole-mens-vagabond-loafer" } } } }]
    expect(adsMatchMission(bases, heroAds)).toBe(true)
    expect(adsMatchMission(bases, otherAds)).toBe(false)
    const rows = [
      { day: "2026-12-23", campaignId: "1", campaignName: "Zapatillas Fly-Knit Mesh Sneaker – Olive", spend: 100 },
      { day: "2026-12-23", campaignId: "9", campaignName: "Delta Force – Heroes (Olive + Black)", spend: 68 },
      { day: "2026-12-23", campaignId: "6", campaignName: "BlackBole Mens Vagabond Loafer", spend: 10 },
    ]
    expect(missionCampaigns(keys, rows).length).toBe(1)
    const c = missionCampaigns(keys, rows, new Set(["9"]))
    expect(c.map((x) => x.id).sort()).toEqual(["1", "9"])
    expect(c.find((x) => x.id === "9")?.product).toBe(null)
    expect(c.reduce((t, x) => t + x.spend, 0)).toBe(168)
  })
})
