import type { FacturamaClient } from "./client.js";

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

const PAGE_SIZE = 10;
const MAX_PAGES = 5;

interface ListedCfdi {
  Folio?: string;
  Serie?: string;
}

/** Highest purely numeric folio among the latest issued invoices for this serie (0 when none). */
export async function highestNumericFolio(client: FacturamaClient, serie: string | undefined): Promise<number> {
  let max = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data } = await client.get<ListedCfdi[]>("/cfdi", { type: "issued", page });
    const rows = Array.isArray(data) ? data : [];
    for (const r of rows) {
      if ((r.Serie ?? "") !== (serie ?? "")) continue;
      if (r.Folio && /^\d{1,12}$/.test(r.Folio)) max = Math.max(max, Number(r.Folio));
    }
    if (rows.length < PAGE_SIZE) break;
  }
  return max;
}

/**
 * Next sequential folio. A KV high-water mark stops two quick `prepare` calls from
 * choosing the same number before either has been stamped.
 */
export async function nextSequentialFolio(
  client: FacturamaClient,
  kv: KvLike,
  scope: string,
  serie: string | undefined,
): Promise<string> {
  const key = `folio:${scope}:${serie ?? ""}`;
  const fromApi = await highestNumericFolio(client, serie);
  const reserved = Number((await kv.get(key)) ?? 0) || 0;
  const next = Math.max(fromApi, reserved) + 1;
  await kv.put(key, String(next), { expirationTtl: 60 * 60 * 24 * 30 });
  return String(next);
}

export function uuidFolio(): string {
  return crypto.randomUUID();
}
