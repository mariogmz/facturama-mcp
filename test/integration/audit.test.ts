/**
 * audit_exchange_rates against the real Banxico API and the Facturama SANDBOX invoices.
 * Needs FACTURAMA_SANDBOX_USER, FACTURAMA_SANDBOX_PASSWORD and BANXICO_TOKEN (npm run test:integration).
 * Uses whatever USD invoices the sandbox account already has (the other integration tests create some).
 */
import { describe, expect, it } from "vitest";
import { fetchFixRate, fetchFixRows } from "../../src/banxico.js";
import { mexicoCityDate } from "../../src/cfdi/build.js";
import { pickFix } from "../../src/cfdi/rules.js";
import { BASE_URLS, readDefaults } from "../../src/config.js";
import { FacturamaClient } from "../../src/facturama/client.js";
import type { ToolContext } from "../../src/tools/common.js";
import { auditExchangeRates } from "../../src/tools/audit.js";

const user = process.env.FACTURAMA_SANDBOX_USER;
const password = process.env.FACTURAMA_SANDBOX_PASSWORD;
const token = process.env.BANXICO_TOKEN;
const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!token)("Banxico: range selection matches the single-date lookup", () => {
  it("pickFix over one range equals fetchFixRate for several dates", async () => {
    const rows = await fetchFixRows(token, day(-40), day(-1));
    expect(rows.length).toBeGreaterThan(10);
    for (const d of [day(-1), day(-3), day(-8), day(-20)]) {
      const single = await fetchFixRate(token, d);
      expect(pickFix(rows, d)?.on, d).toBe(single.determinedOn);
      expect(pickFix(rows, d)?.rate, d).toBe(single.rate);
    }
  });
});

describe.skipIf(!user || !password || !token)("audit_exchange_rates on the sandbox", () => {
  it("compares sandbox USD invoices with the real FIX", async () => {
    let banxicoCalls = 0;
    const ctx: ToolContext = {
      client: new FacturamaClient(BASE_URLS.sandbox, { user: user!, password: password! }),
      kv: { get: async () => null, put: async () => undefined, delete: async () => undefined },
      defaults: readDefaults({ DEFAULT_CURRENCY: "USD", DEFAULT_IVA_RATE: "0" }),
      environment: "sandbox", user: user!, origin: "https://audit.test",
      fixRows: async (a, b) => { banxicoCalls++; return fetchFixRows(token, a, b); },
    };
    const start = mexicoCityDate().slice(0, 10);
    const r: any = await auditExchangeRates(ctx, { date_start: day(-5) > start ? start : day(-5), date_end: day(1), max_invoices: 20 });
    const out = JSON.parse(r.content[0].text);
    expect(banxicoCalls).toBeLessThanOrEqual(1);
    expect(out.summary.invoices_scanned).toBeGreaterThan(0);
    expect(out.summary.usd_compared).toBeGreaterThan(0);
    const row = out.invoices.find((i: any) => i.fix_rate);
    expect(row.fix_rate).toBeGreaterThan(5);
    expect(row.diff_mxn_per_unit).toBeCloseTo(row.invoice_rate - row.fix_rate, 5);
    expect(row.diff_pct).toBeCloseTo(((row.invoice_rate - row.fix_rate) / row.fix_rate) * 100, 3);
    expect(row.mxn_effect_on_total).toBeCloseTo(row.diff_mxn_per_unit * row.total_foreign, 1);
    // Sandbox invoices use made-up rates (17.42/17.5), so some should be flagged or not, but the flag must follow the threshold.
    for (const i of out.invoices.filter((x: any) => x.fix_rate)) expect(i.flagged).toBe(Math.abs(i.diff_pct) > 3);
    console.log(JSON.stringify({ summary: out.summary, sample: out.invoices.slice(0, 3), truncated: out.truncated }, null, 1));
  });
});
