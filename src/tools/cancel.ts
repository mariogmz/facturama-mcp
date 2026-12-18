import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { mexicoCityDate } from "../cfdi/build.js";
import { mexicoLocalToUtcMs, normUuid, relatesBySubstitution, validateCancel } from "../cfdi/rules.js";
import { FacturamaError } from "../facturama/client.js";
import { fetchIssuedXml, findIssuedByUuid, getInvoiceCore, isActive, type InvoiceCore } from "../facturama/lookup.js";
import { fail, guard, json, scope, type ToolContext, type ToolResult } from "./common.js";

const CANCEL_PREVIEW_TTL = 30 * 60;
const DONE_TTL = 7 * 24 * 60 * 60;

interface Party {
  id: string;
  uuid: string;
  folio?: string;
  serie?: string;
  date?: string;
  total?: number;
  currency?: string;
  receiverRfc?: string;
  receiverName?: string;
}

interface StoredCancel {
  status: "pending" | "intent" | "done";
  target: Party;
  motive: string;
  replacement?: Party;
  summary: string;
  createdAt: string;
  result?: Record<string, unknown>;
}

const previewKey = (ctx: ToolContext, id: string) => `cancelprev:${scope(ctx)}:${id}`;
const intentKey = (ctx: ToolContext, invoiceId: string) => `cancelintent:${scope(ctx)}:${invoiceId}`;
const auditKey = (ctx: ToolContext, previewId: string, ts: string) => `audit:cancel:${scope(ctx)}:${ts}-${previewId}`;
const label = (p: { serie?: string; folio?: string }) => `${p.serie ?? ""}${p.folio ?? "?"}`;

function party(c: InvoiceCore): Party {
  if (!c.uuid) throw new Error(`Invoice ${c.id} has no stamp UUID`);
  return { id: c.id, uuid: c.uuid, folio: c.folio, serie: c.serie, date: c.date, total: c.total, currency: c.currency, receiverRfc: c.receiverRfc, receiverName: c.receiverName };
}

/** Invoices with a DELETE in flight in this isolate. KV has no compare-and-set, so this stops same-isolate double sends; the live status check covers the rest. */
const inflight = new Set<string>();

const FRESH_SUBSTITUTE_MIN = 10;

function minutesSince(localStamp: string | undefined): number | undefined {
  if (!localStamp) return undefined;
  try {
    return (Date.now() - mexicoLocalToUtcMs(localStamp.slice(0, 19))) / 60000;
  } catch {
    return undefined;
  }
}

const disabled = () => fail("Cancellation is not enabled on this connection (read-only deployment, or PROD_ALLOW_CANCEL is not set on production).");

export interface PrepareCancelArgs {
  id: string;
  motive: string;
  replacement_uuid?: string;
}

