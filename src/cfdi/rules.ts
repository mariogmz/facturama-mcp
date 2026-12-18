/** Pure validation rules for relations, backdated dates and cancellation. No I/O, so they are easy to unit test. */

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CANCEL_MOTIVES = ["01", "02", "03", "04"] as const;
export type CancelMotive = (typeof CANCEL_MOTIVES)[number];

/** Relation types Facturama's POST /3/cfdis accepts (OpenAPI pattern 0[1-7]). SAT also defines 08 and 09, which Facturama rejects. */
export const SUPPORTED_RELATION_TYPES = ["01", "02", "03", "04", "05", "06", "07"] as const;

export const SAT_DATE_WINDOW_MS = 72 * 60 * 60 * 1000;
/** Safety margin on the 72h lower bound so a preview approved a few minutes later still stamps. */
export const DATE_SAFETY_MS = 5 * 60 * 1000;
/** Default "not in the future" margin, same as mexicoCityDate(). */
export const FUTURE_MARGIN_MS = 60 * 1000;

export const normUuid = (u: string) => u.trim().toLowerCase();

export interface RelationInput {
  type: string;
  uuids: string[];
}

export function validateRelation(rel: RelationInput): { type: string; uuids: string[] } {
  if ((["08", "09"] as string[]).includes(rel.type)) {
    throw new Error(`Relation type ${rel.type} is defined by SAT but Facturama does not accept it (only 01-07). Use another type or issue it from the Facturama portal.`);
  }
  if (!(SUPPORTED_RELATION_TYPES as readonly string[]).includes(rel.type)) throw new Error(`relation.type must be one of ${SUPPORTED_RELATION_TYPES.join(", ")}`);
  if (!rel.uuids.length) throw new Error("relation.uuids needs at least one UUID");
  const seen = new Set<string>();
  for (const u of rel.uuids) {
    if (!UUID_RE.test(u.trim())) throw new Error(`"${u}" is not a valid UUID`);
    const n = normUuid(u);
    if (seen.has(n)) throw new Error(`Duplicate related UUID ${u}`);
    seen.add(n);
  }
  return { type: rel.type, uuids: rel.uuids.map((u) => u.trim()) };
}

/** Offset of America/Mexico_City from UTC at a given instant, in ms (negative). Uses Intl so it follows tz rules. */
function mexicoOffsetMs(utcMs: number): number {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(utcMs));
  const g = (t: string) => Number(p.find((x) => x.type === t)!.value);
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(utcMs / 1000) * 1000;
}

/** Convert a Mexico City local "YYYY-MM-DDTHH:mm:ss" to an absolute UTC instant (ms). */
export function mexicoLocalToUtcMs(local: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(local);
  if (!m) throw new Error("date must be YYYY-MM-DDTHH:mm:ss (Mexico City local time)");
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, s);
  if (new Date(asUtc).getUTCMonth() !== mo - 1) throw new Error("date is not a real calendar date");
  const guess = asUtc - mexicoOffsetMs(asUtc);
  return asUtc - mexicoOffsetMs(guess);
}

export interface DateWindowOpts {
  futureMarginMs?: number;
  windowMs?: number;
  safetyMs?: number;
}

/**
 * SAT rule: the invoice date can't be in the future and can't be more than 72 hours before the moment of stamping.
 * `now` is the (expected) stamping time. Compares absolute instants, never local strings.
 */
export function validateDateWindow(localDate: string, now: Date = new Date(), o: DateWindowOpts = {}): void {
  const t = mexicoLocalToUtcMs(localDate);
  const future = o.futureMarginMs ?? FUTURE_MARGIN_MS;
  const window = o.windowMs ?? SAT_DATE_WINDOW_MS;
  const safety = o.safetyMs ?? DATE_SAFETY_MS;
  if (t > now.getTime() - future) throw new Error(`date ${localDate} is in the future (or less than ${future / 1000}s ago). Use a date no later than now (Mexico City time).`);
  if (t < now.getTime() - window + safety) {
    throw new Error(`date ${localDate} is more than 72 hours before stamping (SAT rule; ${Math.round(safety / 60000)} min safety margin applied). The earliest allowed date now is later than that.`);
  }
}

export interface CancelRequest {
  motive: string;
  replacementUuid?: string;
}

export function validateCancel(c: CancelRequest): { motive: CancelMotive; replacementUuid?: string } {
  if (!(CANCEL_MOTIVES as readonly string[]).includes(c.motive)) throw new Error(`motive must be one of ${CANCEL_MOTIVES.join(", ")}`);
  const motive = c.motive as CancelMotive;
  const rep = c.replacementUuid?.trim() || undefined;
  if (motive === "01") {
    if (!rep) throw new Error("Motive 01 (error with relation) requires replacement_uuid: the UUID of the substitute invoice");
    if (!UUID_RE.test(rep)) throw new Error(`replacement_uuid "${rep}" is not a valid UUID`);
    return { motive, replacementUuid: rep };
  }
  if (rep) throw new Error(`replacement_uuid is only for motive 01; motive ${motive} must not carry one`);
  return { motive };
}

export interface RelationGroup {
  type: string;
  uuids: string[];
}

/** Parse <cfdi:CfdiRelacionados TipoRelacion=".."><cfdi:CfdiRelacionado UUID=".."/></..> groups from a CFDI 4.0 XML. */
export function parseRelationsFromXml(xml: string): RelationGroup[] {
  const groups: RelationGroup[] = [];
  const attr = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  for (const g of xml.matchAll(/<(?:\w+:)?CfdiRelacionados\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?CfdiRelacionados\s*>/gi)) {
    const t = attr(g[1]!, "TipoRelacion");
    const type = t?.[1] ?? t?.[2];
    if (!type) continue;
    const uuids: string[] = [];
    for (const r of g[2]!.matchAll(/<(?:\w+:)?CfdiRelacionado\b([^>]*?)\/?>/gi)) {
      const u = attr(r[1]!, "UUID");
      const v = u?.[1] ?? u?.[2];
      if (v) uuids.push(v);
    }
    groups.push({ type, uuids });
  }
  return groups;
}

/** True when the replacement's XML relates it to the target with type 04 (substitution). */
export function relatesBySubstitution(replacementXml: string, targetUuid: string): boolean {
  const t = normUuid(targetUuid);
  return parseRelationsFromXml(replacementXml).some((g) => g.type === "04" && g.uuids.some((u) => normUuid(u) === t));
}

export interface FixRow {
  on: string; // YYYY-MM-DD determination date
  rate: number;
}

/** Latest rate determined strictly before `date` (YYYY-MM-DD). Same selection fetchFixRate uses. */
export function pickFix(rows: FixRow[], date: string): FixRow | undefined {
  return rows
    .filter((r) => r.on < date && Number.isFinite(r.rate) && r.rate > 0)
    .sort((a, b) => a.on.localeCompare(b.on))
    .at(-1);
}
