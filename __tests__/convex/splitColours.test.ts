import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { api } from "../../convex/_generated/api"

describe("splitColours", () => {
  it("moves each extra colour to its own product, keeping the same size rows, SKUs and stock", async () => {
    const t = convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
    const ids = await t.run(async (ctx) => {
      const loc = await ctx.db.insert("locations", { name: "Dhaka", isDefault: true, active: true } as any)
      const p = await ctx.db.insert("products", { name: "BlackBole Veyron Loafer", active: true, createdAt: 1, waVideos: { "Chocolate Brown": "https://v/c.mp4" } })
      const vids: any[] = []
      for (const [c, code] of [["Black", "BLK"], ["Chocolate Brown", "CBR"]]) for (const s of [39, 40]) {
        const id = await ctx.db.insert("variants", { productId: p, sku: `BB-${code}-${s}`, title: `${c} / ${s}`, weightKg: 0.3, price: 1980, purchasePrice: 700, active: true, createdAt: c === "Black" ? 1 : 2, shopifyItemId: "gid://x", web: { id: "1", compareAt: 4250 } })
        await ctx.db.insert("stock", { variantId: id, locationId: loc, available: 5, processing: 0, inTransit: 0, returning: 0, damaged: 0 } as any)
        vids.push(id)
      }
      const u = await ctx.db.insert("users", { email: "emon@blackbole.com" } as any)
      return { p, u }
    })
    const asAdmin = t.withIdentity({ subject: `${ids.u}|s1` })
    await asAdmin.mutation(api.team.claim, { name: "Emon" })
    const r = await asAdmin.mutation(api.catalog.splitColours, { productId: ids.p })
    expect(r.kept).toBe("BlackBole Veyron Loafer - Black")
    expect(r.made.map((m: any) => [m.name, m.sizes])).toEqual([["BlackBole Veyron Loafer - Chocolate Brown", 2]])
    const out = await t.run(async (ctx) => ({ ps: await ctx.db.query("products").collect(), vs: await ctx.db.query("variants").collect(), st: await ctx.db.query("stock").collect() }))
    const choc = out.ps.find((x) => x.name.endsWith("Chocolate Brown"))!
    expect(choc.waVideoUrl).toBe("https://v/c.mp4")
    expect(out.vs.filter((x) => x.productId === choc._id).map((x) => x.sku).sort()).toEqual(["BB-CBR-39", "BB-CBR-40"])
    expect(out.vs.filter((x) => x.productId === ids.p).map((x) => x.sku).sort()).toEqual(["BB-BLK-39", "BB-BLK-40"])
    expect(out.vs.every((x) => x.shopifyItemId === "gid://x" && x.price === 1980)).toBe(true)
    expect(out.vs.filter((x) => x.productId === choc._id).every((x) => x.web?.parent === ids.p)).toBe(true)
    expect(out.st.length).toBe(4)
    await expect(asAdmin.mutation(api.catalog.splitColours, { productId: ids.p })).rejects.toThrow(/only one colour/)
  })
})