export async function prepareCancelCfdi(ctx: ToolContext, a: PrepareCancelArgs): Promise<ToolResult> {
  if (!ctx.cancelEnabled) return disabled();
  const rule = validateCancel({ motive: a.motive, replacementUuid: a.replacement_uuid });
  const targetCore = await getInvoiceCore(ctx.client, a.id);
  if (!isActive(targetCore.status)) throw new Error(`Invoice ${label(targetCore)} is "${targetCore.status}", not active: nothing to cancel.`);
  const target = party(targetCore);
  const warnings: string[] = [];

  if (target.date && Number(target.date.slice(0, 4)) < Number(mexicoCityDate().slice(0, 4))) {
    warnings.push("This invoice is from a previous year. SAT limits cancellation of prior-year invoices (generally until the end of February); Facturama or SAT may refuse it.");
  }
  if (await ctx.kv.get(intentKey(ctx, target.id))) {
    warnings.push("A cancellation request for this invoice was already sent from this connector (it may be pending SAT/receiver acceptance or have an unknown outcome). Check the invoice status before approving another one.");
  }

  let replacement: Party | undefined;
  if (rule.motive === "01") {
    const rep = rule.replacementUuid!;
    if (normUuid(rep) === normUuid(target.uuid)) throw new Error("replacement_uuid cannot be the invoice being canceled");
    const hit = await findIssuedByUuid(ctx.client, rep);
    if (!hit) throw new Error(`Replacement UUID ${rep} was not found among the latest issued invoices of this account (environment ${ctx.environment}).`);
    const repCore = await getInvoiceCore(ctx.client, hit.Id);
    if (!isActive(repCore.status)) throw new Error(`Replacement ${label(repCore)} is "${repCore.status}", not active.`);
    replacement = party(repCore);
    const xml = await fetchIssuedXml(ctx.client, replacement.id);
    if (!relatesBySubstitution(xml, target.uuid)) {
      throw new Error(`Replacement ${label(replacement)} is not related to ${label(target)} with relation type 04 (substitution). Issue the replacement with prepare_cfdi relation {type: "04", uuids: ["${target.uuid}"]} first.`);
    }
    const ageMin = minutesSince(repCore.stampedAt);
    if (ageMin !== undefined && ageMin < FRESH_SUBSTITUTE_MIN) {
      warnings.push(`The replacement was stamped ${Math.max(0, Math.floor(ageMin))} minute(s) ago. SAT can take several minutes to register it, and until then it may answer "not cancelable". Safest: wait until about ${FRESH_SUBSTITUTE_MIN} minutes after stamping before approving. If SAT refuses, nothing is canceled and cancel_cfdi can be retried later with the same cancel_preview_id (valid 30 minutes).`);
    }
    if (replacement.receiverRfc !== target.receiverRfc) warnings.push(`Receiver differs: original ${target.receiverRfc}, replacement ${replacement.receiverRfc}.`);
    if (replacement.currency !== target.currency) warnings.push(`Currency differs: original ${target.currency}, replacement ${replacement.currency}.`);
  }

  const side = (p: Party) => `${label(p)}, UUID ${p.uuid}, ${p.receiverName ?? ""} (${p.receiverRfc ?? "?"}), ${p.date ?? "?"}, total ${p.total ?? "?"} ${p.currency ?? ""}`;
  const summary = [
    `CANCEL invoice ${side(target)}`,
    `Motive ${rule.motive}: ${{ "01": "issued with errors, with relation (replaced by another CFDI)", "02": "issued with errors, without relation", "03": "operation did not take place", "04": "nominative operation related to a global invoice" }[rule.motive]}`,
    replacement ? `Replacement: ${side(replacement)} (verified: active, related to the original with type 04)` : "No replacement invoice.",
    ...warnings.map((w) => `WARNING: ${w}`),
    `Environment ${ctx.environment}. This cannot be undone. Depending on the receiver and amount, SAT may require the receiver to accept: the original then stays valid (alongside the replacement) until they accept or the window expires.`,
  ].join("\n");

  const id = crypto.randomUUID();
  const stored: StoredCancel = { status: "pending", target, motive: rule.motive, replacement, summary, createdAt: new Date().toISOString() };
  await ctx.kv.put(previewKey(ctx, id), JSON.stringify(stored), { expirationTtl: CANCEL_PREVIEW_TTL });
  return json({
    cancel_preview_id: id, expires_in_minutes: CANCEL_PREVIEW_TTL / 60, environment: ctx.environment, summary,
    confirm_uuid: target.uuid,
    next_step: "Nothing has been canceled. Show this summary to the user; only after they explicitly approve, call cancel_cfdi with cancel_preview_id and confirm_uuid (the UUID of the invoice being canceled).",
  });
}

async function audit(ctx: ToolContext, key: string, rec: Record<string, unknown>): Promise<void> {
  // Never log credentials, request bodies or the acuse XML.
  console.log("cancel_audit", JSON.stringify(rec));
  await ctx.kv.put(key, JSON.stringify(rec)); // no TTL: this is the durable record
}

export async function cancelCfdi(ctx: ToolContext, previewId: string, confirmUuid: string): Promise<ToolResult> {
  if (!ctx.cancelEnabled) return disabled();
  const raw0 = await ctx.kv.get(previewKey(ctx, previewId));
  const lock = raw0 ? `${scope(ctx)}:${(JSON.parse(raw0) as StoredCancel).target.id}` : undefined;
  if (lock) {
    if (inflight.has(lock)) return fail("A cancellation for this invoice is already in progress. Wait for it to finish, then check the invoice status.");
    inflight.add(lock);
  }
  try {
    return await cancelCfdiLocked(ctx, previewId, confirmUuid);
  } finally {
    if (lock) inflight.delete(lock);
  }
}

