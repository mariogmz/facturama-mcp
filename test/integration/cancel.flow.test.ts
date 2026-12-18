/**
 * End-to-end correction flow against the Facturama SANDBOX only:
 * issue A -> issue B related to A (type 04) -> cancel A with motive 01 -> get_cfdi says canceled.
 *
 * Run: FACTURAMA_SANDBOX_USER=... FACTURAMA_SANDBOX_PASSWORD=... npm run test:integration
 * Verified 2026-12-17: works with a regular sandbox account (the docs say only issuer EKU9003173C9 can cancel; not so for the one tested).
 * Skipped when the credentials are not set. There is no production URL anywhere in this file.
 */
import { describe, expect, it } from "vitest";
import { BASE_URLS, readDefaults } from "../../src/config.js";
import { FacturamaClient } from "../../src/facturama/client.js";
import { getInvoiceCore } from "../../src/facturama/lookup.js";
import { cancelCfdi, prepareCancelCfdi } from "../../src/tools/cancel.js";
import type { ToolContext } from "../../src/tools/common.js";
import { issueCfdi, prepareCfdi, type PrepareArgs } from "../../src/tools/issue.js";

const user = process.env.FACTURAMA_SANDBOX_USER;
const password = process.env.FACTURAMA_SANDBOX_PASSWORD;
const parse = (r: { content: { text: string }[]; isError?: boolean }) => {
  if (r.isError) throw new Error(r.content[0]!.text);
  return JSON.parse(r.content[0]!.text);
};

describe.skipIf(!user || !password)("sandbox: substitute invoice then cancel the original (motive 01)", () => {
  it("cancels the original and get_cfdi reports canceled", async () => {
    expect(BASE_URLS.sandbox).toContain("apisandbox");
    const store = new Map<string, string>();
    const ctx: ToolContext = {
      client: new FacturamaClient(BASE_URLS.sandbox, { user: user!, password: password! }),
      kv: { get: async (k) => store.get(k) ?? null, put: async (k, v) => void store.set(k, String(v)), delete: async (k) => void store.delete(k) },
      defaults: readDefaults({ DEFAULT_CURRENCY: "USD", DEFAULT_IVA_RATE: "0", FOLIO_STRATEGY: "uuid", DEFAULT_EXPEDITION_PLACE: process.env.FACTURAMA_SANDBOX_ZIP }),
      environment: "sandbox", user: user!, origin: "https://integration.test", cancelEnabled: true,
    };
    const base = (over: Partial<PrepareArgs> = {}): PrepareArgs => ({
      receiver: { rfc: "XEXX010101000", name: "ACME INC", fiscal_regime: "616", cfdi_use: "S01", tax_residence: "USA" },
      items: [{ product_code: "81111500", unit_code: "E48", description: "Integration test service", quantity: 1, unit_price: 100 }],
      exchange_rate: 17.42, payment_method: "PUE", ...over,
    });

    // Each step is a separate prepare + execute, as in production use.
    const a = parse(await issueCfdi(ctx, parse(await prepareCfdi(ctx, base())).preview_id));
    expect(a.uuid).toBeTruthy();

    const b = parse(await issueCfdi(ctx, parse(await prepareCfdi(ctx, base({ exchange_rate: 17.5, relation: { type: "04", uuids: [a.uuid] } }))).preview_id));
    expect(b.uuid).toBeTruthy();
    expect(b.uuid).not.toBe(a.uuid);

    const prev = parse(await prepareCancelCfdi(ctx, { id: a.id, motive: "01", replacement_uuid: b.uuid }));
    const first = parse(await cancelCfdi(ctx, prev.cancel_preview_id, prev.confirm_uuid));
    expect(["canceled", "pending"]).toContain(first.status);

    let status = "";
    for (let i = 0; i < 10; i++) {
      status = (await getInvoiceCore(ctx.client, a.id)).status.toLowerCase();
      if (status === "canceled") break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    expect(status).toBe("canceled");

    // Retrying is safe and reports the same result without error.
    const again = parse(await cancelCfdi(ctx, prev.cancel_preview_id, prev.confirm_uuid));
    expect(again.status).toBe("canceled");

    // Substitute is untouched and the audit trail exists.
    expect((await getInvoiceCore(ctx.client, b.id)).status.toLowerCase()).toBe("active");
    expect([...store.keys()].some((k) => k.startsWith("audit:cancel:"))).toBe(true);
  });
});
