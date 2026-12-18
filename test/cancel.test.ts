import { describe, expect, it } from "vitest";
import { cancelCfdi, prepareCancelCfdi } from "../src/tools/cancel.js";
import { mexicoCityDate } from "../src/cfdi/build.js";
import { harness, parse, res, type Req } from "./helpers.js";

const T = "11111111-1111-4111-8111-111111111111"; // target (original)
const R = "22222222-2222-4222-8222-222222222222"; // replacement

const xmlRel = (type: string, uuid: string) =>
  btoa(`<cfdi:Comprobante><cfdi:CfdiRelacionados TipoRelacion="${type}"><cfdi:CfdiRelacionado UUID="${uuid}"/></cfdi:CfdiRelacionados></cfdi:Comprobante>`);

interface World { stamp2: string; inv1: string; inv2: string; relation: string; cancelReply: () => Response; listHasReplacement: boolean }
function world(over: Partial<World> = {}) {
  const w: World = { stamp2: "2026-12-15T10:00:00", inv1: "active", inv2: "active", relation: "04", cancelReply: () => res({ Status: "canceled", Message: "Cancelado", IsCancelable: "Cancelable sin aceptacion", AcuseXmlBase64: "SECRET" }), listHasReplacement: true, ...over };
  const inv = (id: string, folio: string, uuid: string, status: string, date = "2026-12-15T10:00:00", stamp = date) =>
    ({ Id: id, Folio: folio, Date: date, Status: status, Currency: "USD", ExchangeRate: 17, Total: 100, Receiver: { Rfc: "XEXX010101000", Name: "ACME" }, Complement: { TaxStamp: { Uuid: uuid, Date: stamp } } });
  const handler = (r: Req): Response => {
    if (r.method === "DELETE") return w.cancelReply();
    if (r.path === "/cfdi/inv1") return res(inv("inv1", "26", T, w.inv1));
    if (r.path === "/cfdi/inv2") return res(inv("inv2", "27", R, w.inv2, undefined, w.stamp2));
    if (r.path === "/cfdi/xml/issued/inv2") return res({ Content: xmlRel(w.relation, T) });
    if (r.path === "/cfdi") {
      return res(w.listHasReplacement ? [{ Id: "inv2", Folio: "27", Uuid: R.toUpperCase(), Status: w.inv2 }] : [{ Id: "other", Uuid: "33333333-3333-4333-8333-333333333333", Status: "active" }]);
    }
    return res({});
  };
  return { w, handler };
}

const prep = (ctx: any, over = {}) => prepareCancelCfdi(ctx, { id: "inv1", motive: "01", replacement_uuid: R, ...over });
const deletes = (calls: Req[]) => calls.filter((c) => c.method === "DELETE");

