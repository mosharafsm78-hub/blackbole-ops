import { cronJobs } from "convex/server"
import { internal } from "./_generated/api"

const crons = cronJobs()

// Pathao: statuses and payments every 10 minutes; every Payment Due order re-checked every 30 minutes (paused 11 pm–8 am; Shopify orders arrive 24/7 by webhook)
// Pathao webhook now gives instant status updates (16 Nov 2026); polling is only a safety net — kept light for the single-CPU server.
// Inventory page summary (convex/invMeta.ts): hourly rebuild from the real tables, as a safety net for the triggers
// Order search helper (convex/orderFind.ts): nightly rebuild from the orders table, 4:40 am Dhaka
crons.daily("order search helper check", { hourUTC: 22, minuteUTC: 40 }, internal.orderFindJobs.start, { mode: "check" })
crons.interval("inventory summary check", { hours: 1 }, internal.invMetaJobs.start, { mode: "check" })
crons.interval("pathao status sync", { minutes: 30 }, internal.pathao.cronTick, { job: "status" })
crons.interval("pathao money sync", { minutes: 60 }, internal.pathao.cronTick, { job: "money" })
crons.interval("pathao payment due check", { minutes: 30 }, internal.pathao.cronTick, { job: "due" })
// exchange orders without a Pathao parcel (Pathao booked the exchange under the earlier order number): find and link them
crons.interval("pathao exchange parcels", { minutes: 60 }, internal.pathao.cronTick, { job: "exchange" })
// automatic order confirmation calls: start due calls every minute (does nothing while switched off)
// Shopify → Ops product sync (price, title, description, tags, SEO…): marketing edits in Shopify show up in Ops within minutes
crons.interval("shopify product pull", { minutes: 15 }, internal.shopifyPull.run, {})
// TikTok COD form leads → Pending orders (convex/tiktokLeads.ts; does nothing until Settings → TikTok leads has a token)
crons.interval("tiktok lead orders", { minutes: 15 }, internal.tiktokLeads.pull, {})
crons.interval("shopify clearance codes", { minutes: 60 }, internal.shopifyDiscounts.syncAll, {})
// COD-popup orders: fill in the ad campaign from the order attributes (Marketing OS matches orders to ads with it)
crons.interval("shopify order campaigns", { hours: 1 }, internal.campaignBackfill.run, {})
crons.interval("shopify order status", { minutes: 5 }, internal.shopifyOrders.tick, {})
// Profit page: Meta spend per campaign per day — last 3 days every 2 hours, the whole of this and last month each night
crons.interval("meta spend sync", { hours: 2 }, internal.profit.syncSpend, {})
crons.daily("meta spend months", { hourUTC: 21, minuteUTC: 10 }, internal.profit.syncMonths, {})
// Action Center: AI checks the business every morning at 8 am Dhaka (2 am UTC), adds new problems, closes fixed ones
crons.daily("action center daily check", { hourUTC: 2, minuteUTC: 0 }, internal.actionCenter.run, {})
crons.interval("auto confirmation calls", { minutes: 1 }, internal.autoCalls.tick, {})
crons.interval("auto approve scheduled orders", { minutes: 5 }, internal.orders.runAutoApprove, {})
// win-back SMS, tier 1: one-time buyers who never came back get an automatic discount SMS, repeated every
// winback.REPEAT1_DAYS until they order again (does nothing before its start date or while switched off)
crons.interval("abandoned cart emails", { minutes: 10 }, internal.abandonedEmail.run, {})
// Same idea, over WhatsApp — the official template-based channel (see convex/abandonedWa.ts), not the human-tap
// queue below. Off until Settings → WhatsApp verify → "Send cart reminders" is switched on and the cart_reminder
// template is approved.
crons.interval("abandoned cart WhatsApp reminders", { minutes: 10 }, internal.abandonedWa.run, {})
// WhatsApp rating survey: new deliveries after 2 days, and the one-off past-90-days blast (only runs after the owner clicks Start)
crons.interval("survey: ask delivered customers", { minutes: 30 }, internal.survey.tick, {})
crons.interval("whatsapp: auto-cancel unanswered cancel requests", { minutes: 30 }, internal.whatsappVerify.sweepCancelRequests, {})
crons.interval("survey: retry missing codes", { minutes: 10 }, internal.survey.retryCodes, {})
crons.interval("survey: past 90 days drip", { minutes: 1 }, internal.survey.dripPast, {})
crons.interval("win-back sweep", { hours: 1 }, internal.winback.run, {})
// win-back email, tier 1: same idea, same cadence, by email instead — fully automatic like SMS (no WhatsApp-style ban risk)
crons.interval("win-back email sweep", { hours: 1 }, internal.winback.runEmail, {})
// WhatsApp send queue, tier 1: drafts a win-back message for a human to tap-send (never sends anything itself)
crons.interval("whatsapp queue fill", { minutes: 5 }, internal.waQueue.run, {}) // every 5 min: also clears old win-back drafts quickly (switched off 3 Nov)
// Tier 2 — repeat buyers (2+ orders) who've gone quiet: same three channels, slower cadence
// (winback.TIER2_FIRST_DAYS then winback.TIER2_REPEAT_DAYS), same monthly discount code.
crons.interval("win-back sweep (repeat buyers)", { hours: 1 }, internal.winback.run2, {})
crons.interval("win-back email sweep (repeat buyers)", { hours: 1 }, internal.winback.runEmail2, {})
crons.interval("whatsapp queue fill (repeat buyers)", { hours: 1 }, internal.waQueue.run2, {})

