import { describe, expect, it } from "vitest";
import { FacturamaClient, FacturamaError, decodeBase64Utf8, errorFrom } from "../src/facturama/client.js";
import { nextSequentialFolio, type KvLike } from "../src/facturama/folio.js";

const creds = { user: "u", password: "p" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("client", () => {
  it("sends Basic auth and query, treats 208 as success", async () => {
    let seen: Request | undefined;
    const f = (async (url: URL, init: RequestInit) => {
      seen = new Request(url, init);
      return json({ Id: "x" }, 208);
    }) as unknown as typeof fetch;
    const c = new FacturamaClient("https://apisandbox.facturama.mx", creds, f);
    const r = await c.get("/cfdi", { type: "issued", page: 0, folio: undefined });
    expect(r.status).toBe(208);
    expect(seen!.headers.get("authorization")).toBe(`Basic ${btoa("u:p")}`);
    expect(new URL(seen!.url).search).toBe("?type=issued&page=0");
  });
  it("maps ModelState and never echoes the request body", async () => {
    const f = (async () => json({ Message: "La solicitud no es válida.", ModelState: { "cfdiToCreate.ExpeditionPlace": ["required"] } }, 400)) as unknown as typeof fetch;
    const c = new FacturamaClient("https://x.test", creds, f);
    const err = await c.request("POST", "/3/cfdis", { body: { secret: "SECRET-BODY" } }).catch((e) => e);
    expect(err).toBeInstanceOf(FacturamaError);
    expect(err.status).toBe(400);
    expect(err.problems).toEqual(["ExpeditionPlace: required"]);
    expect(err.message).not.toContain("SECRET-BODY");
  });
  it("falls back to truncated raw text", () => {
    expect(errorFrom(502, "x".repeat(1000)).message).toHaveLength(300);
  });
  it("decodes accented UTF-8 XML", () => {
    const b64 = btoa(String.fromCharCode(...new TextEncoder().encode("ESPAÑOLA")));
    expect(decodeBase64Utf8(b64)).toBe("ESPAÑOLA");
  });
});

describe("sequential folio", () => {
  const memKv = (): KvLike & { m: Map<string, string> } => {
    const m = new Map<string, string>();
    return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v) };
  };
  const clientWith = (rows: any[]) =>
    new FacturamaClient("https://x.test", creds, (async () => json(rows)) as unknown as typeof fetch);

  it("takes max numeric folio + 1, ignoring UUID folios and other series", async () => {
    const c = clientWith([{ Folio: "9004", Serie: "" }, { Folio: "e72c52aa-7651", Serie: "" }, { Folio: "50000", Serie: "B" }, { Folio: "9002", Serie: "" }]);
    expect(await nextSequentialFolio(c, memKv(), "sandbox:u", undefined)).toBe("9005");
  });
  it("starts at 1 with no invoices, and two prepares never share a number", async () => {
    const kv = memKv();
    const c = clientWith([]);
    expect(await nextSequentialFolio(c, kv, "s", undefined)).toBe("1");
    expect(await nextSequentialFolio(c, kv, "s", undefined)).toBe("2");
  });
});
