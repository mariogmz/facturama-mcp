import { describe, expect, it } from "vitest";
import { buildCfdi, mexicoCityDate, FOREIGN_RFC, type CfdiInput } from "../src/cfdi/build.js";
import { computeTotals } from "../src/cfdi/totals.js";

// Mirrors the structure of a real USD export invoice (values sanitized).
const referenceInput = (): CfdiInput => ({
  currency: "USD",
  exchangeRate: 17.42,
  paymentForm: "03",
  paymentMethod: "PUE",
  cfdiType: "I",
  exportation: "01",
  expeditionPlace: "20908",
  folio: "26",
  date: "2026-12-15T14:02:04",
  defaultIva: 0,
  receiver: {
    rfc: FOREIGN_RFC, name: "ACME INC", fiscalRegime: "616", cfdiUse: "S01",
    taxResidence: "USA", taxRegistrationNumber: "000000000",
  },
  items: [{
    productCode: "81111500", unitCode: "E48", unitName: "Unidad de servicio",
    description: "Software development services", quantity: 1, unitPrice: 4791.67,
  }],
});

describe("reference export invoice (USD, 0% IVA, foreign receiver)", () => {
  it("builds a 0% IVA line (not exempt) and Total == SubTotal", () => {
    const { body, totals } = buildCfdi(referenceInput());
    expect(totals.subtotal).toBe(4791.67);
    expect(totals.total).toBe(4791.67);
    expect(totals.taxesTransferred).toBe(0);
    expect(body.Currency).toBe("USD");
    expect(body.CurrencyExchangeRate).toBe(17.42);
    const item = (body.Items as any[])[0];
    expect(item.TaxObject).toBe("02");
    expect(item.Taxes).toEqual([{ Total: 0, Name: "IVA", Base: 4791.67, Rate: 0, IsRetention: false }]);
    const rc = body.Receiver as any;
    expect(rc.TaxResidence).toBe("USA");
    expect(rc.TaxZipCode).toBe("20908");
  });
});

describe("validation", () => {
  it("non-MXN requires a rate; MXN rejects one", () => {
    expect(() => buildCfdi({ ...referenceInput(), exchangeRate: undefined })).toThrow(/required/);
    expect(() => buildCfdi({ ...referenceInput(), currency: "MXN" })).toThrow(/must not be set/);
  });
  it("rejects implausible rates", () => {
    expect(() => buildCfdi({ ...referenceInput(), exchangeRate: 174.2 })).toThrow(/plausible/);
    expect(() => buildCfdi({ ...referenceInput(), exchangeRate: 0.1742 })).toThrow(/plausible/);
  });
  it("accepts exportation 01 and 04 but rejects 02 and 03 (they need the Comercio Exterior complement)", () => {
    expect(buildCfdi({ ...referenceInput(), exportation: "04" }).body.Exportation).toBe("04");
    expect(() => buildCfdi({ ...referenceInput(), exportation: "02" })).toThrow(/Comercio Exterior/);
    expect(() => buildCfdi({ ...referenceInput(), exportation: "03" })).toThrow(/Comercio Exterior/);
  });
  it("rejects PPD and foreign receiver without residence", () => {
    expect(() => buildCfdi({ ...referenceInput(), paymentMethod: "PPD" })).toThrow(/PUE/);
    const r = referenceInput();
    r.receiver.taxResidence = undefined;
    expect(() => buildCfdi(r)).toThrow(/tax_residence/);
  });
});

describe("totals", () => {
  it("MXN with 16% IVA", () => {
    const t = computeTotals([{ productCode: "1", unitCode: "E48", description: "x", quantity: 2, unitPrice: 50 }], 0.16);
    expect([t.subtotal, t.taxesTransferred, t.total]).toEqual([100, 16, 116]);
  });
  it("0% vs exempt vs not subject", () => {
    const base = { productCode: "1", unitCode: "E48", description: "x", quantity: 1, unitPrice: 100 };
    const zero = computeTotals([{ ...base, iva: 0 }], 0.16).items[0]!;
    const exempt = computeTotals([{ ...base, iva: "exento" }], 0.16).items[0]!;
    const notSubject = computeTotals([{ ...base, taxObject: "01" }], 0.16).items[0]!;
    expect(zero.taxes).toHaveLength(1);
    expect(zero.exempt).toBe(false);
    expect(exempt.taxes).toHaveLength(0);
    expect(exempt.exempt).toBe(true);
    expect(notSubject.taxes).toHaveLength(0);
    expect(notSubject.taxObject).toBe("01");
  });
  it("discount, rounding and retention", () => {
    const t = computeTotals([
      { productCode: "1", unitCode: "E48", description: "a", quantity: 3, unitPrice: 33.33, discount: 10, taxes: [
        { name: "IVA", rate: 0.16 }, { name: "ISR", rate: 0.10, isRetention: true } ] },
    ], 0.16);
    expect(t.subtotal).toBe(99.99);
    expect(t.discount).toBe(10);
    expect(t.taxesTransferred).toBe(14.4);
    expect(t.taxesRetained).toBe(9);
    expect(t.total).toBe(95.39);
  });
});

describe("tax representation (verified against the Facturama sandbox)", () => {
  const withIva = (iva: number | "exento") => {
    const r = referenceInput();
    r.items = [{ ...r.items[0]!, iva }];
    return (buildCfdi(r).body.Items as any[])[0];
  };
  it("exempt IVA is an 'IVA Exento' line", () => {
    expect(withIva("exento").Taxes).toEqual([{ Total: 0, Name: "IVA Exento", Base: 4791.67, Rate: 0, IsRetention: false }]);
  });
  it("0% IVA is a plain IVA line with rate 0", () => {
    expect(withIva(0).Taxes[0]).toMatchObject({ Name: "IVA", Rate: 0 });
  });
  it("not subject (01) has no Taxes key", () => {
    const r = referenceInput();
    r.items = [{ ...r.items[0]!, taxObject: "01" }];
    const item = (buildCfdi(r).body.Items as any[])[0];
    expect(item.TaxObject).toBe("01");
    expect(item.Taxes).toBeUndefined();
  });
});

describe("mexicoCityDate", () => {
  it("formats in Mexico City time minus one minute", () => {
    // 2026-12-15T20:03:04Z is 14:03:04 in Mexico City (UTC-6, no DST in December).
    expect(mexicoCityDate(new Date("2026-12-15T20:03:04Z"))).toBe("2026-12-15T14:02:04");
  });
});
