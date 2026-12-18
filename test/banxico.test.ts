import { describe, expect, it } from "vitest";
import { fetchFixRate } from "../src/banxico.js";

const reply = (datos: { fecha: string; dato: string }[], status = 200) =>
  (async () => new Response(JSON.stringify({ bmx: { series: [{ idSerie: "SF43718", datos }] } }), { status })) as unknown as typeof fetch;

describe("fetchFixRate", () => {
  it("uses the latest rate determined before the invoice date and sends the token as a header", async () => {
    let seen: { url: string; headers: any } | undefined;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, headers: init.headers };
      return new Response(JSON.stringify({ bmx: { series: [{ datos: [{ fecha: "11/12/2026", dato: "17.5000" }, { fecha: "16/12/2026", dato: "17.4200" }] }] } }));
    }) as unknown as typeof fetch;
    const r = await fetchFixRate("tok", "2026-12-17", f);
    expect(r).toMatchObject({ rate: 17.42, determinedOn: "2026-12-16", currency: "USD" });
    expect(seen!.url).toContain("/SF43718/datos/2026-12-02/2026-12-16");
    expect(seen!.headers["Bmx-Token"]).toBe("tok");
  });
  it("fails clearly without a token, on HTTP errors and on empty data", async () => {
    await expect(fetchFixRate(undefined, "2026-12-17")).rejects.toThrow(/not configured/);
    await expect(fetchFixRate("t", "2026-12-17", reply([], 401))).rejects.toThrow(/HTTP 401/);
    await expect(fetchFixRate("t", "2026-12-17", reply([{ fecha: "16/12/2026", dato: "N/E" }]))).rejects.toThrow(/no FIX rate/);
    await expect(fetchFixRate("t", "2026-12-17", (async () => { throw new Error("x"); }) as unknown as typeof fetch)).rejects.toThrow(/reach Banxico/);
  });
});
