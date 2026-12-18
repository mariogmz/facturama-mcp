import { afterEach, describe, expect, it, vi } from "vitest";
import { mexicoCityDate } from "../src/cfdi/build.js";
import { issueCfdi, prepareCfdi, type PrepareArgs } from "../src/tools/issue.js";
import { harness, parse, res, type Req } from "./helpers.js";

const ORIG = "11111111-1111-4111-8111-111111111111";
const args = (over: Partial<PrepareArgs> = {}): PrepareArgs => ({
  receiver: { rfc: "XEXX010101000", name: "ACME INC", fiscal_regime: "616", cfdi_use: "S01", tax_residence: "USA" },
  items: [{ product_code: "81111500", unit_code: "E48", description: "Services", quantity: 1, unit_price: 100 }],
  exchange_rate: 17.42, payment_method: "PUE", expedition_place: "06600", folio: "27", ...over,
});
const stamped = (over = {}) => ({ Id: "inv2", Folio: "27", Date: "2026-12-17T10:00:00", Total: 100, Currency: "USD", Complement: { TaxStamp: { Uuid: "u2" } }, ...over });

const listWith = (status = "active") => (r: Req) =>
  r.path === "/cfdi" ? res([{ Id: "x", Uuid: "33333333-3333-4333-8333-333333333333", Status: "active" }, { Id: "inv1", Folio: "26", Uuid: ORIG.toUpperCase(), Status: status, TaxName: "ACME", Total: 100 }]) : res({});

afterEach(() => vi.useRealTimers());

describe("prepare_cfdi relation", () => {
  it("sends Relations in the saved body and shows the related invoice in the summary", async () => {
    const { ctx, calls } = harness((r) => (r.method === "POST" ? res(stamped(), 201) : listWith()(r)));
    const prep = parse(await prepareCfdi(ctx, args({ relation: { type: "04", uuids: [ORIG] } })));
    expect(prep.summary).toContain(`Related (type 04): 26`);
    expect(prep.summary).toContain(ORIG);
    await issueCfdi(ctx, prep.preview_id);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body.Relations).toEqual({ Type: "04", Cfdis: [{ Uuid: ORIG }] });
  });
  it("rejects UUIDs that are not issued invoices of the account (fails closed)", async () => {
    const { ctx } = harness(() => res([]));
    await expect(prepareCfdi(ctx, args({ relation: { type: "04", uuids: [ORIG] } }))).rejects.toThrow(/was not found/);
  });
  it("rejects a type 04 relation to an invoice that is not active", async () => {
    const { ctx } = harness(listWith("canceled"));
    await expect(prepareCfdi(ctx, args({ relation: { type: "04", uuids: [ORIG] } }))).rejects.toThrow(/must point to an active/);
  });
  it("rejects relation types 08/09 and malformed UUIDs before any lookup", async () => {
    const { ctx, calls } = harness(listWith());
    await expect(prepareCfdi(ctx, args({ relation: { type: "08", uuids: [ORIG] } }))).rejects.toThrow(/does not accept/);
    await expect(prepareCfdi(ctx, args({ relation: { type: "04", uuids: ["abc"] } }))).rejects.toThrow(/not a valid UUID/);
    expect(calls.filter((c) => c.path === "/cfdi").length).toBe(0);
  });
});

describe("prepare_cfdi date (72h SAT window)", () => {
  const local = (offsetMs: number) => mexicoCityDate(new Date(Date.now() + offsetMs), 0);
  const H = 3_600_000;
  it("accepts a date inside the window and uses it for the body and the Banxico lookup", async () => {
    let looked = "";
    const { ctx } = harness(() => res([]));
    ctx.fixRate = async (d) => { looked = d; return { currency: "USD", rate: 17.4, determinedOn: "x", source: "Banxico FIX (SIE SF43718), published in the DOF" }; };
    const date = local(-50 * H);
    const out = parse(await prepareCfdi(ctx, args({ date, exchange_rate: undefined })));
    expect(out.summary).toContain(date);
    expect(looked).toBe(date.slice(0, 10));
  });
  it("says a user-given rate is not the FIX for a backdated date", async () => {
    const { ctx } = harness(() => res([]));
    const out = parse(await prepareCfdi(ctx, args({ date: local(-10 * H) })));
    expect(out.summary).toContain("not looked up against the FIX");
  });
  it("rejects dates older than 72h and in the future", async () => {
    const { ctx } = harness(() => res([]));
    await expect(prepareCfdi(ctx, args({ date: local(-73 * H) }))).rejects.toThrow(/72 hours/);
    await expect(prepareCfdi(ctx, args({ date: local(+2 * H) }))).rejects.toThrow(/future/);
  });
  it("re-checks the window at issue time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T18:00:00Z"));
    const { ctx, calls } = harness((r) => (r.method === "POST" ? res(stamped(), 201) : res([])));
    const prep = parse(await prepareCfdi(ctx, args({ date: "2026-12-14T12:10:00" }))); // 71h50m old
    vi.setSystemTime(new Date("2026-12-17T18:20:00Z")); // 20 minutes later: now 72h10m old
    await expect(issueCfdi(ctx, prep.preview_id)).rejects.toThrow(/72 hours/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });
  it("a retry after a possibly-stamped attempt finds the invoice even when the window has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T18:00:00Z"));
    let visible = false;
    let posts = 0;
    const date = "2026-12-14T12:10:00";
    const { ctx } = harness((r) => {
      if (r.method === "POST") { posts++; return res({ Message: "boom" }, 502); }
      if (r.path === "/cfdi") return res(visible && r.query.get("folio") ? [{ Id: "inv2", Folio: "27", Serie: "", Date: date }] : []);
      if (r.path === "/cfdi/inv2") return res(stamped({ Date: date }));
      return res({});
    });
    const prep = parse(await prepareCfdi(ctx, args({ date })));
    const first = await issueCfdi(ctx, prep.preview_id); // outcome unknown, invoice not visible yet
    expect(first.isError).toBe(true);
    expect(posts).toBe(1);
    visible = true; // it did get stamped
    vi.setSystemTime(new Date("2026-12-17T19:00:00Z")); // window has now passed
    const out = parse(await issueCfdi(ctx, prep.preview_id));
    expect(out.id).toBe("inv2");
    expect(out.existing_invoice_returned).toBe(true);
    expect(posts).toBe(1); // no second POST
  });
  it("a retry with no trace of an invoice and an expired window is refused", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T18:00:00Z"));
    const { ctx } = harness((r) => (r.method === "POST" ? res({ Message: "boom" }, 502) : res([])));
    const prep = parse(await prepareCfdi(ctx, args({ date: "2026-12-14T12:10:00" })));
    await issueCfdi(ctx, prep.preview_id);
    vi.setSystemTime(new Date("2026-12-17T19:00:00Z"));
    await expect(issueCfdi(ctx, prep.preview_id)).rejects.toThrow(/72 hours/);
  });
});
