import { v, ConvexError } from "convex/values"
import { action, internalAction, query } from "./_generated/server"
import { internal } from "./_generated/api"
import { DEFAULT_SMS, sendSms } from "./outbound"
import { internalMutation, mutation } from "./functions"
import { currentStaff, getSetting, requirePerm, setSetting } from "./lib"
import { normalizePhone, ORDER_SOURCES, PAYMENT_METHODS, SMS_STATUSES } from "./rules"

// ---------------- Block list ----------------
export const listBlocks = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    return (await ctx.db.query("blocks").collect()).sort((a, b) => b.createdAt - a.createdAt)
  },
})

export const addBlock = mutation({
  args: { kind: v.union(v.literal("phone"), v.literal("ip")), value: v.string(), reason: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "settings.manage")
    const value = a.kind === "phone" ? normalizePhone(a.value) : a.value.trim()
    if (a.kind === "phone" && !/^01\d{9}$/.test(value)) throw new ConvexError("Enter an 11-digit phone number")
    if (!value) throw new ConvexError("Enter a value")
    const existing = await ctx.db.query("blocks").withIndex("by_value", (q) => q.eq("kind", a.kind).eq("value", value)).first()
    if (existing) { await ctx.db.patch(existing._id, { active: true, reason: a.reason }); return existing._id }
    return await ctx.db.insert("blocks", { kind: a.kind, value, reason: a.reason, active: true, createdBy: me.staff.name, createdAt: Date.now() })
  },
})

export const setBlocksActive = mutation({
  args: { ids: v.array(v.id("blocks")), active: v.boolean() },
  handler: async (ctx, { ids, active }) => {
    await requirePerm(ctx, "settings.manage")
    for (const id of ids) await ctx.db.patch(id, { active })
  },
})

// ---------------- Notifications ----------------
export const notifications = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const rows = await ctx.db.query("notifications").withIndex("by_at").order("desc").take(limit ?? 40)
    const me = s.staff._id as string
    return { rows: rows.map((r) => ({ ...r, read: r.readBy.includes(me) })), unread: rows.filter((r) => !r.readBy.includes(me)).length }
  },
})

export const markAllRead = mutation({
  args: {},
  handler: async (ctx) => {
    const s = await requirePerm(ctx)
    const me = s.staff._id as string
    const rows = await ctx.db.query("notifications").withIndex("by_at").order("desc").take(200)
    for (const r of rows) if (!r.readBy.includes(me)) await ctx.db.patch(r._id, { readBy: [...r.readBy, me] })
  },
})

// ---------------- Order settings ----------------
export const orderSettings = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const cfg = (await getSetting<any>(ctx, "orderSettings")) ?? {}
    return {
      paymentMethods: cfg.paymentMethods ?? PAYMENT_METHODS,
      customPaymentMethods: cfg.customPaymentMethods ?? [],
      sources: cfg.sources ?? ORDER_SOURCES,
      invoiceEnabled: cfg.invoiceEnabled ?? true,
      invoiceFooter: cfg.invoiceFooter ?? "Thank you for shopping with BlackBole. For exchange or help, contact us on Facebook or blackbole.com.",
      codRate: (await getSetting<number>(ctx, "codRate")) ?? 1,
    }
  },
})

export const saveOrderSettings = mutation({
  args: {
    paymentMethods: v.array(v.string()),
    customPaymentMethods: v.array(v.string()),
    sources: v.array(v.string()),
    invoiceEnabled: v.boolean(),
    invoiceFooter: v.string(),
    codRate: v.number(),
  },
  handler: async (ctx, a) => {
    await requirePerm(ctx, "settings.manage")
    if (a.customPaymentMethods.length > 10) throw new ConvexError("Up to 10 custom payment methods")
    if (a.sources.length === 0) throw new ConvexError("Keep at least one order source")
    const { codRate, ...rest } = a
    await setSetting(ctx, "orderSettings", rest)
    await setSetting(ctx, "codRate", codRate)
  },
})

// ---------------- Customer communication ----------------
/** One-time (deploy job): turn on the parcel messages that cut returns, and switch the win-back bulk SMS off. Keeps every tick already set. */
export const smsParcelUpdatesOn = internalMutation({
  args: {},
  handler: async (ctx) => {
    const sms = await getSetting<any>(ctx, "sms")
    if (!sms) return { skipped: "SMS never set up" }
    const base: string[] = sms.statuses ?? ["pending", "approved", "ready_to_ship", "in_transit", "delivered_paid", "cancelled"]
    const statuses = [...new Set([...base, "pending", "in_transit", "out_for_delivery", "failed_delivery", "delivered_paid", "pending_returned"])]
    await setSetting(ctx, "sms", { ...sms, statuses, winbackSms: false })
    return { statuses }
  },
})

