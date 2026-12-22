import { describe, expect, it } from "vitest";
import { registerReadTools } from "../src/tools/read.js";
import type { ToolContext } from "../src/tools/common.js";
import { harness, parse, res } from "./helpers.js";

// Calls a registered tool as the server would: arguments go through its input schema first.
function call(ctx: ToolContext, name: string, args: unknown): Promise<any> {
  const tools = new Map<string, { schema: any; run: (a: any) => Promise<any> }>();
  registerReadTools({ registerTool: (n: string, c: any, run: any) => void tools.set(n, { schema: c.inputSchema, run }) } as any, ctx);
  const tool = tools.get(name)!;
  return tool.run(tool.schema.parse(args));
}

describe("download_cfdi", () => {
  const file = (text: string) => res({ Content: Buffer.from(text, "utf-8").toString("base64") });

  it("returns the XML as UTF-8 text", async () => {
    const xml = '<cfdi:Comprobante Nombre="COMPAÑÍA"/>';
    const { ctx, calls, store } = harness(() => file(xml));
    const out = await call(ctx, "download_cfdi", { id: "a/b", format: "xml" });
    expect(out.content[0].text).toBe(xml);
    expect(calls[0]!.path).toBe("/cfdi/xml/issued/a%2Fb");
    expect(store.size).toBe(0);
  });

  it("stores the PDF for 10 minutes and returns a link, not base64", async () => {
    const puts: { key: string; value: unknown; ttl?: number }[] = [];
    const { ctx, calls } = harness(() => file("%PDF-1.7"));
    ctx.kv.put = async (key, value, opts) => void puts.push({ key, value, ttl: opts?.expirationTtl });
    const out = parse(await call(ctx, "download_cfdi", { id: "inv1", format: "pdf" }));
    expect(calls[0]!.path).toBe("/cfdi/pdf/issued/inv1");
    const token = out.url.match(/^https:\/\/w\.test\/files\/([0-9a-f]{32})$/)?.[1];
    expect(token).toBeDefined();
    expect(out).toMatchObject({ expires_in_seconds: 600, single_use: true });
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ key: `pdf:${token}`, ttl: 600 });
    expect(new TextDecoder().decode(puts[0]!.value as Uint8Array)).toBe("%PDF-1.7");
  });

  it("reports an error when Facturama returns no content", async () => {
    const { ctx } = harness(() => res({}));
    const out = await call(ctx, "download_cfdi", { id: "inv1", format: "pdf" });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain("no file content");
  });
});

describe("search_clients", () => {
  it("sends the paging defaults and maps each client", async () => {
    const { ctx, calls } = harness(() => res({
      recordsFiltered: 7,
      data: [{ Id: "c1", Rfc: "XEXX010101000", Name: "ACME", FiscalRegime: "616", CfdiUse: "S01", TaxResidence: "USA", NumRegIdTrib: "99", Email: "a@acme.test" }],
    }));
    const out = parse(await call(ctx, "search_clients", { search: "acme" }));
    expect(calls[0]!.path).toBe("/clients");
    expect(Object.fromEntries(calls[0]!.query)).toEqual({ search: "acme", start: "0", length: "20" });
    expect(out).toEqual({
      total: 7,
      clients: [{ id: "c1", rfc: "XEXX010101000", name: "ACME", fiscal_regime: "616", cfdi_use: "S01", tax_residence: "USA", tax_registration_number: "99" }],
    });
  });

  it("returns an empty list when there is no data, and caps length at 100", async () => {
    const { ctx } = harness(() => res({ recordsFiltered: 0 }));
    expect(parse(await call(ctx, "search_clients", {}))).toEqual({ total: 0, clients: [] });
    expect(() => call(ctx, "search_clients", { length: 101 })).toThrow();
  });
});

describe("search_products", () => {
  it("passes paging through and maps each product", async () => {
    const taxes = [{ Name: "IVA", Rate: 0 }];
    const { ctx, calls } = harness(() => res({
      recordsFiltered: 1,
      data: [{ Id: "p1", Name: "Dev", Description: "Software", CodeProdServ: "81111500", UnitCode: "E48", Unit: "Servicio", Price: 100, Taxes: taxes }],
    }));
    const out = parse(await call(ctx, "search_products", { search: "dev", start: 20, length: 5 }));
    expect(calls[0]!.path).toBe("/products");
    expect(Object.fromEntries(calls[0]!.query)).toEqual({ search: "dev", start: "20", length: "5" });
    expect(out).toEqual({
      total: 1,
      products: [{ id: "p1", name: "Dev", description: "Software", product_code: "81111500", unit_code: "E48", unit: "Servicio", price: 100, taxes }],
    });
  });
});

describe("lookup_sat_catalog", () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ Value: String(i) }));

  it("queries the chosen catalog with the keyword", async () => {
    const { ctx, calls } = harness(() => res(rows(2)));
    const out = parse(await call(ctx, "lookup_sat_catalog", { catalog: "Units", keyword: "servicio" }));
    expect(calls[0]!.path).toBe("/Catalogs/Units");
    expect(calls[0]!.query.get("keyword")).toBe("servicio");
    expect(out).toEqual({ catalog: "Units", count: 2, truncated: false, items: rows(2) });
  });

  it("returns at most 50 items and says it truncated", async () => {
    const { ctx } = harness(() => res(rows(51)));
    const out = parse(await call(ctx, "lookup_sat_catalog", { catalog: "PostalCodes" }));
    expect(out).toMatchObject({ count: 51, truncated: true });
    expect(out.items).toHaveLength(50);
  });

  it("rejects an unknown catalog", () => {
    const { ctx, calls } = harness(() => res([]));
    expect(() => call(ctx, "lookup_sat_catalog", { catalog: "Nope" })).toThrow();
    expect(calls).toHaveLength(0);
  });
});