describe("prepare_cancel_cfdi validation", () => {
  it("builds a summary and a preview with a confirm uuid, without canceling", async () => {
    const { ctx, calls } = harness(world().handler);
    const out = parse(await prep(ctx));
    expect(deletes(calls)).toHaveLength(0);
    expect(out.expires_in_minutes).toBe(30);
    expect(out.confirm_uuid).toBe(T);
    expect(out.summary).toContain("26");
    expect(out.summary).toContain(T);
    expect(out.summary).toContain(R);
    expect(out.summary).toContain("related to the original with type 04");
  });
  it("motive 01 needs a replacement; 02-04 reject one", async () => {
    const { ctx } = harness(world().handler);
    await expect(prep(ctx, { replacement_uuid: undefined })).rejects.toThrow(/requires replacement_uuid/);
    await expect(prep(ctx, { motive: "02" })).rejects.toThrow(/only for motive 01/);
    await expect(prep(ctx, { motive: "09" })).rejects.toThrow(/motive must be/);
  });
  it("rejects an invoice that is not active", async () => {
    const { ctx } = harness(world({ inv1: "canceled" }).handler);
    await expect(prep(ctx)).rejects.toThrow(/not active/);
  });
  it("rejects a replacement that is unknown, inactive, equal to the target, or not related by 04", async () => {
    await expect(prep(harness(world({ listHasReplacement: false }).handler).ctx)).rejects.toThrow(/not found/);
    await expect(prep(harness(world({ inv2: "canceled" }).handler).ctx)).rejects.toThrow(/not active/);
    await expect(prep(harness(world().handler).ctx, { replacement_uuid: T })).rejects.toThrow(/cannot be the invoice/);
    await expect(prep(harness(world({ relation: "01" }).handler).ctx)).rejects.toThrow(/not related .* type 04/);
  });
  it("is rejected when cancellation is not enabled (read-only deployment)", async () => {
    const { ctx, calls } = harness(world().handler, {}, { cancelEnabled: false });
    const r = await prep(ctx);
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
    expect((await cancelCfdi(ctx, "x", T)).isError).toBe(true);
  });
  it("warns about invoices from a previous year", async () => {
    const w = world();
    const { ctx } = harness((r) => (r.path === "/cfdi/inv1" ? res({ Id: "inv1", Folio: "1", Date: "2019-01-01T10:00:00", Status: "active", Complement: { TaxStamp: { Uuid: T } } }) : w.handler(r)));
    expect(parse(await prep(ctx, { motive: "02", replacement_uuid: undefined })).summary).toContain("previous year");
  });
});

