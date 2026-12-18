import { describe, expect, it } from "vitest";
import { readDefaults } from "../src/config.js";
import { FacturamaClient } from "../src/facturama/client.js";
import { issueCfdi, prepareCfdi, type PrepareArgs } from "../src/tools/issue.js";
import type { ToolContext } from "../src/tools/common.js";

const res = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function setup(handler: (req: { method: string; path: string; query: URLSearchParams; body?: any }) => Response | Promise<Response>, env: Record<string, string> = {}) {
  const store = new Map<string, any>();
  const calls: { method: string; path: string; body?: any }[] = [];
  const f = (async (url: URL, init: RequestInit) => {
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method: init.method!, path: url.pathname, body });
    return handler({ method: init.method!, path: url.pathname, query: url.searchParams, body });
  }) as unknown as typeof fetch;
  const ctx: ToolContext = {
    client: new FacturamaClient("https://x.test", { user: "u", password: "p" }, f),
    kv: {
      get: async (k) => (store.has(k) ? (typeof store.get(k) === "string" ? store.get(k) : null) : null),
      put: async (k, v) => void store.set(k, v),
      delete: async (k) => void store.delete(k),
    },
    defaults: readDefaults({ DEFAULT_CURRENCY: "USD", DEFAULT_IVA_RATE: "0", ...env }),
    environment: "sandbox", user: "u", origin: "https://w.test",
  };
  return { ctx, calls, store };
}

const args = (over: Partial<PrepareArgs> = {}): PrepareArgs => ({
  receiver: { rfc: "XEXX010101000", name: "ACME INC", fiscal_regime: "616", cfdi_use: "S01", tax_residence: "USA" },
  items: [{ product_code: "81111500", unit_code: "E48", description: "Services", quantity: 1, unit_price: 4791.67 }],
  exchange_rate: 17.42, payment_method: "PUE", expedition_place: "06600", ...over,
});

const stamped = (over = {}) => ({ Id: "inv1", Folio: "1", Date: "2026-12-17T10:00:00", Total: 4791.67, Currency: "USD - Dolar", ExchangeRate: 17.42, Complement: { TaxStamp: { Uuid: "uuid-1" } }, ...over });
const parse = (r: { content: { text: string }[] }) => JSON.parse(r.content[0]!.text);

