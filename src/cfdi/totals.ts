import { round } from "./money.js";

export type TaxName = "IVA" | "IEPS" | "ISR";

export interface TaxInput {
  name: TaxName;
  /** Fractional rate: 0.16 = 16%. 0 is a real 0% tax line, not exempt. */
  rate: number;
  isRetention?: boolean;
}

export interface ItemInput {
  productCode: string;
  unitCode: string;
  unitName?: string;
  description: string;
  identificationNumber?: string;
  quantity: number;
  unitPrice: number;
  discount?: number;
  /** SAT ObjetoImp: 01 not subject, 02 subject, 03 subject but not obligated to break down, 04 subject, no tax on it. */
  taxObject?: "01" | "02" | "03" | "04";
  /** Shortcut for a single IVA line. Ignored when `taxes` is given. */
  iva?: number | "exento";
  taxes?: TaxInput[];
}

export interface ComputedTax {
  name: TaxName;
  rate: number;
  isRetention: boolean;
  base: number;
  total: number;
}

export interface ComputedItem {
  input: ItemInput;
  taxObject: "01" | "02" | "03" | "04";
  subtotal: number;
  discount: number;
  base: number;
  taxes: ComputedTax[];
  exempt: boolean;
  total: number;
}

export interface Totals {
  items: ComputedItem[];
  subtotal: number;
  discount: number;
  taxesTransferred: number;
  taxesRetained: number;
  total: number;
}

export function computeItem(item: ItemInput, defaultIva: number): ComputedItem {
  const taxObject = item.taxObject ?? "02";
  const subtotal = round(item.quantity * item.unitPrice);
  const discount = round(item.discount ?? 0);
  if (discount > subtotal) throw new Error(`Discount ${discount} exceeds subtotal ${subtotal} for "${item.description}"`);
  const base = round(subtotal - discount);

  let requested: TaxInput[] = [];
  let exempt = false;
  if (taxObject === "02") {
    if (item.taxes) requested = item.taxes;
    else if (item.iva === "exento") exempt = true;
    else requested = [{ name: "IVA", rate: item.iva ?? defaultIva }];
  } else if (item.taxes?.length) {
    throw new Error(`taxObject ${taxObject} cannot carry tax lines (item "${item.description}")`);
  }

  const taxes: ComputedTax[] = requested.map((t) => {
    if (!(t.rate >= 0)) throw new Error(`Invalid tax rate ${t.rate}`);
    return { name: t.name, rate: t.rate, isRetention: t.isRetention ?? false, base, total: round(base * t.rate) };
  });
  const transferred = taxes.filter((t) => !t.isRetention).reduce((s, t) => s + t.total, 0);
  const retained = taxes.filter((t) => t.isRetention).reduce((s, t) => s + t.total, 0);
  return { input: item, taxObject, subtotal, discount, base, taxes, exempt, total: round(base + transferred - retained) };
}

export function computeTotals(items: ItemInput[], defaultIva: number): Totals {
  if (items.length === 0) throw new Error("At least one item is required");
  const computed = items.map((i) => computeItem(i, defaultIva));
  const sum = (f: (i: ComputedItem) => number) => round(computed.reduce((s, i) => s + f(i), 0));
  const taxSum = (retention: boolean) =>
    round(computed.flatMap((i) => i.taxes).filter((t) => t.isRetention === retention).reduce((s, t) => s + t.total, 0));
  return {
    items: computed,
    subtotal: sum((i) => i.subtotal),
    discount: sum((i) => i.discount),
    taxesTransferred: taxSum(false),
    taxesRetained: taxSum(true),
    total: sum((i) => i.total),
  };
}
