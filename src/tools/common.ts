import type { Defaults } from "../config.js";
import { FacturamaClient, FacturamaError } from "../facturama/client.js";
import type { KvLike } from "../facturama/folio.js";
import type { FixRate } from "../banxico.js";
import type { FixRow } from "../cfdi/rules.js";

export interface ToolContext {
  client: FacturamaClient;
  kv: KvLike & { delete(key: string): Promise<void>; put(key: string, value: string | ArrayBuffer | Uint8Array, opts?: { expirationTtl?: number }): Promise<void> };
  defaults: Defaults;
  environment: "sandbox" | "prod";
  /** Facturama username this session signed in as. */
  user: string;
  /** Public origin of this Worker, used to build short-lived download links. */
  origin: string;
  /** Looks up the Banxico FIX rate for an invoice date (YYYY-MM-DD). Undefined when no Banxico token is configured. */
  fixRate?: (date: string) => Promise<FixRate>;
  /** FIX rows determined between two dates (YYYY-MM-DD, inclusive) in one request. Undefined without a Banxico token. */
  fixRows?: (first: string, last: string) => Promise<FixRow[]>;
  /** Whether the cancel tools may run (sandbox, or prod with PROD_ALLOW_WRITES and PROD_ALLOW_CANCEL). Checked again inside the handlers. */
  cancelEnabled?: boolean;
}

export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });
export const json = (v: unknown): ToolResult => text(JSON.stringify(v, null, 2));
export const fail = (t: string): ToolResult => ({ content: [{ type: "text", text: t }], isError: true });

/** Run a tool body and turn thrown errors into tool errors (no stack traces, no request bodies). */
export async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof FacturamaError) {
      const hint = e.status === 0 ? " The outcome is unknown." : "";
      return fail(`Facturama error${e.status ? ` (HTTP ${e.status})` : ""}: ${e.message}${hint}`);
    }
    if (e instanceof Error) return fail(e.message);
    return fail("Unexpected error");
  }
}

export const scope = (ctx: Pick<ToolContext, "environment" | "user">) => `${ctx.environment}:${ctx.user.toLowerCase()}`;
