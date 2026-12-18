import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { buildCfdi, mexicoCityDate, type CfdiInput, type ReceiverInput } from "../cfdi/build.js";
import { round } from "../cfdi/money.js";
import type { ItemInput } from "../cfdi/totals.js";
import { FacturamaError } from "../facturama/client.js";
import { nextSequentialFolio, uuidFolio } from "../facturama/folio.js";
import { findIssuedByUuid, isActive } from "../facturama/lookup.js";
import { normUuid, validateDateWindow, validateRelation } from "../cfdi/rules.js";
import { fail, guard, json, scope, text, type ToolContext, type ToolResult } from "./common.js";

const PREVIEW_TTL = 30 * 60;
const ISSUED_TTL = 7 * 24 * 60 * 60;

const taxSchema = z.object({
  name: z.enum(["IVA", "IEPS", "ISR"]),
  rate: z.number().min(0).describe("Fraction, 0.16 = 16%. 0 is a real 0% tax."),
  is_retention: z.boolean().default(false),
});

const itemSchema = z.object({
  product_code: z.string().describe("SAT product/service code (use lookup_sat_catalog ProductsOrServices)"),
  unit_code: z.string().describe("SAT unit code, e.g. E48 service, H87 piece (lookup_sat_catalog Units)"),
  unit_name: z.string().optional(),
  description: z.string(),
  identification_number: z.string().optional(),
  quantity: z.number().positive(),
  unit_price: z.number().min(0).describe("Price per unit in the invoice currency, before tax"),
  discount: z.number().min(0).optional(),
  tax_object: z.enum(["01", "02", "03", "04"]).optional().describe("SAT ObjetoImp. 01 = not subject to tax. Default 02."),
  iva: z.union([z.number().min(0), z.literal("exento")]).optional()
    .describe("IVA shortcut: 0.16, 0.08, 0 (0% rate, taxed at zero) or \"exento\" (exempt). Defaults to the deployment default."),
  taxes: z.array(taxSchema).optional().describe("Full tax list; overrides `iva`. Use for retentions or IEPS."),
});

const receiverSchema = z.object({
  client_id: z.string().optional().describe("Id of a saved client (search_clients). Other fields override it."),
  rfc: z.string().optional(),
  name: z.string().optional(),
  fiscal_regime: z.string().optional().describe("SAT fiscal regime code of the receiver"),
  cfdi_use: z.string().optional().describe("SAT CFDI use code, e.g. G03, S01"),
  tax_zip_code: z.string().optional().describe("Receiver tax postal code. For a foreign receiver defaults to the expedition place."),
  tax_residence: z.string().optional().describe("Foreign receivers only: country, e.g. USA"),
  tax_registration_number: z.string().optional().describe("Foreign receivers only: foreign tax id"),
});

export const prepareSchema = z.object({
  receiver: receiverSchema,
  items: z.array(itemSchema).min(1),
  currency: z.string().length(3).optional().describe("Defaults to the deployment default (often MXN)."),
  exchange_rate: z.number().positive().optional().describe("MXN per 1 unit of currency. For USD, omit it to use the Banxico FIX rate (the one the DOF publishes, what SAT expects); the summary shows which rate was used. Other non-MXN currencies need the rate from the user. Must be omitted for MXN."),
  payment_form: z.string().optional().describe("SAT payment form code, e.g. 03 transfer"),
  payment_method: z.literal("PUE").default("PUE"),
  exportation: z.enum(["01", "04"]).optional().describe("SAT Exportacion. 01 (default): not a customs export, also used for exported services at 0% IVA. 04: definitive export with a key other than A1. 02 and 03 are not supported because they require the Comercio Exterior complement."),
  expedition_place: z.string().regex(/^\d{5}$/).optional().describe("5-digit postal code of the expedition place. Defaults to the account's branch."),
  serie: z.string().max(25).optional(),
  folio: z.string().max(40).optional().describe("Override the automatic folio"),
  observations: z.string().optional(),
  order_number: z.string().optional(),
  payment_conditions: z.string().optional(),
  relation: z.object({
    type: z.enum(["01", "02", "03", "04", "05", "06", "07", "08", "09"]).describe("SAT TipoRelacion. 04 = substitution of previous CFDIs (use it for a corrected replacement before canceling the original with motive 01). Facturama accepts 01-07 only."),
    uuids: z.array(z.string()).min(1).describe("UUIDs of invoices already issued from this account. Each is checked before anything is saved."),
  }).optional().describe("Related CFDIs (CfdiRelacionados). Optional."),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/).optional().describe("Invoice date and time, Mexico City local time, YYYY-MM-DDTHH:mm:ss. Must not be in the future nor more than 72 hours before stamping (SAT rule); re-checked when issuing. Default: now."),
});
export type PrepareArgs = z.infer<typeof prepareSchema>;

