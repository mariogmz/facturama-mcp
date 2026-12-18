import { round } from "./money.js";
import { validateRelation } from "./rules.js";
import { computeTotals, type ItemInput, type Totals } from "./totals.js";

export const FOREIGN_RFC = "XEXX010101000";

export interface ReceiverInput {
  rfc: string;
  name: string;
  taxZipCode?: string;
  fiscalRegime: string;
  cfdiUse: string;
  /** Required for foreign receivers (Facturama TaxResidence), e.g. "USA". */
  taxResidence?: string;
  /** Foreign tax id (Facturama NumRegIdTrib). */
  taxRegistrationNumber?: string;
}

export interface CfdiInput {
  currency: string;
  /** MXN per 1 unit of `currency`. Required when currency is not MXN. */
  exchangeRate?: number;
  paymentForm: string;
  paymentMethod: string;
  cfdiType: string;
  exportation: string;
  expeditionPlace: string;
  serie?: string;
  folio: string;
  /** Local Mexico time, YYYY-MM-DDTHH:mm:ss. Generated once at prepare time. */
  date: string;
  observations?: string;
  orderNumber?: string;
  paymentConditions?: string;
  /** Related CFDIs (Facturama `Relations`). Type 04 = substitution of previous CFDIs. */
  relation?: { type: string; uuids: string[] };
  receiver: ReceiverInput;
  items: ItemInput[];
  defaultIva: number;
}

export interface RateBand {
  min: number;
  max: number;
}
export const DEFAULT_RATE_BAND: RateBand = { min: 5, max: 50 };

/** "Now" in Mexico City minus a safety margin, formatted for Facturama. Never future-dated. */
export function mexicoCityDate(now: Date = new Date(), marginMs = 60_000): string {
  const t = new Date(now.getTime() - marginMs);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(t);
  const g = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${g("year")}-${g("month")}-${g("day")}T${g("hour")}:${g("minute")}:${g("second")}`;
}

export function validateInput(input: CfdiInput, band: RateBand = DEFAULT_RATE_BAND): void {
  const cur = input.currency.toUpperCase();
  if (cur === "MXN") {
    if (input.exchangeRate !== undefined) throw new Error("exchange_rate must not be set for MXN invoices");
  } else {
    const r = input.exchangeRate;
    if (r === undefined) throw new Error(`exchange_rate (MXN per 1 ${cur}) is required for ${cur} invoices`);
    if (!(r > 0) || round(r, 6) !== r) throw new Error("exchange_rate must be positive with at most 6 decimals");
    if (r < band.min || r > band.max) {
      throw new Error(`exchange_rate ${r} is outside the plausible range ${band.min}-${band.max}; check for a typo`);
    }
  }
  if (input.paymentMethod !== "PUE") {
    throw new Error("Only PUE (single payment) is supported in this version; PPD needs a payment complement");
  }
  if (input.cfdiType !== "I") throw new Error("Only CFDI type I (income) is supported in this version");
  if (["02", "03"].includes(input.exportation)) {
    throw new Error(
      `exportation ${input.exportation} requires the Comercio Exterior complement, which this server does not support yet. Use 01 (no export, also for exported services at 0% IVA) or 04.`,
    );
  }
  if (!["01", "04"].includes(input.exportation)) throw new Error("exportation must be 01 or 04");
  const rc = input.receiver;
  if (rc.rfc === FOREIGN_RFC && !rc.taxResidence) {
    throw new Error(`Foreign receiver (${FOREIGN_RFC}) requires tax_residence (e.g. "USA")`);
  }
  if (rc.rfc !== FOREIGN_RFC && (rc.taxResidence || rc.taxRegistrationNumber)) {
    throw new Error("tax_residence / tax_registration_number are only for the foreign-receiver RFC");
  }
  if (!rc.taxZipCode && rc.rfc !== FOREIGN_RFC) throw new Error("receiver tax_zip_code is required");
  if (!/^\d{5}$/.test(input.expeditionPlace)) throw new Error("expedition_place must be a 5-digit postal code");
  if (input.relation) validateRelation(input.relation);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(input.date)) throw new Error("date must be YYYY-MM-DDTHH:mm:ss");
}

export interface BuiltCfdi {
  /** Exact body for POST /3/cfdis. Store verbatim; never rebuild on retry. */
  body: Record<string, unknown>;
  totals: Totals;
}

export function buildCfdi(input: CfdiInput, band?: RateBand): BuiltCfdi {
  validateInput(input, band);
  const totals = computeTotals(input.items, input.defaultIva);
  const rc = input.receiver;
  const foreign = rc.rfc === FOREIGN_RFC;

  const receiver: Record<string, unknown> = {
    Rfc: rc.rfc,
    Name: rc.name,
    CfdiUse: rc.cfdiUse,
    FiscalRegime: rc.fiscalRegime,
    // SAT rule: a foreign receiver's zip is the expedition place.
    TaxZipCode: rc.taxZipCode ?? (foreign ? input.expeditionPlace : undefined),
  };
  if (foreign) {
    receiver.TaxResidence = rc.taxResidence;
    if (rc.taxRegistrationNumber) receiver.NumRegIdTrib = rc.taxRegistrationNumber;
  }

  const items = totals.items.map((it) => {
    const i = it.input;
    const item: Record<string, unknown> = {
      ProductCode: i.productCode,
      Description: i.description,
      Unit: i.unitName ?? "Unidad de servicio",
      UnitCode: i.unitCode,
      UnitPrice: i.unitPrice,
      Quantity: i.quantity,
      Subtotal: it.subtotal,
      TaxObject: it.taxObject,
      Total: it.total,
    };
    if (i.identificationNumber) item.IdentificationNumber = i.identificationNumber;
    if (it.discount > 0) item.Discount = it.discount;
    if (it.exempt) {
      // Verified against the sandbox: exempt IVA is a tax line named "IVA Exento" (TipoFactor="Exento").
      item.Taxes = [{ Total: 0, Name: "IVA Exento", Base: it.base, Rate: 0, IsRetention: false }];
    } else if (it.taxes.length > 0) {
      item.Taxes = it.taxes.map((t) => ({
        Total: t.total, Name: t.name, Base: t.base, Rate: t.rate, IsRetention: t.isRetention,
      }));
    }
    return item;
  });

  const body: Record<string, unknown> = {
    Currency: input.currency.toUpperCase(),
    Folio: input.folio,
    CfdiType: input.cfdiType,
    PaymentForm: input.paymentForm,
    PaymentMethod: input.paymentMethod,
    ExpeditionPlace: input.expeditionPlace,
    Exportation: input.exportation,
    Date: input.date,
    Receiver: receiver,
    Items: items,
  };
  if (input.relation) body.Relations = { Type: input.relation.type, Cfdis: input.relation.uuids.map((Uuid) => ({ Uuid })) };
  if (input.exchangeRate !== undefined) body.CurrencyExchangeRate = input.exchangeRate;
  if (input.serie) body.Serie = input.serie;
  if (input.observations) body.Observations = input.observations;
  if (input.orderNumber) body.OrderNumber = input.orderNumber;
  if (input.paymentConditions) body.PaymentConditions = input.paymentConditions;
  return { body, totals };
}