export const commSettings = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const sms = (await getSetting<any>(ctx, "sms")) ?? {}
    const contact = (await getSetting<any>(ctx, "contactPoints")) ?? {}
    const email = (await getSetting<any>(ctx, "email")) ?? {}
    return {
      email: {
        enabled: !!email.enabled, address: email.address ?? "support@blackbole.com", fromName: email.fromName ?? "BlackBole",
        host: email.host ?? "smtp.hostinger.com", port: email.port ?? 465, hasPassword: !!email.password, // password never leaves the server
      },
      sms: {
        enabled: !!sms.enabled, statuses: sms.statuses ?? SMS_STATUSES, templates: sms.templates ?? {},
        urlTemplate: sms.urlTemplate ?? "", method: sms.method ?? "GET", valuePreference: sms.valuePreference ?? "total",
        lowBalanceAlert: !!sms.lowBalanceAlert, winbackSms: !!sms.winbackSms,
        provider: sms.provider ?? "reve", senderId: sms.senderId ?? "BLACKBOLE", hasKeys: !!(sms.apiKey && sms.secretKey), // keys never leave the server
      },
      defaults: DEFAULT_SMS,
      contact: { hotline: contact.hotline ?? "", hotlineEnabled: !!contact.hotlineEnabled, whatsapp: contact.whatsapp ?? "", whatsappEnabled: !!contact.whatsappEnabled },
      recent: (await ctx.db.query("smsLogs").withIndex("by_at").order("desc").take(30)),
    }
  },
})

export const saveCommSettings = mutation({
  args: {
    sms: v.object({
      enabled: v.boolean(), statuses: v.array(v.string()), templates: v.any(), urlTemplate: v.string(),
      method: v.string(), valuePreference: v.string(), lowBalanceAlert: v.boolean(), winbackSms: v.optional(v.boolean()),
      provider: v.optional(v.string()), senderId: v.optional(v.string()),
      apiKey: v.optional(v.string()), secretKey: v.optional(v.string()), // blank = keep the saved one
    }),
    contact: v.object({ hotline: v.string(), hotlineEnabled: v.boolean(), whatsapp: v.string(), whatsappEnabled: v.boolean() }),
    email: v.optional(v.object({
      enabled: v.boolean(), address: v.string(), fromName: v.string(), host: v.string(), port: v.number(),
      password: v.optional(v.string()), // blank = keep the saved one
    })),
  },
  handler: async (ctx, a) => {
    await requirePerm(ctx, "settings.manage")
    const old = (await getSetting<any>(ctx, "sms")) ?? {}
    const provider = a.sms.provider ?? old.provider ?? "reve"
    const apiKey = a.sms.apiKey?.trim() || old.apiKey
    const secretKey = a.sms.secretKey?.trim() || old.secretKey
    if (a.sms.enabled && provider === "reve" && (!apiKey || !secretKey)) throw new ConvexError("Add the REVE API key and secret key first")
    if (a.sms.enabled && provider !== "reve" && !a.sms.urlTemplate.includes("{message}")) throw new ConvexError("The SMS gateway URL must contain {message} and {phone}")
    await setSetting(ctx, "sms", { ...a.sms, winbackSms: a.sms.winbackSms ?? old.winbackSms ?? false, provider, senderId: a.sms.senderId?.trim() || "BLACKBOLE", apiKey, secretKey })
    await setSetting(ctx, "contactPoints", a.contact)
    if (a.email) {
      const oldE = (await getSetting<any>(ctx, "email")) ?? {}
      const password = a.email.password?.trim() || oldE.password
      if (a.email.enabled && (!a.email.address.includes("@") || !password)) throw new ConvexError("Add the mailbox address and its password first")
      await setSetting(ctx, "email", { ...a.email, address: a.email.address.trim(), password })
    }
  },
})

// ---------------- Webhooks & API ----------------
function randomKey(len = 40) {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
  const arr = new Uint32Array(len)
  crypto.getRandomValues(arr)
  return Array.from(arr, (n) => chars[n % chars.length]).join("")
}

export const integrationSettings = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const hook = (await getSetting<any>(ctx, "webhook")) ?? {}
    const api = await getSetting<string>(ctx, "apiKey")
    const pw = (await getSetting<any>(ctx, "pathaoWebhook")) ?? {}
    return {
      siteUrl: process.env.CONVEX_SITE_URL ?? "",
      webhook: { url: hook.url ?? "", hasSecret: !!hook.secret, events: hook.events ?? [], sources: hook.sources ?? [] },
      apiKeyHint: api ? `${api.slice(0, 6)}••••••••${api.slice(-4)}` : null,
      pathaoWebhook: { hasIntegrationSecret: !!pw.integrationSecret, hasSignatureToken: !!pw.signatureToken },
      recentWebhooks: await ctx.db.query("webhookLogs").withIndex("by_at").order("desc").take(20),
    }
  },
})

