import { z } from "zod";
import { mexicoCityDate } from "../cfdi/build.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { decodeBase64Bytes } from "../facturama/client.js";
import { guard, json, text, type ToolContext } from "./common.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

export const CATALOGS = [
  "CfdiUses", "PaymentForms", "PaymentMethods", "FiscalRegimens", "ProductsOrServices",
  "Units", "PostalCodes", "Currencies", "Countries", "CfdiTypes", "RelationTypes", "Banks",
] as const;

export function registerReadTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool("search_cfdis", {
    title: "Search issued CFDIs",
    description: "List invoices issued from this Facturama account, newest first, 10 per page. Filter by folio, serie, status (active/canceled), date range (YYYY-MM-DD), or receiver name.",
    inputSchema: z.object({
      page: z.number().int().min(0).default(0),
      folio: z.string().optional(),
      status: z.enum(["active", "canceled", "all"]).optional(),
      date_start: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(),
      date_end: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(),
      receiver_name: z.string().optional(),
      keyword: z.string().optional(),
    }),
    annotations: READ,
  }, (a) => guard(async () => {
    const { data } = await ctx.client.get<any[]>("/cfdi", {
      type: "issued", page: a.page, folio: a.folio, status: a.status, dateStart: a.date_start,
      dateEnd: a.date_end, taxEntityName: a.receiver_name, keyword: a.keyword,
    });
    const rows = (Array.isArray(data) ? data : []).map((r) => ({
      id: r.Id, folio: r.Folio, serie: r.Serie || undefined, date: r.Date, receiver: r.TaxName, receiver_rfc: r.Rfc,
      subtotal: r.Subtotal, total: r.Total, uuid: r.Uuid, status: r.Status, payment_method: r.PaymentMethod,
    }));
    return json({ page: a.page, count: rows.length, has_more: rows.length === 10, invoices: rows });
  }));

  server.registerTool("get_cfdi", {
    title: "Get a CFDI",
    description: "Details of one issued invoice by its Facturama id (from search_cfdis), including currency, exchange rate, taxes and stamp UUID.",
    inputSchema: z.object({ id: z.string().min(1) }),
    annotations: READ,
  }, ({ id }) => guard(async () => {
    const { data } = await ctx.client.get<any>(`/cfdi/${encodeURIComponent(id)}`, { type: "issued" });
    const stamp = data?.Complement?.TaxStamp;
    return json({
      id: data.Id, folio: data.Folio, serie: data.Serie || undefined, date: data.Date, status: data.Status,
      currency: data.Currency, exchange_rate: data.ExchangeRate, subtotal: data.Subtotal, discount: data.Discount,
      total: data.Total, payment_form: data.PaymentTerms, payment_method: data.PaymentMethod,
      receiver: data.Receiver, items: data.Items, taxes: data.Taxes, uuid: stamp?.Uuid, stamped_at: stamp?.Date,
    });
  }));

  server.registerTool("download_cfdi", {
    title: "Download a CFDI file",
    description: "Get the XML of an issued invoice as text, or a one-time download link (valid 10 minutes) for the PDF. Never returns base64.",
    inputSchema: z.object({ id: z.string().min(1), format: z.enum(["xml", "pdf"]) }),
    annotations: READ,
  }, ({ id, format }) => guard(async () => {
    const { data } = await ctx.client.get<{ Content: string }>(`/cfdi/${format}/issued/${encodeURIComponent(id)}`);
    if (!data?.Content) throw new Error("Facturama returned no file content");
    if (format === "xml") {
      return text(new TextDecoder("utf-8").decode(decodeBase64Bytes(data.Content)));
    }
    const key = crypto.getRandomValues(new Uint8Array(16));
    const token = [...key].map((b) => b.toString(16).padStart(2, "0")).join("");
    await ctx.kv.put(`pdf:${token}`, decodeBase64Bytes(data.Content), { expirationTtl: 600 });
    return json({ url: `${ctx.origin}/files/${token}`, expires_in_seconds: 600, single_use: true });
  }));

  server.registerTool("search_clients", {
    title: "Search saved clients",
    description: "Find saved receivers by name or RFC. Use the returned id as client_id in prepare_cfdi.",
    inputSchema: z.object({ search: z.string().default(""), start: z.number().int().min(0).default(0), length: z.number().int().min(1).max(100).default(20) }),
    annotations: READ,
  }, (a) => guard(async () => {
    const { data } = await ctx.client.get<any>("/clients", { start: a.start, length: a.length, search: a.search });
    return json({ total: data?.recordsFiltered, clients: (data?.data ?? []).map((c: any) => ({
      id: c.Id, rfc: c.Rfc, name: c.Name, fiscal_regime: c.FiscalRegime, cfdi_use: c.CfdiUse,
      tax_residence: c.TaxResidence || undefined, tax_registration_number: c.NumRegIdTrib || undefined,
    })) });
  }));

  server.registerTool("search_products", {
    title: "Search saved products",
    description: "Find saved products/services by name or code, with their SAT product code, unit code and taxes.",
    inputSchema: z.object({ search: z.string().default(""), start: z.number().int().min(0).default(0), length: z.number().int().min(1).max(100).default(20) }),
    annotations: READ,
  }, (a) => guard(async () => {
    const { data } = await ctx.client.get<any>("/products", { start: a.start, length: a.length, search: a.search });
    return json({ total: data?.recordsFiltered, products: (data?.data ?? []).map((p: any) => ({
      id: p.Id, name: p.Name, description: p.Description, product_code: p.CodeProdServ, unit_code: p.UnitCode,
      unit: p.Unit, price: p.Price, taxes: p.Taxes,
    })) });
  }));

  server.registerTool("lookup_sat_catalog", {
    title: "Look up a SAT catalog",
    description: "Look up valid SAT codes before building an invoice: product/service codes (ProductsOrServices), units, CFDI uses, payment forms and methods, fiscal regimes, postal codes, currencies, countries. Use keyword to narrow large catalogs (ProductsOrServices, Units, PostalCodes need one).",
    inputSchema: z.object({ catalog: z.enum(CATALOGS), keyword: z.string().optional() }),
    annotations: READ,
  }, ({ catalog, keyword }) => guard(async () => {
    const { data } = await ctx.client.get<any[]>(`/Catalogs/${catalog}`, { keyword });
    const rows = Array.isArray(data) ? data : [];
    return json({ catalog, count: rows.length, truncated: rows.length > 50, items: rows.slice(0, 50) });
  }));

  if (ctx.fixRate) {
    const fixRate = ctx.fixRate;
    server.registerTool("get_exchange_rate", {
      title: "Get the Banxico FIX exchange rate (USD)",
      description: "USD/MXN FIX rate published in the DOF, the rate SAT expects on a CFDI. Returns the rate in force on the given date (default today, Mexico City): the latest one determined before that date.",
      inputSchema: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Invoice date, YYYY-MM-DD. Defaults to today.") }),
      annotations: READ,
    }, ({ date }) => guard(async () => json(await fixRate(date ?? mexicoCityDate().slice(0, 10)))));
  }
}
