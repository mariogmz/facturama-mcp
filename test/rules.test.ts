import { describe, expect, it } from "vitest";
import { mexicoLocalToUtcMs, parseRelationsFromXml, pickFix, relatesBySubstitution, validateCancel, validateDateWindow, validateRelation } from "../src/cfdi/rules.js";
import { fetchFixRate } from "../src/banxico.js";

const U1 = "45ab1a98-1709-446a-8759-e45a8d76b557";
const U2 = "aaaaaaaa-1709-446a-8759-e45a8d76b557";

describe("validateCancel", () => {
  it("motive 01 requires a valid replacement", () => {
    expect(() => validateCancel({ motive: "01" })).toThrow(/requires replacement_uuid/);
    expect(() => validateCancel({ motive: "01", replacementUuid: "nope" })).toThrow(/not a valid UUID/);
    expect(validateCancel({ motive: "01", replacementUuid: U1 })).toEqual({ motive: "01", replacementUuid: U1 });
  });
  it("motives 02-04 must not carry a replacement", () => {
    for (const m of ["02", "03", "04"]) {
      expect(() => validateCancel({ motive: m, replacementUuid: U1 })).toThrow(/only for motive 01/);
      expect(validateCancel({ motive: m })).toEqual({ motive: m });
    }
  });
  it("rejects motives outside 01-04", () => {
    for (const m of ["00", "05", "1", ""]) expect(() => validateCancel({ motive: m })).toThrow(/motive must be/);
  });
});

describe("validateRelation", () => {
  it("accepts 01-07 with valid unique UUIDs", () => {
    expect(validateRelation({ type: "04", uuids: [U1] })).toEqual({ type: "04", uuids: [U1] });
  });
  it("explains that 08/09 are not accepted by Facturama", () => {
    expect(() => validateRelation({ type: "08", uuids: [U1] })).toThrow(/does not accept/);
    expect(() => validateRelation({ type: "09", uuids: [U1] })).toThrow(/does not accept/);
  });
  it("rejects bad type, empty, malformed and duplicate UUIDs", () => {
    expect(() => validateRelation({ type: "00", uuids: [U1] })).toThrow(/must be one of/);
    expect(() => validateRelation({ type: "04", uuids: [] })).toThrow(/at least one/);
    expect(() => validateRelation({ type: "04", uuids: ["x"] })).toThrow(/not a valid UUID/);
    expect(() => validateRelation({ type: "04", uuids: [U1, U1.toUpperCase()] })).toThrow(/Duplicate/);
  });
});

describe("validateDateWindow (72h SAT rule)", () => {
  // 2026-12-17T18:00:00Z is 12:00 in Mexico City (UTC-6).
  const now = new Date("2026-12-17T18:00:00Z");
  it("converts Mexico local time to an absolute instant", () => {
    expect(mexicoLocalToUtcMs("2026-12-17T12:00:00")).toBe(now.getTime());
  });
  it("accepts dates inside the window", () => {
    expect(() => validateDateWindow("2026-12-17T11:58:00", now)).not.toThrow();
    expect(() => validateDateWindow("2026-12-14T13:00:00", now)).not.toThrow(); // 71h ago
    expect(() => validateDateWindow("2026-12-14T12:06:00", now)).not.toThrow(); // 71h54m ago
  });
  it("rejects dates older than 72h (with the 5 min safety margin)", () => {
    expect(() => validateDateWindow("2026-12-14T12:04:00", now)).toThrow(/72 hours/);
    expect(() => validateDateWindow("2026-12-14T11:59:00", now)).toThrow(/72 hours/);
    expect(() => validateDateWindow("2026-12-01T00:00:00", now)).toThrow(/72 hours/);
  });
  it("rejects future dates and dates within the 60s margin of now", () => {
    expect(() => validateDateWindow("2026-12-17T12:00:00", now)).toThrow(/future/);
    expect(() => validateDateWindow("2026-12-17T12:30:00", now)).toThrow(/future/);
  });
  it("rejects malformed and impossible dates", () => {
    expect(() => validateDateWindow("2026-12-17", now)).toThrow(/YYYY-MM-DDTHH/);
    expect(() => validateDateWindow("2026-02-31T10:00:00", now)).toThrow(/real calendar date/);
  });
});

describe("parseRelationsFromXml", () => {
  const xml = (rel: string) => `<?xml version="1.0"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" Version="4.0">${rel}<cfdi:Emisor Rfc="X"/></cfdi:Comprobante>`;
  it("reads several groups, either quote style and attribute order", () => {
    const x = xml(`<cfdi:CfdiRelacionados TipoRelacion="01"><cfdi:CfdiRelacionado UUID="${U2}"/></cfdi:CfdiRelacionados><cfdi:CfdiRelacionados TipoRelacion='04'><cfdi:CfdiRelacionado Foo="1" UUID='${U1.toUpperCase()}'/></cfdi:CfdiRelacionados>`);
    expect(parseRelationsFromXml(x)).toEqual([{ type: "01", uuids: [U2] }, { type: "04", uuids: [U1.toUpperCase()] }]);
    expect(relatesBySubstitution(x, U1)).toBe(true);
    expect(relatesBySubstitution(x, U2)).toBe(false); // related, but with type 01
  });
  it("parses the exact shape Facturama stamps (space before />, lowercase UUID)", () => {
    const x = `<cfdi:CfdiRelacionados TipoRelacion="04"><cfdi:CfdiRelacionado UUID="98f57f7e-a802-4da0-90f1-4390bfb2e839" /></cfdi:CfdiRelacionados>`;
    expect(relatesBySubstitution(x, "98F57F7E-A802-4DA0-90F1-4390BFB2E839")).toBe(true);
  });
  it("returns nothing when there is no relation", () => {
    expect(parseRelationsFromXml(xml(""))).toEqual([]);
    expect(relatesBySubstitution(xml(""), U1)).toBe(false);
  });
});

describe("pickFix parity with fetchFixRate", () => {
  const datos = [{ fecha: "11/12/2026", dato: "17.5000" }, { fecha: "14/12/2026", dato: "17.4000" }, { fecha: "15/12/2026", dato: "17.4100" }];
  const f = (async () => new Response(JSON.stringify({ bmx: { series: [{ datos }] } }))) as unknown as typeof fetch;
  const rows = datos.map((d) => ({ on: d.fecha.split("/").reverse().join("-"), rate: Number(d.dato) }));
  it("picks the same rate for weekdays, a Monday after a weekend, and the same day", async () => {
    for (const day of ["2026-12-16", "2026-12-15", "2026-12-14", "2026-12-12"]) {
      const viaApi = await fetchFixRate("t", day, f).then((r) => r.determinedOn, () => undefined);
      expect(pickFix(rows, day)?.on).toBe(viaApi);
    }
  });
  it("returns undefined for an empty range and ignores rates on or after the date", () => {
    expect(pickFix([], "2026-12-16")).toBeUndefined();
    expect(pickFix(rows, "2026-12-11")).toBeUndefined();
  });
});