export const saveWebhook = mutation({
  args: { url: v.string(), secret: v.optional(v.string()), events: v.array(v.string()), sources: v.array(v.string()) },
  handler: async (ctx, a) => {
    await requirePerm(ctx, "settings.manage")
    const old = (await getSetting<any>(ctx, "webhook")) ?? {}
    if (a.url && !/^https:\/\//.test(a.url)) throw new ConvexError("Webhook URL must start with https://")
    await setSetting(ctx, "webhook", { url: a.url.trim(), secret: a.secret?.trim() || old.secret, events: a.events, sources: a.sources })
  },
})

export const rotateApiKey = mutation({
  args: {},
  handler: async (ctx) => {
    await requirePerm(ctx, "settings.manage")
    const key = `bbk_${randomKey()}`
    await setSetting(ctx, "apiKey", key)
    return key // shown once
  },
})

export const savePathaoWebhook = mutation({
  args: { integrationSecret: v.string(), signatureToken: v.string() },
  handler: async (ctx, a) => {
    await requirePerm(ctx, "settings.manage")
    const old = (await getSetting<any>(ctx, "pathaoWebhook")) ?? {}
    await setSetting(ctx, "pathaoWebhook", {
      integrationSecret: a.integrationSecret.trim() || old.integrationSecret,
      signatureToken: a.signatureToken.trim() || old.signatureToken,
    })
  },
})

// ---------------- Meta ads ----------------
export const adsSettings = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const m = (await getSetting<any>(ctx, "metaAds")) ?? {}
    return { accounts: (m.accounts ?? []) as { id: string; name: string; locationId?: string; currency?: string; bdtRate?: number }[], hasToken: !!m.token, pixelId: (m.pixelId ?? "") as string, capi: m.capi !== false }
  },
})

export const saveAdsSettings = mutation({
  args: { token: v.optional(v.string()), accounts: v.array(v.object({ id: v.string(), name: v.string(), locationId: v.optional(v.string()), currency: v.optional(v.string()), bdtRate: v.optional(v.number()) })), pixelId: v.optional(v.string()), capi: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    await requirePerm(ctx, "settings.manage")
    const old = (await getSetting<any>(ctx, "metaAds")) ?? {}
    const pixelId = (a.pixelId ?? old.pixelId ?? "").replace(/\D/g, "")
    await setSetting(ctx, "metaAds", { token: a.token?.trim() || old.token, accounts: a.accounts.map((x) => ({ ...x, id: x.id.replace(/^act_/, "") })), pixelId: pixelId || undefined, capi: a.capi ?? old.capi ?? true })
  },
})

/** Settings → SMS: send one test message with the saved settings. */
export const testSms = action({
  args: { phone: v.string(), text: v.optional(v.string()) },
  handler: async (ctx, { phone, text }): Promise<{ ok: boolean; error?: string }> => {
    await ctx.runQuery(internal.pathao.checkPerm, { perm: "settings.manage" })
    const p = normalizePhone(phone)
    if (!/^01\d{9}$/.test(p)) return { ok: false, error: "Phone number looks wrong" }
    const sms = await ctx.runQuery(internal.outbound.smsSettingsRaw, {})
    const msg = text?.trim() || "Test SMS from BlackBole Ops. If you got this, automatic order messages are working."
    const error = await sendSms(sms, p, msg)
    await ctx.runMutation(internal.outbound.logSms, { phone: p, text: msg, status: error ? "failed" : "sent", error: error ?? undefined })
    return error ? { ok: false, error } : { ok: true }
  },
})

/** One-time (deploy job): send one real SMS through the saved REVE settings, to check keys, sender ID and balance. Fails loudly so the job is retried. */
export const sendCheckSms = internalAction({
  args: { phone: v.string() },
  handler: async (ctx, { phone }) => {
    const p = normalizePhone(phone)
    if (!/^01\d{9}$/.test(p)) throw new Error("Phone number looks wrong")
    const sms = await ctx.runQuery(internal.outbound.smsSettingsRaw, {})
    const contact = await ctx.runQuery(internal.outbound.contactRaw, {})
    const text = `BlackBole SMS check: your order BB-TEST is out for delivery today. Please keep 2000 Tk ready and your phone on. Hotline ${contact?.hotline ?? ""}`.trim()
    const error = await sendSms(sms, p, text)
    await ctx.runMutation(internal.outbound.logSms, { phone: p, text, status: error ? "failed" : "sent", error: error ?? undefined })
    if (error) throw new Error(`SMS check failed: ${error}`)
    return "sent"
  },
})