interface StoredPreview {
  status: "pending" | "issued";
  body: Record<string, unknown>;
  totals: { subtotal: number; total: number };
  summary: string;
  createdAt: string;
  /** True when the user chose the date; the 72h window is re-checked at issue time. */
  dateSupplied?: boolean;
  /** Set before the first POST, so a retry looks for an already-stamped invoice before enforcing the window. */
  attemptedAt?: string;
  result?: Record<string, unknown>;
}

const previewKey = (ctx: ToolContext, id: string) => `preview:${scope(ctx)}:${id}`;

async function resolveReceiver(ctx: ToolContext, r: PrepareArgs["receiver"]): Promise<ReceiverInput> {
  let saved: any = {};
  if (r.client_id) {
    ({ data: saved } = await ctx.client.get<any>(`/client/${encodeURIComponent(r.client_id)}`));
  }
  const rfc = r.rfc ?? saved.Rfc;
  const name = r.name ?? saved.Name;
  const fiscalRegime = r.fiscal_regime ?? saved.FiscalRegime;
  const cfdiUse = r.cfdi_use ?? saved.CfdiUse;
  if (!rfc || !name || !fiscalRegime || !cfdiUse) {
    throw new Error("Receiver needs rfc, name, fiscal_regime and cfdi_use (give them directly or pass a client_id that has them)");
  }
  return {
    rfc, name, fiscalRegime, cfdiUse,
    taxZipCode: r.tax_zip_code ?? saved.TaxZipCode ?? saved.Address?.ZipCode,
    taxResidence: r.tax_residence ?? (saved.TaxResidence || undefined),
    taxRegistrationNumber: r.tax_registration_number ?? (saved.NumRegIdTrib || undefined),
  };
}

async function resolveExpeditionPlace(ctx: ToolContext, given?: string): Promise<string> {
  if (given) return given;
  if (ctx.defaults.expeditionPlace) return ctx.defaults.expeditionPlace;
  const { data } = await ctx.client.get<any[]>("/BranchOffice");
  const branch = (Array.isArray(data) ? data : []).find((b) => b.IsDefault) ?? data?.[0];
  const zip = branch?.Address?.ZipCode;
  if (!zip) throw new Error("expedition_place is required (no default configured and no branch office found)");
  return String(zip);
}

function mapItem(i: PrepareArgs["items"][number]): ItemInput {
  return {
    productCode: i.product_code, unitCode: i.unit_code, unitName: i.unit_name, description: i.description,
    identificationNumber: i.identification_number, quantity: i.quantity, unitPrice: i.unit_price, discount: i.discount,
    taxObject: i.tax_object, iva: i.iva,
    taxes: i.taxes?.map((t) => ({ name: t.name, rate: t.rate, isRetention: t.is_retention })),
  };
}

/** Every related UUID must be an issued invoice of this account (fails closed when not found). Type 04 targets must still be active. */
async function checkRelatedInvoices(ctx: ToolContext, rel: { type: string; uuids: string[] }): Promise<string[]> {
  const lines: string[] = [];
  for (const u of rel.uuids) {
    const hit = await findIssuedByUuid(ctx.client, u);
    if (!hit) throw new Error(`Related UUID ${u} was not found among the latest issued invoices of this account (environment ${ctx.environment}). Check the UUID, or confirm it was issued here.`);
    if (rel.type === "04" && !isActive(hit.Status)) throw new Error(`Related invoice ${hit.Serie ?? ""}${hit.Folio ?? ""} (${u}) is ${hit.Status ?? "not active"}; a type 04 substitution must point to an active invoice.`);
    lines.push(`Related (type ${rel.type}): ${hit.Serie ?? ""}${hit.Folio ?? "?"}, UUID ${normUuid(u)}, ${hit.TaxName ?? ""}, total ${hit.Total ?? "?"}, status ${hit.Status ?? "?"}`);
  }
  return lines;
}