async function cancelCfdiLocked(ctx: ToolContext, previewId: string, confirmUuid: string): Promise<ToolResult> {
  const key = previewKey(ctx, previewId);
  const raw = await ctx.kv.get(key);
  if (!raw) return fail("Unknown or expired cancel_preview_id. Run prepare_cancel_cfdi again.");
  const stored = JSON.parse(raw) as StoredCancel;
  const t = stored.target;
  if (normUuid(confirmUuid) !== normUuid(t.uuid)) return fail("confirm_uuid does not match the UUID of the invoice shown in the prepare summary. Nothing was canceled.");

  const live = await getInvoiceCore(ctx.client, t.id);
  const liveStatus = live.status.toLowerCase();
  const ts = new Date().toISOString();
  const base = { ts, environment: ctx.environment, user: ctx.user, invoice_id: t.id, uuid: t.uuid, folio: label(t), motive: stored.motive, replacement_uuid: stored.replacement?.uuid, preview_id: previewId };
  const aKey = auditKey(ctx, previewId, ts);

  if (liveStatus === "canceled") {
    const result = { status: "canceled", message: "The invoice is already canceled.", already_canceled: true, uuid: t.uuid, folio: label(t) };
    if (stored.status !== "done") {
      await audit(ctx, aKey, { ...base, outcome: "already_canceled" });
      await ctx.kv.put(key, JSON.stringify({ ...stored, status: "done", result } satisfies StoredCancel), { expirationTtl: DONE_TTL });
    }
    return json(result);
  }
  if (stored.status === "done") {
    // A stored "pending" goes stale: report the live status instead of replaying it.
    return json({ ...stored.result, live_status: live.status, note: "Cancellation was already requested; not sent again. Status above is from when it was requested." });
  }
  if (!isActive(live.status)) return fail(`Invoice ${label(t)} is "${live.status}" now. Not sending another request. Check it in Facturama.`);
  if (stored.status === "intent") {
    return fail(`A previous attempt for this preview had an unknown outcome and Facturama still reports the invoice as active (a request may still be pending at SAT). Not sending it again. Check the invoice and its acuse in Facturama; if you still want to cancel, run prepare_cancel_cfdi again.`);
  }
  if (stored.replacement) {
    const rep = await getInvoiceCore(ctx.client, stored.replacement.id);
    if (!isActive(rep.status)) return fail(`The replacement ${label(stored.replacement)} is "${rep.status}" now. Nothing was canceled. Prepare again.`);
  }

  // Fail closed: if the intent or the audit record cannot be written, no request is sent.
  await audit(ctx, aKey, { ...base, outcome: "intent" });
  await ctx.kv.put(key, JSON.stringify({ ...stored, status: "intent" } satisfies StoredCancel), { expirationTtl: CANCEL_PREVIEW_TTL });
  await ctx.kv.put(intentKey(ctx, t.id), ts, { expirationTtl: DONE_TTL });

  const revert = async (outcome: string) => {
    await audit(ctx, aKey, { ...base, outcome }).catch(() => undefined);
    await ctx.kv.put(key, JSON.stringify({ ...stored, status: "pending" } satisfies StoredCancel), { expirationTtl: CANCEL_PREVIEW_TTL }).catch(() => undefined);
    await ctx.kv.delete(intentKey(ctx, t.id)).catch(() => undefined);
  };

  let data: any;
  try {
    ({ data } = await ctx.client.delete<any>(`/cfdi/${encodeURIComponent(t.id)}`, {
      type: "issued", motive: stored.motive, uuidReplacement: stored.motive === "01" ? stored.replacement!.uuid : undefined,
    }));
  } catch (e) {
    if (e instanceof FacturamaError && (e.status === 0 || e.status >= 500)) {
      const after = await getInvoiceCore(ctx.client, t.id).catch(() => undefined);
      if (after?.status.toLowerCase() === "canceled") {
        data = { Status: "canceled", Message: "Facturama reported an error but the invoice is now canceled." };
      } else {
        await audit(ctx, aKey, { ...base, outcome: "unknown", error: e.message }).catch(() => undefined);
        return fail(`${e.message}. The outcome is unknown; the invoice is still "${after?.status ?? "unverified"}". Do not retry blindly: check the invoice in Facturama, then prepare again if needed.`);
      }
    } else {
      await revert(`rejected: ${e instanceof Error ? e.message : "error"}`);
      throw e;
    }
  }

  const st = String(data?.Status ?? "").toLowerCase();
  if (st !== "canceled" && st !== "pending") {
    const notCancelable = /no cancelable/i.test(String(data?.IsCancelable ?? ""));
    await revert(`not_canceled: ${st || "no status"}${data?.IsCancelable ? `; ${data.IsCancelable}` : ""}${data?.Message ? `; ${String(data.Message).slice(0, 200)}` : ""}`);
    const why = stored.replacement
      ? "Most likely cause right after issuing the substitute: SAT has not registered it yet, which can take several minutes. A type 04 relation to the replacement does NOT block this cancellation. Other possible causes: other CFDIs (credit notes, payment complements) related to this invoice, or a prior-year deadline."
      : "A possible cause is other CFDIs (credit notes, payment complements) related to this invoice.";
    return fail([
      `SAT/Facturama did not cancel the invoice (status "${data?.Status ?? "none"}"${notCancelable ? ", not cancelable" : ""}). ${data?.Message ?? ""}`.trim(),
      "Nothing was canceled: Facturama still reports the invoice as active, not pending.",
      why,
      "Retrying cancel_cfdi with the same cancel_preview_id and confirm_uuid is safe. Wait about 10-15 minutes first. The preview was refreshed for 30 more minutes. If it keeps refusing, cancel from the Facturama portal.",
    ].join(" "));
  }
  const result = {
    status: st, message: data?.Message, is_cancelable: data?.IsCancelable, uuid: t.uuid, folio: label(t), motive: stored.motive,
    replacement_uuid: stored.replacement?.uuid, request_date: data?.RequestDate, expiration_date: data?.ExpirationDate,
    cancelation_date: data?.CancelationDate, acuse_status: data?.AcuseStatus, acuse_details: data?.AcuseStatusDetails,
    note: st === "pending"
      ? "PENDING: the receiver must accept the cancellation. Until then the original invoice is still valid (alongside the replacement). Use get_cfdi later to see the final status."
      : "The invoice is canceled.",
  };
  // The cancellation is already done at SAT. Bookkeeping failures must not turn that into an error.
  let warning: string | undefined;
  try {
    await audit(ctx, aKey, { ...base, outcome: st });
    await ctx.kv.put(key, JSON.stringify({ ...stored, status: "done", result } satisfies StoredCancel), { expirationTtl: DONE_TTL });
    if (st === "canceled") await ctx.kv.delete(intentKey(ctx, t.id)).catch(() => undefined);
  } catch (e) {
    console.error("cancel bookkeeping failed after a successful cancel:", e instanceof Error ? e.message : String(e));
    warning = "The cancellation went through, but saving the audit record failed. Note the UUID and time in your own records.";
  }
  return json(warning ? { ...result, warning } : result);
}

