import type { Doc } from "./_generated/dataModel"

// Size label shown everywhere (catalog.ts re-exports it). Kept in its own file so convex/invMeta.ts can use it
// without importing catalog.ts.
export function variantLabel(vr: Pick<Doc<"variants">, "title" | "web">): string {
  const opts = Object.values((vr.web?.options ?? {}) as Record<string, string>).map((x) => String(x ?? "").trim()).filter(Boolean)
  const t = vr.title.trim()
  const missing = opts.filter((o) => !t.toLowerCase().split(/\s*\/\s*/).includes(o.toLowerCase()))
  return missing.length ? [...missing, t].join(" / ") : t
}