export async function prepareCfdi(ctx: ToolContext, a: PrepareArgs): Promise<ToolResult> {
  const d = ctx.defaults;
  const currency = (a.currency ?? d.currency).toUpperCase();
  const [receiver, expeditionPlace] = await Promise.all([resolveReceiver(ctx, a.receiver), resolveExpeditionPlace(ctx, a.expedition_place)]);
  const folio = a.folio ?? (d.folioStrategy === "uuid" ? uuidFolio() : await nextSequentialFolio(ctx.client, ctx.kv, scope(ctx), a.serie));
  if (a.date) validateDateWindow(a.date);
  const date = a.date ?? mexicoCityDate();
  let relation: { type: string; uuids: string[] } | undefined;
  let relationLines: string[] = [];
  if (a.relation) {
    relation = validateRelation(a.relation);
    relationLines = await checkRelatedInvoices(ctx, relation);
  }
  let exchangeRate = a.exchange_rate;
  let rateSource = exchangeRate !== undefined ? (a.date ? `given by the user; not looked up against the FIX for ${a.date.slice(0, 10)}` : "given by the user") : "";
  if (currency !== "MXN" && exchangeRate === undefined) {
    if (currency !== "USD" || !ctx.fixRate) throw new Error(`exchange_rate (MXN per 1 ${currency}) is required: ask the user for it.${currency === "USD" ? " (Banxico FIX lookup is not configured here.)" : ""}`);
    const fix = await ctx.fixRate(date.slice(0, 10));
    exchangeRate = fix.rate;
    rateSource = `${fix.source}, determined ${fix.determinedOn}`;
  }
  const input: CfdiInput = {
    currency, exchangeRate, paymentForm: a.payment_form ?? d.paymentForm, paymentMethod: a.payment_method,
    cfdiType: "I", exportation: a.exportation ?? d.exportation, expeditionPlace, serie: a.serie, folio,
    date, observations: a.observations, orderNumber: a.order_number, paymentConditions: a.payment_conditions,
    receiver, items: a.items.map(mapItem), defaultIva: d.iva, relation,
  };
  const { body, totals } = buildCfdi(input, d.rateBand);
  const mxn = input.exchangeRate ? round(totals.total * input.exchangeRate) : undefined;
  const summary = [
    `Invoice ${a.serie ?? ""}${folio} dated ${input.date} (Mexico City${a.date ? ", chosen by the user; must be within 72h of stamping" : ""}), expedition place ${expeditionPlace}`,
    ...relationLines,
    `Receiver: ${receiver.name} (${receiver.rfc})${receiver.taxResidence ? `, residence ${receiver.taxResidence}` : ""}`,
    `Currency: ${currency}${input.exchangeRate ? ` at ${input.exchangeRate} MXN per ${currency} (${rateSource})` : ""}`,
    ...totals.items.map((it, n) => {
      const tax = it.exempt ? "IVA exempt" : it.taxes.length ? it.taxes.map((t) => `${t.name}${t.isRetention ? " retention" : ""} ${round(t.rate * 100, 4)}%`).join(", ") : it.taxObject === "01" ? "not subject to tax" : "no tax lines";
      return `  ${n + 1}. ${it.input.description}: ${it.input.quantity} x ${it.input.unitPrice} = ${it.subtotal}${it.discount ? ` (discount ${it.discount})` : ""}; ${tax}`;
    }),
    `Subtotal ${totals.subtotal}, taxes ${totals.taxesTransferred}${totals.taxesRetained ? `, retained ${totals.taxesRetained}` : ""}, TOTAL ${totals.total} ${currency}${mxn !== undefined ? ` (about ${mxn} MXN)` : ""}`,
    `Payment: form ${input.paymentForm}, method ${input.paymentMethod}; exportation ${input.exportation}; environment ${ctx.environment}`,
  ].join("\n");

  const id = crypto.randomUUID();
  const stored: StoredPreview = { status: "pending", body, totals: { subtotal: totals.subtotal, total: totals.total }, summary, createdAt: new Date().toISOString(), dateSupplied: a.date ? true : undefined };
  await ctx.kv.put(previewKey(ctx, id), JSON.stringify(stored), { expirationTtl: PREVIEW_TTL });
  return json({
    preview_id: id, expires_in_minutes: PREVIEW_TTL / 60, environment: ctx.environment, summary,
    next_step: "Nothing has been issued. Show this summary to the user; only after they approve, call issue_cfdi with this preview_id.",
  });
}

