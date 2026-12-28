// One-time (28 Dec 2026): exchange warehouses back to zero Available.
// Since 25 Oct every exchange order took its pair out of the exchange warehouse's Available, but exchange warehouses
// have no shelf: the pair was packed from the main warehouse of the same city. So the exchange warehouses read below
// zero (e.g. "Blackbole CTG Exchange" -3 on Brown / 37) while the main warehouse kept counting pairs that had left.
// From 28 Dec, exchange orders take and return pairs at the main warehouse (lib.ts moveOrderStock). This job settles
// what is left from before, line by line:
//  - below zero by N: up to N REAL pairs (Available minus fake) come off the main warehouse (they are the pairs that
//    left for exchange parcels). Fake pairs are never touched (Emon, 13 Dec). If the main warehouse has fewer real
//    pairs than N, the team has already taken those pairs off by hand, so the rest is only cleared on the exchange
//    warehouse and nothing else changes.
//  - above zero (an exchange pair received back before 27 Dec): it moves to the main warehouse.
// Every change is a stock log line ("Correction: ..."), so it can be read and undone line by line.
import { internalMutation } from "./functions"
import { bumpStock, mainWarehouseFor } from "./lib"

export const settleExchangeWarehouses = internalMutation({
  args: {},
  handler: async (ctx) => {
    const locs = (await ctx.db.query("locations").collect()).filter((l) => l.noCourier && !l.isOutlet)
    const by = "System"
    const out: string[] = []
    let fromMain = 0, cleared = 0, toMain = 0
    for (const ex of locs) {
      const main = await mainWarehouseFor(ctx, ex)
      if (!main) { out.push(`${ex.name}: no main warehouse found, left as it is`); continue }
      for (const row of await ctx.db.query("stock").withIndex("by_location", (q) => q.eq("locationId", ex._id)).collect()) {
        const n = row.available
        if (n === 0) continue
        const vr = await ctx.db.get(row.variantId)
        const sku = vr?.sku ?? String(row.variantId)
        if (n > 0) {
          const reason = `Correction: exchange pair received back moved from ${ex.name} to ${main.name}`
          await bumpStock(ctx, { variantId: row.variantId, locationId: ex._id, bucket: "available", change: -n, reason, byName: by })
          await bumpStock(ctx, { variantId: row.variantId, locationId: main._id, bucket: "available", change: n, reason, byName: by })
          toMain += n; out.push(`${sku}: ${n} moved ${ex.name} → ${main.name}`)
          continue
        }
        const need = -n
        const m = await ctx.db.query("stock").withIndex("by_variant_location", (q) => q.eq("variantId", row.variantId).eq("locationId", main._id)).unique()
        const real = m ? Math.max(0, m.available - (m.virtual ?? 0)) : 0
        const take = Math.min(need, real)
        const rest = need - take
        if (take) {
          const reason = `Correction: ${take} pair${take === 1 ? "" : "s"} packed for exchange parcels came from ${main.name}, not ${ex.name}`
          await bumpStock(ctx, { variantId: row.variantId, locationId: main._id, bucket: "available", change: -take, reason, byName: by })
          await bumpStock(ctx, { variantId: row.variantId, locationId: ex._id, bucket: "available", change: take, reason, byName: by })
          fromMain += take
        }
        if (rest) {
          await bumpStock(ctx, {
            variantId: row.variantId, locationId: ex._id, bucket: "available", change: rest, byName: by,
            reason: `Correction: ${ex.name} was below zero; ${main.name} has no real pairs left to cover it (already taken off by hand)`,
          })
          cleared += rest
        }
        out.push(`${sku} @ ${ex.name}: ${n} → 0 (${take} off ${main.name}${rest ? `, ${rest} cleared` : ""})`)
      }
    }
    console.log(`Exchange warehouses settled: ${fromMain} off main, ${cleared} cleared, ${toMain} moved to main\n${out.join("\n")}`)
    return { fromMain, cleared, toMain, lines: out.length }
  },
})