export function registerCancelTools(server: McpServer, ctx: ToolContext): void {
  if (!ctx.cancelEnabled) return; // sandbox, or prod with PROD_ALLOW_WRITES and PROD_ALLOW_CANCEL
  server.registerTool("prepare_cancel_cfdi", {
    title: "Prepare a CFDI cancellation (does not cancel)",
    description:
      "Validate a cancellation and return a summary. Does NOT cancel anything. The invoice must be active; motive is 01 (with relation: needs replacement_uuid of an active invoice related to this one with relation 04), 02, 03 or 04 (these must not have a replacement). " +
      "Show the summary to the user and wait for approval, then call cancel_cfdi. Issuing the replacement and canceling the original are separate approvals: never do both from one approval.",
    inputSchema: z.object({
      id: z.string().min(1).describe("Facturama id of the invoice to cancel (from search_cfdis)"),
      motive: z.enum(["01", "02", "03", "04"]),
      replacement_uuid: z.string().optional().describe("Required for motive 01 only: UUID of the substitute invoice"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, (a) => guard(() => prepareCancelCfdi(ctx, a)));

  server.registerTool("cancel_cfdi", {
    title: "Cancel (irreversible) a prepared CFDI",
    description:
      "Cancel the invoice saved by prepare_cancel_cfdi with SAT. This is IRREVERSIBLE and, in production, acts on a real tax invoice. " +
      "Only call after the user has seen the prepare_cancel_cfdi summary and explicitly approved it, and pass confirm_uuid exactly as shown in that summary. " +
      "Returns the resulting status: canceled, or pending (the receiver must accept; the invoice stays valid until then). Safe to retry with the same cancel_preview_id: it checks the live status first and never sends a second request for an invoice that is already canceled or whose outcome is unknown. If SAT answers \"not cancelable\" right after the substitute was issued, nothing changed: wait 10-15 minutes and call it again with the same preview; relation 04 to the replacement does not block it.",
    inputSchema: z.object({ cancel_preview_id: z.string().min(1), confirm_uuid: z.string().min(1).describe("UUID of the invoice being canceled, as shown in the prepare summary") }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, ({ cancel_preview_id, confirm_uuid }) => guard(() => cancelCfdi(ctx, cancel_preview_id, confirm_uuid)));
}