export async function issueCfdi(ctx: ToolContext, previewId: string): Promise<ToolResult> {
  const key = previewKey(ctx, previewId);
  const raw = await ctx.kv.get(key);
  if (!raw) return fail("Unknown or expired preview_id. Run prepare_cfdi again.");
  const stored = JSON.parse(raw) as StoredPreview;
  if (stored.status === "issued") return json({ already_issued: true, ...stored.result });

  const folio = String(stored.body.Folio);
  const send = () => ctx.client.request<any>("POST", "/3/cfdis", { body: stored.body });
  let created: any;
  let status: number;
  let alreadyThere: any;
  if (stored.attemptedAt) {
    // A previous attempt may have stamped: look first, so an expired 72h window never blocks retrieving it.
    alreadyThere = await findByFolioAndDate(ctx, folio, String(stored.body.Date), stored.body.Serie as string | undefined).catch(() => undefined);
  }
  if (!alreadyThere) {
    if (stored.dateSupplied) validateDateWindow(String(stored.body.Date));
    if (!stored.attemptedAt) {
      stored.attemptedAt = new Date().toISOString();
      await ctx.kv.put(key, JSON.stringify(stored), { expirationTtl: PREVIEW_TTL });
    }
  }
  try {
    if (alreadyThere) {
      created = alreadyThere;
      status = 208;
    } else {
      ({ data: created, status } = await send());
    }
  } catch (e) {
    // Timeout or server trouble: the invoice may exist. Look it up by folio before reporting.
    if (!(e instanceof FacturamaError) || (e.status !== 0 && e.status < 500)) throw e;
    const found = await findByFolioAndDate(ctx, folio, String(stored.body.Date), stored.body.Serie as string | undefined).catch(() => undefined);
    if (!found) {
      return fail(`${e.message}. Unknown whether the invoice was created. Retrying issue_cfdi with the same preview_id is safe: Facturama returns the existing invoice if it was stamped instead of creating a second one.`);
    }
    created = found;
    status = 208;
  }

  const stamp = created?.Complement?.TaxStamp;
  const result = {
    id: created.Id, folio: created.Folio, serie: created.Serie || undefined, uuid: stamp?.Uuid, date: created.Date,
    total: created.Total, currency: created.Currency, exchange_rate: created.ExchangeRate,
    existing_invoice_returned: status === 208 || undefined,
    total_matches_preview: round(Number(created.Total)) === stored.totals.total,
  };
  await ctx.kv.put(key, JSON.stringify({ ...stored, status: "issued", result } satisfies StoredPreview), { expirationTtl: ISSUED_TTL });
  return json(result.total_matches_preview ? result : { ...result, warning: `Stamped total ${created.Total} differs from the previewed total ${stored.totals.total}. Check the invoice.` });
}

async function findByFolioAndDate(ctx: ToolContext, folio: string, date: string, serie?: string) {
  const { data } = await ctx.client.get<any[]>("/cfdi", { type: "issued", page: 0, folio });
  const hit = (Array.isArray(data) ? data : []).find((r) => r.Folio === folio && (r.Serie ?? "") === (serie ?? "") && r.Date === date);
  if (!hit) return undefined;
  const { data: full } = await ctx.client.get<any>(`/cfdi/${encodeURIComponent(hit.Id)}`, { type: "issued" });
  return full;
}

export function registerIssueTools(server: McpServer, ctx: ToolContext, writes: boolean): void {
  if (!writes) return; // prod stays read-only unless PROD_ALLOW_WRITES=true
  server.registerTool("prepare_cfdi", {
    title: "Prepare a CFDI (does not issue)",
    description:
      "Validate an invoice, pick a folio, compute totals and save the exact request. Does NOT stamp anything. " +
      "Before calling: look up SAT codes with lookup_sat_catalog, find the receiver with search_clients, and for a non-MXN currency other than USD get the exchange rate from the user (for USD leave exchange_rate out: the Banxico FIX is used and shown in the summary; pass it only if the user gives a different rate). " +
      "To correct an invoice with a wrong exchange rate: prepare a replacement with relation {type: \"04\", uuids: [original UUID]} (and a `date` if it must keep the original day, max 72h back), issue it after approval, and only then use prepare_cancel_cfdi on the original; issuing and canceling are separate approvals. " +
      "Show the returned summary to the user and wait for approval, then call issue_cfdi.",
    inputSchema: prepareSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, (a) => guard(() => prepareCfdi(ctx, a)));

  server.registerTool("issue_cfdi", {
    title: "Issue (stamp) a prepared CFDI",
    description:
      "Stamp the invoice saved by prepare_cfdi. This creates a legally valid tax invoice (a real one in production) and cannot be undone from here. " +
      "Only call after the user has seen the prepare_cfdi summary and explicitly approved. Safe to retry with the same preview_id after a timeout.",
    inputSchema: z.object({ preview_id: z.string().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, ({ preview_id }) => guard(() => issueCfdi(ctx, preview_id)));
}
