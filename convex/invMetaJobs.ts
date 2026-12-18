// Fills and checks the Inventory page summary (convex/invMeta.ts).
// backfill: builds every row, then switches the page over to the summary (cache key INV_META_READY).
// check (hourly): rebuilds every row from the real tables; triggers should already have it right, so anything it
// fixes is logged (cache key INV_META_CHECK) as a sign some write path skipped the triggers.
import { v } from "convex/values"
import { internalMutation } from "./metaWrap"
import { internal } from "./_generated/api"
import type { Id } from "./_generated/dataModel"
import { INV_META_CHECK, INV_META_READY, syncInvMeta } from "./invMeta"

const PAGE = 150
const mode = v.union(v.literal("backfill"), v.literal("check"))

async function setCache(ctx: any, key: string, value: unknown) {
  const row = await ctx.db.query("cache").withIndex("by_key", (q: any) => q.eq("key", key)).unique()
  if (row) await ctx.db.patch(row._id, { at: Date.now(), value })
  else await ctx.db.insert("cache", { key, at: Date.now(), value })
}

export const start = internalMutation({
  args: { mode },
  handler: async (ctx, { mode }) => {
    await ctx.scheduler.runAfter(0, internal.invMetaJobs.step, { mode, phase: "variants", cursor: null, fixed: 0, startedAt: Date.now() })
    return `started ${mode}`
  },
})

export const step = internalMutation({
  args: {
    mode,
    phase: v.union(v.literal("variants"), v.literal("meta")),
    cursor: v.union(v.string(), v.null()),
    fixed: v.number(),
    startedAt: v.number(),
    chain: v.optional(v.boolean()), // tests pass false and drive the steps themselves
  },
  handler: async (ctx, a) => {
    let fixed = a.fixed
    const done = new Set<string>()
    const sync = async (id: Id<"products">) => {
      if (done.has(id)) return
      done.add(id)
      if (await syncInvMeta(ctx, id)) fixed++
    }
    let next: { phase: "variants" | "meta"; cursor: string | null } | null
    if (a.phase === "variants") {
      const page = await ctx.db.query("variants").paginate({ cursor: a.cursor, numItems: PAGE })
      for (const vr of page.page) await sync(vr.productId)
      next = page.isDone ? { phase: "meta", cursor: null } : { phase: "variants", cursor: page.continueCursor }
    } else {
      const page = await ctx.db.query("invMeta").paginate({ cursor: a.cursor, numItems: PAGE })
      for (const m of page.page) await sync(m.productId)
      next = page.isDone ? null : { phase: "meta", cursor: page.continueCursor }
    }
    if (next) {
      const args = { mode: a.mode, ...next, fixed, startedAt: a.startedAt }
      if (a.chain !== false) await ctx.scheduler.runAfter(0, internal.invMetaJobs.step, args)
      return { done: false, ...args }
    }
    if (a.mode === "backfill") await setCache(ctx, INV_META_READY, { at: Date.now(), rows: fixed })
    else {
      await setCache(ctx, INV_META_CHECK, { at: Date.now(), fixed, tookMs: Date.now() - a.startedAt })
      if (fixed) console.warn(`Inventory summary check fixed ${fixed} product rows (a write path skipped the triggers)`)
    }
    return { done: true, fixed }
  },
})
