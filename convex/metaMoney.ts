// Meta reports ad spend in each ad account's own currency. Everything in Ops is in taka, so a dollar account's
// spend is turned into taka here, with the rate set in Settings → Meta Ads (taka paid per $1), else Ops' usual rate.

/** Taka per US dollar when no rate is set for the account (the same rate Ops uses for China imports). */
export const DEFAULT_USD_TO_BDT = 127

export type MetaAccount = { id: string; name: string; locationId?: string; currency?: string; bdtRate?: number }

/** How many taka one unit of the account's money is. rate null: unknown currency with no rate set (spend can't be counted). */
export function takaRate(acc: Pick<MetaAccount, "currency" | "bdtRate">, metaCurrency?: string | null): { currency: string; rate: number | null; assumed: boolean } {
  const currency = String(metaCurrency || acc.currency || "BDT").toUpperCase()
  if (currency === "BDT") return { currency, rate: 1, assumed: false }
  if (acc.bdtRate && acc.bdtRate > 0) return { currency, rate: acc.bdtRate, assumed: false }
  if (currency === "USD") return { currency, rate: DEFAULT_USD_TO_BDT, assumed: true }
  return { currency, rate: null, assumed: true }
}

/** The account's currency as Meta reports it (null when Meta can't be reached). */
export async function accountCurrency(token: string, id: string): Promise<string | null> {
  try {
    const j: any = await (await fetch(`https://graph.facebook.com/v21.0/act_${id}?fields=currency&access_token=${encodeURIComponent(token)}`)).json()
    return j?.currency ? String(j.currency) : null
  } catch { return null }
}
