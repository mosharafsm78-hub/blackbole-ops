import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { api, internal } from "../../convex/_generated/api"
import type { Id } from "../../convex/_generated/dataModel"
import { ORDER_FIND_CHECK, ORDER_FIND_READY } from "../../convex/orderFind"

const makeT = () => convexTest(schema, import.meta.glob("../../convex/**/*.*s"))

async function setup() {
  const t = makeT()
  const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
  const as = t.withIdentity({ subject: `${userId}|s1` })
  await as.mutation(api.team.claim, { name: "Emon" })
  const locationId = (await as.query(api.team.listLocations, {})).find((l) => l.isDefault)!._id
  await as.mutation(api.catalog.saveProduct, { name: "Harbor Sandal", active: true, variants: [
    { sku: "BB-HSS-41", title: "41", weightKg: 0.4, price: 1480, purchasePrice: 500, active: true },
    { sku: "BB-HSS-42", title: "42", weightKg: 0.4, price: 1480, purchasePrice: 500, active: true },
  ] })
  const vid = async (sku: string) => (await t.run((ctx) => ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", sku)).unique()))!._id
  const v41 = await vid("BB-HSS-41"), v42 = await vid("BB-HSS-42")
  await as.mutation(api.catalog.receiveStock, { locationId, updateCost: false, items: [{ variantId: v41, qty: 50, unitCost: 500 }, { variantId: v42, qty: 50, unitCost: 500 }] })
  return { t, as, locationId, v41, v42 }
}

const order = (locationId: Id<"locations">, variantId: Id<"variants">, customerName: string, phone: string) => ({
  source: "Facebook", customerName, phone, address: "House 1, Road 2, Lalmatia",
  locationId, deliveryType: "pickup", items: [{ variantId, qty: 1, price: 1480, discount: 0 }],
  discount: 0, deliveryFee: 0, advanceAmount: 0, advanceMethod: "bKash", approve: false,
})

type T = ReturnType<typeof makeT>

async function run(t: T, mode: "backfill" | "check") {
  let a: any = { mode, phase: "orders", cursor: null, fixed: 0, startedAt: Date.now(), chain: false }
  for (let i = 0; i < 100; i++) {
    const r: any = await t.mutation(internal.orderFindJobs.step, a)
    if (r.done) return r.fixed as number
    a = { mode, phase: r.phase, cursor: r.cursor, fixed: r.fixed, startedAt: r.startedAt, chain: false }
  }
  throw new Error("job did not finish")
}

const setReady = (t: T, on: boolean) => t.run(async (ctx) => {
  const row = await ctx.db.query("cache").withIndex("by_key", (q) => q.eq("key", ORDER_FIND_READY)).unique()
  if (on && !row) await ctx.db.insert("cache", { key: ORDER_FIND_READY, at: Date.now(), value: {} })
  if (!on && row) await ctx.db.delete(row._id)
})

const TERMS = ["01711000001", "01799999999", "rahim", "Rah", "him", "bb-hss-41", "BB-HSS-42", "bb-hss", "dl2612", "DL261226AB", "xyz", "karim01811", "0181", "#31197", "31197", "31198"]

describe("order search helper", () => {
  it("gives exactly the same results as reading the orders table, and triggers keep it in step", async () => {
    const { t, as, locationId, v41, v42 } = await setup()
    const ids: Id<"orders">[] = []
    // orders made before the helper existed: their rows come from the backfill (t.run skips triggers)
    for (const [name, phone, v] of [["Rahim Uddin", "01711000001", v41], ["Karim01811 Ahmed", "01811000002", v42], ["Abdur Rahim", "01911000003", v41], ["Nusrat", "01611000004", v42]] as const) {
      const { orderId } = await as.mutation(api.orders.create, order(locationId, v, name, phone))
      ids.push(orderId)
    }
    await t.run(async (ctx) => {
      await ctx.db.patch(ids[0], { consignmentId: "DL261226AB12", externalName: "#31197" })
      await ctx.db.patch(ids[3], { externalName: "31198" })
      // distinct times, so the order of results never depends on how equal times are broken
      for (let i = 0; i < ids.length; i++) await ctx.db.patch(ids[i], { createdAt: 1_798_000_000_000 + i * 60_000 })
      for (const r of await ctx.db.query("orderFind").collect()) await ctx.db.delete(r._id)
    })
    const before: Record<string, string[]> = {}
    for (const term of TERMS) before[term] = (await as.query(api.orders.search, { term })).map((r: any) => r._id)
    expect(before["rahim"].sort()).toEqual([ids[0], ids[2]].sort())
    expect(before["bb-hss-41"].sort()).toEqual([ids[0], ids[2]].sort())
    expect(before["dl2612"]).toEqual([ids[0]])
    expect(before["#31197"]).toEqual([ids[0]])
    expect(before["31198"]).toEqual([ids[3]])
    expect(before["01799999999"]).toEqual([])

    expect(await run(t, "backfill")).toBe(4)
    const ready = await t.run((ctx) => ctx.db.query("cache").withIndex("by_key", (q) => q.eq("key", ORDER_FIND_READY)).unique())
    expect(ready).not.toBeNull()
    for (const term of TERMS) {
      const got = (await as.query(api.orders.search, { term })).map((r: any) => r._id)
      if (JSON.stringify(got) !== JSON.stringify(before[term])) {
        const info = await t.run(async (ctx) => Promise.all([...got].map(async (id: any) => { const o: any = await ctx.db.get(id); return [id, o.createdAt, o._creationTime, o.customerName] })))
        console.log("DEBUG", term, JSON.stringify(before[term]), JSON.stringify(info))
      }
      expect(got).toEqual(before[term])
      expect((await as.query(api.orders.list, { tab: "all", search: term, limit: 100 }))!.rows.map((r: any) => r._id)).toEqual(before[term])
    }

    // new orders and edits through mutations keep the rows right (no fixes needed by the check)
    const { orderId: fifth } = await as.mutation(api.orders.create, order(locationId, v42, "Rahima Khatun", "01511000005"))
    await as.mutation(api.orders.softDelete, { ids: [ids[2]] })
    expect(await run(t, "check")).toBe(0)
    const rahim = (await as.query(api.orders.search, { term: "rahim" })).map((r: any) => r._id)
    expect(rahim.sort()).toEqual([ids[0], fifth].sort())
    await setReady(t, false)
    expect((await as.query(api.orders.search, { term: "rahim" })).map((r: any) => r._id).sort()).toEqual(rahim.sort())
    await setReady(t, true)

    // a write that skipped the triggers is found and fixed by the check, and logged
    await t.run((ctx) => ctx.db.patch(fifth, { customerName: "Someone Else" }))
    expect(await run(t, "check")).toBe(1)
    const log = await t.run((ctx) => ctx.db.query("cache").withIndex("by_key", (q) => q.eq("key", ORDER_FIND_CHECK)).unique())
    expect((log!.value as any).fixed).toBe(1)
    expect((await as.query(api.orders.search, { term: "rahim" })).map((r: any) => r._id)).toEqual([ids[0]])
    // exactly one row per order
    const rows = await t.run((ctx) => ctx.db.query("orderFind").collect())
    expect(rows.length).toBe(5)
    expect(new Set(rows.map((r) => r.orderId)).size).toBe(5)
  })
})
