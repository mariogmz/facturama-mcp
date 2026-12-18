import { normUuid } from "../cfdi/rules.js";
import { decodeBase64Utf8, type FacturamaClient } from "./client.js";

const PAGE_SIZE = 10;
/** Pages scanned when the keyword filter does not find a UUID: 25 pages = the latest 250 invoices. */
export const UUID_SCAN_PAGES = 25;

export interface ListedInvoice {
  Id: string;
  Folio?: string;
  Serie?: string;
  Date?: string;
  Uuid?: string;
  Status?: string;
  Rfc?: string;
  TaxName?: string;
  Total?: number;
}

export const isActive = (status: unknown) => String(status ?? "").toLowerCase() === "active";

/**
 * Find an issued invoice by stamp UUID by scanning the latest pages (newest first).
 * Verified in the sandbox: the list `keyword` filter does NOT match UUIDs, so it is not used.
 * Returns undefined when it is not positively found; callers must treat that as "reject".
 */
export async function findIssuedByUuid(client: FacturamaClient, uuid: string): Promise<ListedInvoice | undefined> {
  const want = normUuid(uuid);
  const match = (rows: ListedInvoice[]) => rows.find((r) => r.Uuid && normUuid(r.Uuid) === want);
  const asRows = (d: unknown) => (Array.isArray(d) ? (d as ListedInvoice[]) : []);

  for (let page = 0; page < UUID_SCAN_PAGES; page++) {
    const { data } = await client.get<ListedInvoice[]>("/cfdi", { type: "issued", page, status: "all" });
    const rows = asRows(data);
    const found = match(rows);
    if (found) return found;
    if (rows.length < PAGE_SIZE) break;
  }
  return undefined;
}

/** Stamped XML of an issued invoice as text. */
export async function fetchIssuedXml(client: FacturamaClient, id: string): Promise<string> {
  const { data } = await client.get<{ Content?: string }>(`/cfdi/xml/issued/${encodeURIComponent(id)}`);
  if (!data?.Content) throw new Error("Facturama returned no XML for that invoice");
  return decodeBase64Utf8(data.Content);
}

export interface InvoiceCore {
  id: string;
  folio?: string;
  serie?: string;
  date?: string;
  status: string;
  uuid?: string;
  currency?: string;
  exchangeRate?: number;
  total?: number;
  receiverRfc?: string;
  receiverName?: string;
  /** Stamp time (TaxStamp.Date, Mexico City local) when Facturama returns it. */
  stampedAt?: string;
}

export async function getInvoiceCore(client: FacturamaClient, id: string): Promise<InvoiceCore> {
  const { data } = await client.get<any>(`/cfdi/${encodeURIComponent(id)}`, { type: "issued" });
  if (!data?.Id) throw new Error("Invoice not found");
  return {
    id: data.Id, folio: data.Folio, serie: data.Serie || undefined, date: data.Date, status: String(data.Status ?? ""),
    uuid: data.Complement?.TaxStamp?.Uuid, currency: data.Currency, exchangeRate: data.ExchangeRate != null ? Number(data.ExchangeRate) : undefined,
    total: data.Total != null ? Number(data.Total) : undefined, receiverRfc: data.Receiver?.Rfc, receiverName: data.Receiver?.Name,
    stampedAt: data.Complement?.TaxStamp?.Date,
  };
}
