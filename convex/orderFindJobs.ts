// Fills and checks the order search helper (convex/orderFind.ts).
// backfill: builds every row, then switches search over to it (cache key ORDER_FIND_READY).
// check (nightly): rebuilds every row from the orders table; triggers should already have it right, so anything it
// fixes is logged (cache key ORDER_FIND_CHECK) as a sign some write path skipped the triggers.
import { v } from "convex/values"
import { internalMutation } from "./metaWrap"
import { internal } from "./_generated/api"
import { ORDER_FIND_CHECK, ORDER_FIND_READY, syncOrderFind } from "./orderFind"
import { syncOrderLines } from "./orderLines"

const PAGE = 200
const mode = v.union(v.literal("backfill"), v.literal("check"))

async function setCache(ctx: any, key: string, value: unknown) {
  const row = await ctx.db.query("cache").withIndex("by_key", (q: any) => q.eq("key", key)).unique()
  if (row) await ctx.db.patch(row._id, { at: Date.now(), value })
  else await ctx.db.insert("cache", { key, at: Date.now(), value })
}

export const start = internalMutation({
  args: { mode },
  handler: async (ctx, { mode }) => {
    await ctx.scheduler.runAfter(0, internal.orderFindJobs.step, { mode, phase: "orders", cursor: null, fixed: 0, startedAt: Date.now() })
    return `started ${mode}`
  },
})

export const step = internalMutation({
  args: {
    mode,
    phase: v.union(v.literal("orders"), v.literal("rows")),
    cursor: v.union(v.string(), v.null()),
    fixed: v.number(),
    startedAt: v.number(),
    chain: v.optional(v.boolean()), // tests pass false and drive the steps themselves
  },
  handler: async (ctx, a) => {
    let fixed = a.fixed
    let next: { phase: "orders" | "rows"; cursor: string | null } | null
    if (a.phase === "orders") {
      const page = await ctx.db.query("orders").paginate({ cursor: a.cursor, numItems: PAGE })
      for (const o of page.page) {
        if (await syncOrderFind(ctx, o._id, o)) fixed++
        await syncOrderLines(ctx, o._id, o) // orders-of-one-size rows too (convex/orderLines.ts); not counted as search fixes
      }
      next = page.isDone ? { phase: "rows", cursor: null } : { phase: "orders", cursor: page.continueCursor }
    } else {
      // rows whose order no longer exists
      const page = await ctx.db.query("orderFind").paginate({ cursor: a.cursor, numItems: PAGE })
      for (const r of page.page) if (!(await ctx.db.get(r.orderId))) { await ctx.db.delete(r._id); fixed++ }
      next = page.isDone ? null : { phase: "rows", cursor: page.continueCursor }
    }
    if (next) {
      const args = { mode: a.mode, ...next, fixed, startedAt: a.startedAt }
      if (a.chain !== false) await ctx.scheduler.runAfter(0, internal.orderFindJobs.step, args)
      return { done: false, ...args }
    }
    if (a.mode === "backfill") await setCache(ctx, ORDER_FIND_READY, { at: Date.now(), rows: fixed })
    else {
      await setCache(ctx, ORDER_FIND_CHECK, { at: Date.now(), fixed, tookMs: Date.now() - a.startedAt })
      if (fixed) console.warn(`Order search helper check fixed ${fixed} rows (a write path skipped the triggers)`)
    }
    return { done: true, fixed }
  },
})
