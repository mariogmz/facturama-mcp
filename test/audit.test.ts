import { describe, expect, it } from "vitest";
import { auditExchangeRates, mapLimit } from "../src/tools/audit.js";
import { harness, parse, res, type Req } from "./helpers.js";

const row = (n: number) => ({ Id: `i${n}`, Folio: String(n), Status: "active" });
const detail = (id: string, date: string, currency: string, rate: number, total = 100) =>
  ({ Id: id, Folio: id.slice(1), Date: date, Status: "active", Currency: currency, ExchangeRate: rate, Total: total, Complement: { TaxStamp: { Uuid: `u-${id}` } } });

const fixRows = [{ on: "2026-12-10", rate: 17.0 }, { on: "2026-12-11", rate: 17.5 }];

describe("mapLimit", () => {
  it("never exceeds the concurrency limit and keeps order", async () => {
    let live = 0, peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9], 3, async (x) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); live--; return x * 2; });
    expect(peak).toBeLessThanOrEqual(3);
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18]);
  });
});

describe("audit_exchange_rates", () => {
  it("compares USD invoices to the FIX, flags over-threshold, skips MXN, lists unsupported currencies, and reads Banxico once", async () => {
    let fixCalls = 0;
    const details: Record<string, any> = {
      i1: detail("i1", "2026-12-12T10:00:00", "USD - Dolar", 17.5, 100), // FIX 17.5 -> diff 0
      i2: detail("i2", "2026-12-12T10:00:00", "USD", 18.025, 200), // +0.525 = 3.0% exactly, not flagged
      i3: detail("i3", "2026-12-12T10:00:00", "USD", 18.4, 10), // +0.9 = 5.14%, flagged
      i4: detail("i4", "2026-12-12T10:00:00", "MXN", 1, 10),
      i5: detail("i5", "2026-12-12T10:00:00", "EUR", 21, 10),
    };
    const { ctx, calls } = harness((r: Req) => {
      if (r.path === "/cfdi") return res([1, 2, 3, 4, 5].map(row));
      return res(details[r.path.split("/").pop()!]);
    });
    ctx.fixRows = async () => { fixCalls++; return fixRows; };
    const out = parse(await auditExchangeRates(ctx, { date_start: "2026-12-01", date_end: "2026-12-31" }));
    expect(fixCalls).toBe(1);
    expect(out.summary.usd_compared).toBe(3);
    expect(out.summary.flagged).toBe(1);
    const by = Object.fromEntries(out.invoices.map((i: any) => [i.folio, i]));
    expect(by["1"].diff_pct).toBe(0);
    expect(by["2"].flagged).toBe(false);
    expect(by["3"]).toMatchObject({ diff_mxn_per_unit: 0.9, flagged: true, mxn_effect_on_total: 9 });
    expect(out.summary.max_abs_diff_folio).toBe("3");
    expect(out.unsupported_currency).toEqual([{ folio: "5", currency: "EUR", note: expect.any(String) }]);
    expect(calls.filter((c) => c.path === "/cfdi").length).toBe(1); // 5 rows < 10: one page
  });
  it("uses a configurable threshold", async () => {
    const { ctx } = harness((r) => (r.path === "/cfdi" ? res([row(1)]) : res(detail("i1", "2026-12-12T10:00:00", "USD", 17.6))));
    ctx.fixRows = async () => fixRows;
    const out = parse(await auditExchangeRates(ctx, { date_start: "2026-12-01", date_end: "2026-12-31", threshold_pct: 0.5 }));
    expect(out.invoices[0].flagged).toBe(true); // 0.57%
  });
  it("paginates 10 per page, caps work with max_invoices and says where to resume", async () => {
    const pages: number[] = [];
    const { ctx } = harness((r) => {
      if (r.path === "/cfdi") { const p = Number(r.query.get("page")); pages.push(p); return res(Array.from({ length: 10 }, (_, i) => row(p * 10 + i + 1))); }
      return res(detail(r.path.split("/").pop()!, "2026-12-12T10:00:00", "USD", 17.5));
    });
    ctx.fixRows = async () => fixRows;
    const out = parse(await auditExchangeRates(ctx, { date_start: "2026-12-01", date_end: "2026-12-31", max_invoices: 20 }));
    expect(pages).toEqual([0, 1]);
    expect(out.summary.invoices_scanned).toBe(20);
    expect(out.truncated).toBe(true);
    expect(out.next_start_page).toBe(2);
  });
  it("keeps concurrent get_cfdi calls at 5 or fewer", async () => {
    let live = 0, peak = 0;
    const { ctx } = harness(async (r) => {
      if (r.path === "/cfdi") return res(Array.from({ length: 9 }, (_, i) => row(i + 1)));
      live++; peak = Math.max(peak, live);
      await new Promise((x) => setTimeout(x, 5));
      live--;
      return res(detail(r.path.split("/").pop()!, "2026-12-12T10:00:00", "USD", 17.5));
    });
    ctx.fixRows = async () => fixRows;
    await auditExchangeRates(ctx, { date_start: "2026-12-01", date_end: "2026-12-31" });
    expect(peak).toBeLessThanOrEqual(5);
  });
  it("needs Banxico configured", async () => {
    const { ctx } = harness(() => res([]));
    await expect(auditExchangeRates(ctx, { date_start: "2026-12-01", date_end: "2026-12-31" })).rejects.toThrow(/not configured/);
  });
});
