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

const SERIES = "SF43718";
const BASE = "https://www.banxico.org.mx/SieAPIRest/service/v1/series";

const iso = (d: Date) => d.toISOString().slice(0, 10);
const fromBanxicoDate = (s: string) => { const [d, m, y] = s.split("/"); return `${y}-${m}-${d}`; };

/**
 * The FIX determined on a banking day is published in the DOF the next banking day, so the rate in force
 * for an invoice dated `date` is the latest one determined strictly before it.
 */
export async function fetchFixRate(token: string | undefined, date: string, f: typeof fetch = fetch): Promise<FixRate> {
  if (!token) throw new Error("Banxico lookup is not configured (BANXICO_TOKEN is not set). Ask the user for the exchange rate instead.");
  const end = new Date(`${date}T00:00:00Z`);
  const last = new Date(end.getTime() - 86_400_000);
  const first = new Date(end.getTime() - 15 * 86_400_000);
  let res: Response;
  try {
    res = await f(`${BASE}/${SERIES}/datos/${iso(first)}/${iso(last)}`, { headers: { "Bmx-Token": token, Accept: "application/json" } });
  } catch {
    throw new Error("Could not reach Banxico. Ask the user for the exchange rate instead.");
  }
  if (!res.ok) throw new Error(`Banxico returned HTTP ${res.status}. Ask the user for the exchange rate instead.`);
  const body = (await res.json().catch(() => null)) as any;
  const rows: { fecha: string; dato: string }[] = body?.bmx?.series?.[0]?.datos ?? [];
  const best = rows
    .map((r) => ({ on: fromBanxicoDate(r.fecha), rate: Number(r.dato) }))
    .filter((r) => Number.isFinite(r.rate) && r.rate > 0)
    .sort((a, b) => a.on.localeCompare(b.on))
    .at(-1);
  if (!best) throw new Error("Banxico returned no FIX rate for that period. Ask the user for the exchange rate instead.");
  return { currency: "USD", rate: best.rate, determinedOn: best.on, source: "Banxico FIX (SIE SF43718), published in the DOF" };
}