// Birthday wishes: anyone whose dob matches today gets an automatic email + SMS, and a WhatsApp message
// drafted into the same human-tap queue win-back uses (see waQueue.ts for why WhatsApp isn't fully automatic).
// 10:00 Asia/Dhaka (UTC+6) = 04:00 UTC.
crons.daily("birthday wishes", { hourUTC: 4, minuteUTC: 0 }, internal.birthdays.sendAutomatic, {})

// Accountability: every owner with open items gets a daily digest email of everything still waiting on them
// (from day 1, on top of the immediate email when it's first raised), and the operations head separately gets
// pinged about anything past the 2-day SLA. Repeats every day it stays open. 9:00 Asia/Dhaka (UTC+6) = 03:00 UTC.
crons.daily("accountability daily digest", { hourUTC: 3, minuteUTC: 0 }, internal.accountability.checkOverdue, {})
// Business health: not just customer-care call logs — checked every day (the rolling 7-day window inside it
// still smooths out single-day noise) so a real problem is caught within a day, not held until Monday. Raises a
// flag against the owning department (Marketing for sales, Fulfillment for returns) even when no one logged a
// call. 9:05 Asia/Dhaka (UTC+6) = 03:05 UTC.
crons.daily("accountability business health", { hourUTC: 3, minuteUTC: 5 }, internal.accountability.businessHealthCheck, {})
// Customer Care's own SLAs — the one department whose only accountability flags used to be the ones it raised
// against everyone else. Checked daily so an overdue call is caught within a day, same spirit as the other
// business-health checks above. 9:06 / 9:07 / 9:09 / 9:11 Asia/Dhaka (UTC+6) = 03:06 / 03:07 / 03:09 / 03:11 UTC.
crons.daily("cx overdue confirmation calls", { hourUTC: 3, minuteUTC: 6 }, internal.accountability.overdueConfirmationCallCheck, {})
crons.daily("cx overdue feedback calls", { hourUTC: 3, minuteUTC: 7 }, internal.accountability.overdueFeedbackCallCheck, {})
crons.daily("cx overdue return calls", { hourUTC: 3, minuteUTC: 9 }, internal.accountability.overdueReturnCallCheck, {})
crons.daily("cx overdue holds", { hourUTC: 3, minuteUTC: 11 }, internal.accountability.overdueHoldCheck, {})
// Fulfillment's own "confirmed but never dispatched" SLA — a stronger check than fulfillment.late_dispatch
// (which only fires once an order IS dispatched late): this catches one still stuck, not dispatched at all.
// 9:12 Asia/Dhaka (UTC+6) = 03:12 UTC.
crons.daily("fulfillment overdue dispatch", { hourUTC: 3, minuteUTC: 12 }, internal.accountability.overdueDispatchCheck, {})
// A parcel still out for delivery with a failed-attempt status from Pathao — routed to Customer Care (the
// customer wasn't reachable/ready, not something Fulfillment still controls once it's handed off). Same daily
// cadence, same spirit. 9:13 Asia/Dhaka (UTC+6) = 03:13 UTC.
crons.daily("cx delivery failed", { hourUTC: 3, minuteUTC: 13 }, internal.accountability.deliveryFailedCheck, {})
// KPI: Fulfillment's daily "full batch" award — dispatch here runs once a day, not continuously, so this looks
// back at the one BD calendar day that just closed and credits the lead only if every order approved that day
// actually made it into the batch. 9:14 Asia/Dhaka (UTC+6) = 03:14 UTC.
crons.daily("kpi fulfillment full batch dispatch", { hourUTC: 3, minuteUTC: 14 }, internal.accountability.dailyFullDispatchCheck, {})