describe("cancel_cfdi", () => {
  it("sends DELETE with motive and uuidReplacement, returns canceled, audits, and is idempotent", async () => {
    const { ctx, calls, store } = harness(world().handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    const out = parse(await cancelCfdi(ctx, id, T));
    const del = deletes(calls);
    expect(del).toHaveLength(1);
    expect(del[0]!.path).toBe("/cfdi/inv1");
    expect(del[0]!.query.get("type")).toBe("issued");
    expect(del[0]!.query.get("motive")).toBe("01");
    expect(del[0]!.query.get("uuidReplacement")).toBe(R);
    expect(out.status).toBe("canceled");
    expect(JSON.stringify(out)).not.toContain("SECRET"); // acuse XML is never returned
    const audits = [...store.entries()].filter(([k]) => k.startsWith("audit:cancel:"));
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0]![1])).toMatchObject({ outcome: "canceled", invoice_id: "inv1", uuid: T, motive: "01", replacement_uuid: R, environment: "sandbox", user: "u" });
    expect(audits[0]![1]).not.toContain("SECRET");

    const again = parse(await cancelCfdi(ctx, id, T));
    expect(again.status).toBe("canceled");
    expect(deletes(calls)).toHaveLength(1);
  });
  it("motives 02-04 omit uuidReplacement from the query entirely", async () => {
    const { ctx, calls } = harness(world().handler);
    const id = parse(await prep(ctx, { motive: "03", replacement_uuid: undefined })).cancel_preview_id;
    await cancelCfdi(ctx, id, T);
    const q = deletes(calls)[0]!.query;
    expect(q.get("motive")).toBe("03");
    expect(q.has("uuidReplacement")).toBe(false);
  });
  it("requires confirm_uuid to match, and never cancels without it", async () => {
    const { ctx, calls } = harness(world().handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    const r = await cancelCfdi(ctx, id, R);
    expect(r.isError).toBe(true);
    expect(deletes(calls)).toHaveLength(0);
  });
  it("rejects unknown previews and previews of another user or environment", async () => {
    const a = harness(world().handler);
    expect((await cancelCfdi(a.ctx, "nope", T)).isError).toBe(true);
    const id = parse(await prep(a.ctx)).cancel_preview_id;
    expect((await cancelCfdi({ ...a.ctx, user: "other" }, id, T)).isError).toBe(true);
    expect((await cancelCfdi({ ...a.ctx, environment: "prod" }, id, T)).isError).toBe(true);
  });
  it("reports pending acceptance and does not resend on retry", async () => {
    const { w, handler } = world({ cancelReply: () => res({ Status: "pending", Message: "Pendiente", ExpirationDate: "2026-12-20T10:00:00" }) });
    const { ctx, calls } = harness(handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    const out = parse(await cancelCfdi(ctx, id, T));
    expect(out.status).toBe("pending");
    expect(out.note).toContain("still valid");
    w.inv1 = "pending";
    const again = parse(await cancelCfdi(ctx, id, T));
    expect(again.status).toBe("pending");
    expect(again.live_status).toBe("pending");
    expect(deletes(calls)).toHaveLength(1);
  });
  it("a pending request that later completes is reported as canceled without a new DELETE", async () => {
    const { w, handler } = world({ cancelReply: () => res({ Status: "pending" }) });
    const { ctx, calls } = harness(handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    await cancelCfdi(ctx, id, T);
    w.inv1 = "canceled";
    expect(parse(await cancelCfdi(ctx, id, T)).status).toBe("canceled");
    expect(deletes(calls)).toHaveLength(1);
  });
  it("after a timeout where the invoice did cancel, reports canceled", async () => {
    const holder: { w?: World } = {};
    const { w, handler } = world({ cancelReply: () => { holder.w!.inv1 = "canceled"; throw new Error("timeout"); } });
    holder.w = w;
    const { ctx, calls } = harness(handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    expect(parse(await cancelCfdi(ctx, id, T)).status).toBe("canceled");
    expect(deletes(calls)).toHaveLength(1);
  });
  it("after a timeout with an unknown outcome, refuses to resend", async () => {
    const { handler } = world({ cancelReply: () => { throw new Error("timeout"); } });
    const { ctx, calls } = harness(handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    const first = await cancelCfdi(ctx, id, T);
    expect(first.isError).toBe(true);
    expect(first.content[0]!.text).toContain("unknown");
    const retry = await cancelCfdi(ctx, id, T);
    expect(retry.isError).toBe(true);
    expect(deletes(calls)).toHaveLength(1);
    // a fresh prepare warns about the earlier request
    expect(parse(await prep(ctx)).summary).toContain("already sent");
  });
  it("explains a not-cancelable answer: not the 04 relation, retry is safe, audit keeps Facturama's message", async () => {
    const { w, handler } = world({ cancelReply: () => res({ Status: "active", Message: "Vigente", IsCancelable: "No cancelable" }) });
    const { ctx, store } = harness(handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    const r = await cancelCfdi(ctx, id, T);
    const msg = r.content[0]!.text;
    expect(r.isError).toBe(true);
    expect(msg).toContain("does NOT block");
    expect(msg).toContain("not registered it yet");
    expect(msg).toContain("is safe");
    expect(msg).not.toContain("related to (for example by a credit note)");
    const audit = JSON.parse([...store.entries()].find(([k]) => k.startsWith("audit:cancel:"))![1]);
    expect(audit.outcome).toContain("No cancelable");
    expect(audit.outcome).toContain("Vigente");
    w.cancelReply = () => res({ Status: "canceled" });
    expect(parse(await cancelCfdi(ctx, id, T)).status).toBe("canceled"); // same preview, retried
  });
  it("warns when the replacement was stamped minutes ago, not when it is old", async () => {
    const fresh = world({ stamp2: mexicoCityDate(new Date(Date.now() - 3 * 60000), 0) });
    const a = parse(await prep(harness(fresh.handler).ctx));
    expect(a.summary).toContain("stamped 3 minute(s) ago");
    expect(a.summary).toContain("same cancel_preview_id");
    const old = parse(await prep(harness(world().handler).ctx));
    expect(old.summary).not.toContain("minute(s) ago");
  });
  it("treats an answer of active as a failure and keeps the preview usable", async () => {
    const { w, handler } = world({ cancelReply: () => res({ Status: "active", Message: "No cancelable", IsCancelable: "No cancelable" }) });
    const { ctx, calls } = harness(handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    const r = await cancelCfdi(ctx, id, T);
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("No cancelable");
    w.cancelReply = () => res({ Status: "canceled" });
    expect(parse(await cancelCfdi(ctx, id, T)).status).toBe("canceled");
    expect(deletes(calls)).toHaveLength(2);
  });
  it("a Facturama 4xx rejection surfaces and the preview stays retryable", async () => {
    const { handler } = world({ cancelReply: () => res({ Message: "bad motive" }, 400) });
    const { ctx, calls } = harness(handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    await expect(cancelCfdi(ctx, id, T)).rejects.toThrow(/bad motive/);
    expect(JSON.parse((await ctx.kv.get(`cancelprev:sandbox:u:${id}`))!).status).toBe("pending");
    expect(deletes(calls)).toHaveLength(1);
  });
  it("fails closed: if the audit record cannot be written, no DELETE is sent", async () => {
    const { ctx, calls } = harness(world().handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    const put = ctx.kv.put;
    ctx.kv.put = async (k, v, o) => { if (k.startsWith("audit:")) throw new Error("kv down"); return put(k, v, o); };
    await expect(cancelCfdi(ctx, id, T)).rejects.toThrow(/kv down/);
    expect(deletes(calls)).toHaveLength(0);
  });
  it("refuses if the replacement stopped being active after the preview", async () => {
    const { w, handler } = world();
    const { ctx, calls } = harness(handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    w.inv2 = "canceled";
    expect((await cancelCfdi(ctx, id, T)).isError).toBe(true);
    expect(deletes(calls)).toHaveLength(0);
  });
  it("an invoice canceled elsewhere meanwhile is reported, not canceled again", async () => {
    const { w, handler } = world();
    const { ctx, calls } = harness(handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    w.inv1 = "canceled";
    const out = parse(await cancelCfdi(ctx, id, T));
    expect(out.already_canceled).toBe(true);
    expect(deletes(calls)).toHaveLength(0);
  });
  it("a KV failure after a successful cancel still reports the cancellation, with a warning", async () => {
    const { ctx, calls } = harness(world().handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    const put = ctx.kv.put;
    let deleted = false;
    const orig = ctx.client.delete.bind(ctx.client);
    ctx.client.delete = (async (...a: Parameters<typeof orig>) => { const r = await orig(...a); deleted = true; return r; }) as typeof orig;
    ctx.kv.put = async (k, v, o) => { if (deleted) throw new Error("kv down"); return put(k, v, o); };
    const out = parse(await cancelCfdi(ctx, id, T));
    expect(out.status).toBe("canceled");
    expect(out.warning).toContain("audit record failed");
    expect(deletes(calls)).toHaveLength(1);
  });
  it("two concurrent cancels for the same invoice send one DELETE", async () => {
    const { handler } = world({ cancelReply: () => res({ Status: "canceled" }) });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { ctx, calls } = harness(async (r) => { if (r.method === "DELETE") await gate; return handler(r); });
    const id = parse(await prep(ctx)).cancel_preview_id;
    const first = cancelCfdi(ctx, id, T);
    await new Promise((r) => setTimeout(r, 20)); // first is now waiting inside DELETE
    const second = await cancelCfdi(ctx, id, T);
    expect(second.isError).toBe(true);
    expect(second.content[0]!.text).toContain("in progress");
    release();
    expect(parse(await first).status).toBe("canceled");
    expect(deletes(calls)).toHaveLength(1);
  });
  it("never stores credentials in the audit trail", async () => {
    const { ctx, store } = harness(world().handler);
    const id = parse(await prep(ctx)).cancel_preview_id;
    await cancelCfdi(ctx, id, T);
    const all = [...store.entries()].filter(([k]) => k.startsWith("audit:")).map(([, v]) => v).join("\n");
    expect(all).not.toMatch(/password|Authorization|Basic /i);
  });
});
