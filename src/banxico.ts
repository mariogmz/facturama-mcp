/**
 * Banxico FIX exchange rate (USD/MXN), the rate the DOF publishes and SAT expects on a CFDI.
 * Source: Banxico SIE API, series SF43718 (FIX, by determination date). It needs a free token
 * (https://www.banxico.org.mx/SieAPIRest/service/v1/token), sent as the Bmx-Token header.
 */
export interface FixRate {
  currency: "USD";
  /** MXN per 1 USD */
  rate: number;
  /** Banxico determination date (YYYY-MM-DD) of the rate used. */
  determinedOn: string;
  source: "Banxico FIX (SIE SF43718), published in the DOF";
}

import { pickFix, type FixRow } from "./cfdi/rules.js";

const SERIES = "SF43718";
const BASE = "https://www.banxico.org.mx/SieAPIRest/service/v1/series";

const iso = (d: Date) => d.toISOString().slice(0, 10);
const fromBanxicoDate = (s: string) => { const [d, m, y] = s.split("/"); return `${y}-${m}-${d}`; };

/**
 * FIX rows determined between `first` and `last` (inclusive, YYYY-MM-DD) in one Banxico request.
 * Use this for audits so a whole period costs one call instead of one per invoice.
 */
export async function fetchFixRows(token: string | undefined, first: string, last: string, f: typeof fetch = fetch): Promise<FixRow[]> {
  if (!token) throw new Error("Banxico lookup is not configured (BANXICO_TOKEN is not set). Ask the user for the exchange rate instead.");
  let res: Response;
  try {
    res = await f(`${BASE}/${SERIES}/datos/${first}/${last}`, { headers: { "Bmx-Token": token, Accept: "application/json" } });
  } catch {
    throw new Error("Could not reach Banxico. Ask the user for the exchange rate instead.");
  }
  if (!res.ok) throw new Error(`Banxico returned HTTP ${res.status}. Ask the user for the exchange rate instead.`);
  const body = (await res.json().catch(() => null)) as any;
  const rows: { fecha: string; dato: string }[] = body?.bmx?.series?.[0]?.datos ?? [];
  return rows
    .map((r) => ({ on: fromBanxicoDate(r.fecha), rate: Number(r.dato) }))
    .filter((r) => Number.isFinite(r.rate) && r.rate > 0);
}

/** Days of history fetchFixRate looks back, to cover weekends and holidays. */
export const FIX_LOOKBACK_DAYS = 15;

/**
 * The FIX determined on a banking day is published in the DOF the next banking day, so the rate in force
 * for an invoice dated `date` is the latest one determined strictly before it.
 */
export async function fetchFixRate(token: string | undefined, date: string, f: typeof fetch = fetch): Promise<FixRate> {
  const end = new Date(`${date}T00:00:00Z`);
  const last = new Date(end.getTime() - 86_400_000);
  const first = new Date(end.getTime() - FIX_LOOKBACK_DAYS * 86_400_000);
  const rows = await fetchFixRows(token, iso(first), iso(last), f);
  const best = pickFix(rows, date);
  if (!best) throw new Error("Banxico returned no FIX rate for that period. Ask the user for the exchange rate instead.");
  return { currency: "USD", rate: best.rate, determinedOn: best.on, source: "Banxico FIX (SIE SF43718), published in the DOF" };
}