// KPI: the ops head's "clean week" award — BlackBole's work week is Saturday–Thursday (Friday is the official
// weekly off day), so the sprint resets Saturday morning and these weekly checks run right after, looking back
// at the Saturday–Thursday week that just finished. 9:10 Asia/Dhaka (UTC+6) = 03:10 UTC.
crons.weekly("kpi clean week check", { dayOfWeek: "saturday", hourUTC: 3, minuteUTC: 10 }, internal.accountability.weeklyCleanCheck, {})
// KPI: Fulfillment's own weekly "clean" award, scoped to just the department's own named misses. Same Saturday
// morning as the business-wide one above. 9:11 Asia/Dhaka (UTC+6) = 03:11 UTC.
crons.weekly("kpi fulfillment clean week check", { dayOfWeek: "saturday", hourUTC: 3, minuteUTC: 11 }, internal.accountability.weeklyFulfillmentCleanCheck, {})
// KPI: Marketing's weekly ROAS-target award — same Saturday morning, looking back at the week just finished.
// 9:15 Asia/Dhaka (UTC+6) = 03:15 UTC.
crons.weekly("kpi roas target check", { dayOfWeek: "saturday", hourUTC: 3, minuteUTC: 15 }, internal.ads.weeklyRoasCheck, {})
// KPI: the ops head's own weekly delivery-rate award — same Saturday morning. 9:20 Asia/Dhaka (UTC+6) = 03:20 UTC.
crons.weekly("kpi ops delivery rate check", { dayOfWeek: "saturday", hourUTC: 3, minuteUTC: 20 }, internal.accountability.opsDeliveryRateCheck, {})
// KPI: automatic month-end prize payout — no one has to click Finalize. Runs the 1st of every month, 9:00
// Asia/Dhaka (UTC+6) = 03:00 UTC, and finalizes the month that just ended.
crons.monthly("kpi auto finalize month", { day: 1, hourUTC: 3, minuteUTC: 0 }, internal.kpi.autoFinalizeMonth, {})
// KPI: Marketing's revenue-target pacing award — checks the calendar week (Monday morning, looking back to
// the Sunday just finished) against a straight-line share of the month's target. Independent of the
// Saturday-reset sprint above: a revenue target is a calendar-month thing, not a sprint-week thing, so it
// keeps its own Monday/Sunday cadence rather than being forced onto the sprint's Saturday boundary.
crons.daily("auto revenue target", { hourUTC: 3, minuteUTC: 40 }, internal.targets.autoTargets, {})
crons.weekly("kpi revenue target pace check", { dayOfWeek: "monday", hourUTC: 3, minuteUTC: 20 }, internal.targets.weeklyTargetCheck, {})
crons.daily("kpi revenue target month check", { hourUTC: 3, minuteUTC: 25 }, internal.targets.monthTargetCheck, {})

// Website: pairs sold per product (last 90 days) for "Best selling" collection order
// keeps the shared Target numbers warm so a person opening Target never waits for the full re-count
crons.interval("target numbers warm", { minutes: 15 }, internal.targets.progressForFeed, {})
crons.interval("website best sellers", { hours: 6 }, internal.website.salesTick, {})

// Shopify stock full repair: the per-change live sync only ever processes the variant that just changed, so a
// product that fell out of sync before sync was on, or whose one push attempt failed, would sit wrong forever
// with nothing to re-check it. This runs the same full repair as "Push all now" every night.
// 3:30 Asia/Dhaka (UTC+6) = 21:30 UTC — off-peak, well clear of the midnight BD rollover other crons use.
// Stock self-check: Processing / In transit / Returning that drifted from the open orders are put right every
// night (each change is a line on Inventory → Movements).
crons.daily("stock self-check: order buckets", { hourUTC: 21, minuteUTC: 15 }, internal.catalog.repairOrderBuckets, {})
crons.daily("shopify stock nightly repair", { hourUTC: 21, minuteUTC: 30 }, internal.shopifyStock.nightlyReconcile, {})

// Every 30 min: compare Shopify's stock with Ops and re-queue any size that differs (hand edits in Shopify, failed pushes).
crons.interval("shopify stock drift check", { minutes: 30 }, internal.shopifyStock.driftRepair, {})

crons.interval("one-time email re-send", { minutes: 10 }, internal.abandonedEmail.resendOnce, {})

export default crons
