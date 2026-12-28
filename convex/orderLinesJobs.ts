// Fills the "orders of one size" rows (convex/orderLines.ts) for every existing order, then switches the product page
// over to them (cache key ORDER_LINES_READY). The nightly order search check (orderFindJobs) keeps them in step after.
import { v } from "convex/values"
import { internalMutation } from "./metaWrap"
import { internal } from "./_generated/api"
import { ORDER_LINES_READY, syncOrderLines } from "./orderLines"

const PAGE = 200

export const start = internalMutation({
  args: {},
  handler: async (ctx) => {
    await ctx.scheduler.runAfter(0, internal.orderLinesJobs.step, { cursor: null, fixed: 0 })
    return "started"
  },
})

export const step = internalMutation({
  args: { cursor: v.union(v.string(), v.null()), fixed: v.number(), chain: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    let fixed = a.fixed
    const page = await ctx.db.query("orders").paginate({ cursor: a.cursor, numItems: PAGE })
    for (const o of page.page) if (await syncOrderLines(ctx, o._id, o)) fixed++
    if (!page.isDone) {
      const args = { cursor: page.continueCursor, fixed }
      if (a.chain !== false) await ctx.scheduler.runAfter(0, internal.orderLinesJobs.step, args)
      return { done: false, ...args }
    }
    const row = await ctx.db.query("cache").withIndex("by_key", (q) => q.eq("key", ORDER_LINES_READY)).unique()
    if (row) await ctx.db.patch(row._id, { at: Date.now(), value: { orders: fixed } })
    else await ctx.db.insert("cache", { key: ORDER_LINES_READY, at: Date.now(), value: { orders: fixed } })
    return { done: true, fixed }
  },
})
