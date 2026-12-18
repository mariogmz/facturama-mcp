import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { FIX_LOOKBACK_DAYS } from "../banxico.js";
import { round } from "../cfdi/money.js";
import { pickFix } from "../cfdi/rules.js";
import { getInvoiceCore, isActive, type ListedInvoice } from "../facturama/lookup.js";
import { guard, json, type ToolContext, type ToolResult } from "./common.js";

const PAGE_SIZE = 10;
const MAX_PAGES = 30;
const CONCURRENCY = 5;
const DAY = 86_400_000;

export interface AuditArgs {
  date_start: string;
  date_end: string;
  threshold_pct?: number;
  max_invoices?: number;
  start_page?: number;
}

/** Run `fn` over `items` with at most `limit` in flight, keeping input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const currencyCode = (c: unknown) => /^[A-Za-z]{3}/.exec(String(c ?? ""))?.[0]?.toUpperCase();
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function auditExchangeRates(ctx: ToolContext, a: AuditArgs): Promise<ToolResult> {
  if (!ctx.fixRows) throw new Error("Banxico lookup is not configured (BANXICO_TOKEN is not set).");
  const threshold = a.threshold_pct ?? 3;
  const maxInvoices = a.max_invoices ?? 100;
  const startPage = a.start_page ?? 0;
  if (a.date_start > a.date_end) throw new Error("date_start must not be after date_end");

  // 1. Page through active issued invoices, 10 per page, server-side.
  const rows: ListedInvoice[] = [];
  let page = startPage;
  let truncated = false;
  for (let n = 0; n < MAX_PAGES; n++) {
    const { data } = await ctx.client.get<ListedInvoice[]>("/cfdi", { type: "issued", page, status: "active", dateStart: a.date_start, dateEnd: a.date_end });
    const batch = Array.isArray(data) ? data : [];
    rows.push(...batch.filter((r) => isActive(r.Status ?? "active")));
    page++;
    if (batch.length < PAGE_SIZE) break; // last page
    if (rows.length >= maxInvoices || n === MAX_PAGES - 1) { truncated = true; break; }
  }

  // 2. Details (currency, rate) with limited concurrency.
  const details = await mapLimit(rows, CONCURRENCY, (r) => getInvoiceCore(ctx.client, r.Id).catch((e) => ({ error: e instanceof Error ? e.message : "error", id: r.Id })));

  const foreign = details.filter((d): d is Exclude<typeof d, { error: string }> => !("error" in d)).filter((d) => {
    const c = currencyCode(d.currency);
    return c && c !== "MXN";
  });
  const failed = details.filter((d): d is { error: string; id: string } => "error" in d);
  const unsupported = foreign.filter((d) => currencyCode(d.currency) !== "USD");
  const usd = foreign.filter((d) => currencyCode(d.currency) === "USD");

  // 3. One Banxico request for the whole period (same lookback as get_exchange_rate).
  let fixRows: Awaited<ReturnType<NonNullable<ToolContext["fixRows"]>>> = [];
  const days = usd.map((d) => (d.date ?? "").slice(0, 10)).filter(Boolean).sort();
  if (days.length) {
    const first = isoDay(new Date(`${days[0]}T00:00:00Z`).getTime() - FIX_LOOKBACK_DAYS * DAY);
    const last = isoDay(new Date(`${days.at(-1)}T00:00:00Z`).getTime() - DAY);
    fixRows = await ctx.fixRows(first, last);
  }

  const results = usd.map((d) => {
    const day = (d.date ?? "").slice(0, 10);
    const fix = pickFix(fixRows, day);
    if (!fix || d.exchangeRate === undefined || d.total === undefined) {
      return { folio: `${d.serie ?? ""}${d.folio ?? "?"}`, id: d.id, date: d.date, invoice_rate: d.exchangeRate, fix_rate: undefined, note: "no FIX rate or invoice rate available" } as const;
    }
    const diff = d.exchangeRate - fix.rate; // MXN per unit; positive = invoice rate above FIX
    const pct = (diff / fix.rate) * 100;
    return {
      folio: `${d.serie ?? ""}${d.folio ?? "?"}`, id: d.id, date: d.date, currency: "USD", invoice_rate: d.exchangeRate, fix_rate: fix.rate, fix_determined_on: fix.on,
      diff_mxn_per_unit: round(diff, 6), diff_pct: round(pct, 4), total_foreign: d.total, mxn_effect_on_total: round(diff * d.total, 2), flagged: Math.abs(pct) > threshold,
    };
  });
  const compared = results.filter((r): r is Extract<typeof r, { diff_pct: number }> => "diff_pct" in r);
  const flagged = compared.filter((r) => r.flagged);
  const mean = (xs: number[]) => (xs.length ? round(xs.reduce((s, x) => s + x, 0) / xs.length, 6) : undefined);
  const worst = compared.reduce<(typeof compared)[number] | undefined>((m, r) => (!m || Math.abs(r.diff_mxn_per_unit) > Math.abs(m.diff_mxn_per_unit) ? r : m), undefined);

  return json({
    period: { date_start: a.date_start, date_end: a.date_end },
    threshold_pct: threshold,
    convention: "diff = invoice rate - FIX (MXN per 1 USD); positive means the invoice used a higher rate than the FIX. mxn_effect_on_total = diff x invoice total.",
    summary: {
      invoices_scanned: rows.length, usd_compared: compared.length, flagged: flagged.length,
      average_diff_mxn_per_unit: mean(compared.map((r) => r.diff_mxn_per_unit)),
      average_abs_diff_mxn_per_unit: mean(compared.map((r) => Math.abs(r.diff_mxn_per_unit))),
      max_abs_diff_mxn_per_unit: worst?.diff_mxn_per_unit, max_abs_diff_folio: worst?.folio,
      total_mxn_effect: round(compared.reduce((s, r) => s + r.mxn_effect_on_total, 0), 2),
    },
    invoices: results,
    unsupported_currency: unsupported.map((d) => ({ folio: `${d.serie ?? ""}${d.folio ?? "?"}`, currency: d.currency, note: "no FIX rate for this currency" })),
    could_not_read: failed.map((f) => ({ id: f.id, error: f.error })),
    truncated,
    next_start_page: truncated ? page : undefined,
    note: truncated ? `Stopped after ${rows.length} invoices (max_invoices ${maxInvoices}). Call again with start_page=${page} for the rest.` : undefined,
  });
}

export function registerAuditTools(server: McpServer, ctx: ToolContext): void {
  if (!ctx.fixRows) return;
  server.registerTool("audit_exchange_rates", {
    title: "Audit invoice exchange rates against the Banxico FIX",
    description:
      "Read-only. For active non-MXN issued invoices in a date range, compare each invoice's exchange rate with the Banxico FIX in force on its date (the latest one determined before it, as get_exchange_rate). " +
      "Returns per invoice the rate difference in MXN per unit, in %, and the MXN effect on the total, plus a summary, and flags differences above threshold_pct (default 3, your own tolerance, not a SAT limit). Only USD has a FIX; other currencies are listed as unsupported. Paginates server-side; max_invoices caps the work (default 100), with start_page to continue.",
    inputSchema: z.object({
      date_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      date_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      threshold_pct: z.number().positive().default(3),
      max_invoices: z.number().int().min(1).max(200).default(100),
      start_page: z.number().int().min(0).default(0),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, (a) => guard(() => auditExchangeRates(ctx, a)));
}
