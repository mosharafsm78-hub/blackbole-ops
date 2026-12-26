// Mutation builders for files that deliberately skip the order/stock triggers in convex/functions.ts.
// These keep only the Inventory summary (convex/invMeta.ts) and the order search helper (convex/orderFind.ts) in step, so every product or size change, from any
// mutation, updates it. Nothing else about those mutations changes.
import { mutation as rawMutation, internalMutation as rawInternalMutation } from "./_generated/server"
import type { DataModel } from "./_generated/dataModel"
import { Triggers } from "convex-helpers/server/triggers"
import { customCtx, customMutation } from "convex-helpers/server/customFunctions"
import { registerInvMeta } from "./invMeta"
import { registerOrderFind } from "./orderFind"

const triggers = new Triggers<DataModel>()
registerInvMeta(triggers)
// The order search helper must see these files' order writes too (convex/orderFind.ts)
registerOrderFind(triggers)

export const mutation = customMutation(rawMutation, customCtx(triggers.wrapDB))
export const internalMutation = customMutation(rawInternalMutation, customCtx(triggers.wrapDB))