describe("prepare then issue", () => {
  it("uses deployment defaults, does not stamp, and issues the stored body unchanged", async () => {
    const { ctx, calls } = setup(({ method, path }) => {
      if (path === "/cfdi") return res([]);
      if (method === "POST") return res(stamped(), 201);
      throw new Error(`unexpected ${method} ${path}`);
    });
    const prep = parse(await prepareCfdi(ctx, args()));
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(prep.summary).toContain("TOTAL 4791.67 USD (about 83470.89 MXN)");
    expect(prep.summary).toContain("0%");

    const out = parse(await issueCfdi(ctx, prep.preview_id));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body.Currency).toBe("USD");
    expect(post.body.CurrencyExchangeRate).toBe(17.42);
    expect(post.body.Folio).toBe("1");
    expect(out.uuid).toBe("uuid-1");
    expect(out.total_matches_preview).toBe(true);
  });

  it("a second issue_cfdi does not stamp again", async () => {
    const { ctx, calls } = setup(({ method, path }) => (path === "/cfdi" ? res([]) : method === "POST" ? res(stamped(), 201) : res({})));
    const id = parse(await prepareCfdi(ctx, args())).preview_id;
    await issueCfdi(ctx, id);
    const again = parse(await issueCfdi(ctx, id));
    expect(again.already_issued).toBe(true);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("recovers from a 5xx by finding the invoice by folio and date", async () => {
    let date = "";
    const { ctx } = setup(({ method, path, body }) => {
      if (method === "POST") { date = body.Date; return res({ Message: "boom" }, 502); }
      if (path === "/cfdi") return res(date ? [{ Id: "inv1", Folio: "1", Serie: "", Date: date }] : []);
      if (path === "/cfdi/inv1") return res(stamped({ Date: date }));
      return res({});
    });
    const id = parse(await prepareCfdi(ctx, args())).preview_id;
    const out = parse(await issueCfdi(ctx, id));
    expect(out.id).toBe("inv1");
    expect(out.existing_invoice_returned).toBe(true);
  });

  it("reports an unknown outcome when the invoice cannot be found, and keeps the preview retryable", async () => {
    const { ctx } = setup(({ method, path }) => (path === "/cfdi" ? res([]) : method === "POST" ? res({ Message: "boom" }, 503) : res({})));
    const id = parse(await prepareCfdi(ctx, args())).preview_id;
    const r = await issueCfdi(ctx, id);
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("safe");
  });

  it("flags a stamped total that differs from the preview", async () => {
    const { ctx } = setup(({ method, path }) => (path === "/cfdi" ? res([]) : method === "POST" ? res(stamped({ Total: 4791.7 }), 201) : res({})));
    const out = parse(await issueCfdi(ctx, parse(await prepareCfdi(ctx, args())).preview_id));
    expect(out.warning).toContain("differs");
  });

  it("rejects unknown previews and previews from another user", async () => {
    const a = setup(() => res([]));
    expect((await issueCfdi(a.ctx, "nope")).isError).toBe(true);
    const id = parse(await prepareCfdi(a.ctx, args())).preview_id;
    const other = { ...a.ctx, user: "someone-else" };
    expect((await issueCfdi(other, id)).isError).toBe(true);
  });

  it("UUID folio strategy needs no folio lookup", async () => {
    const { ctx, calls } = setup(() => res({}), { FOLIO_STRATEGY: "uuid" });
    const prep = parse(await prepareCfdi(ctx, args()));
    expect(prep.summary).toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(calls.filter((c) => c.path === "/cfdi")).toHaveLength(0);
  });

  it("resolves a saved client and the branch zip when none is configured", async () => {
    const { ctx, calls } = setup(({ path }) => {
      if (path === "/client/c1") return res({ Id: "c1", Rfc: "AAA010101AAA", Name: "ACME SA", FiscalRegime: "601", CfdiUse: "G03", Address: { ZipCode: "06600" } });
      if (path === "/BranchOffice") return res([{ IsDefault: true, Address: { ZipCode: "06600" } }]);
      return res([]);
    }, { DEFAULT_CURRENCY: "MXN", DEFAULT_IVA_RATE: "0.16" });
    const prep = parse(await prepareCfdi(ctx, args({ receiver: { client_id: "c1" }, exchange_rate: undefined, expedition_place: undefined })));
    expect(prep.summary).toContain("TOTAL 5558.34 MXN");
    expect(calls.some((c) => c.path === "/BranchOffice")).toBe(true);
  });

  it("fills the USD rate from Banxico when omitted and says where it came from", async () => {
    const { ctx } = setup(() => res({}));
    ctx.fixRate = async () => ({ currency: "USD", rate: 17.42, determinedOn: "2026-12-16", source: "Banxico FIX (SIE SF43718), published in the DOF" });
    const r = await prepareCfdi(ctx, args({ exchange_rate: undefined, folio: "7" }));
    const out = parse(r);
    expect(JSON.stringify(out)).toContain("17.42 MXN per USD (Banxico FIX");
  });
  it("still asks for the rate when Banxico is not configured or the currency is not USD", async () => {
    const a = setup(() => res({}));
    await expect(prepareCfdi(a.ctx, args({ exchange_rate: undefined, folio: "7" }))).rejects.toThrow(/exchange_rate/);
    const b = setup(() => res({}));
    b.ctx.fixRate = async () => { throw new Error("should not be called"); };
    await expect(prepareCfdi(b.ctx, args({ currency: "EUR", exchange_rate: undefined, folio: "7" }))).rejects.toThrow(/exchange_rate/);
  });
  it("keeps a rate the user gave instead of the Banxico one", async () => {
    const { ctx } = setup(() => res({}));
    ctx.fixRate = async () => { throw new Error("should not be called"); };
    const out = parse(await prepareCfdi(ctx, args({ exchange_rate: 18.1, folio: "7" })));
    expect(JSON.stringify(out)).toContain("18.1 MXN per USD (given by the user)");
  });
});
