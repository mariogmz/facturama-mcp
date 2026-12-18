export interface Env {
  ENVIRONMENT: "sandbox" | "prod";
  OAUTH_KV: KVNamespace;
  /** Public origin of this Worker, e.g. https://sandbox.you.workers.dev (http://localhost:8787 in dev). */
  PUBLIC_URL: string;
  /** Optional Workers rate-limit binding for the login form. */
  LOGIN_LIMITER?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  /** "true"/"false". Default: true on sandbox, false on prod. Claude Code signs in through a loopback redirect. */
  ALLOW_LOOPBACK_REDIRECTS?: string;
  /** Comma-separated Facturama usernames allowed to sign in. */
  ALLOWED_FACTURAMA_USERS: string;
  /** "true" to register write tools on the prod Worker. Ignored on sandbox (always on). */
  PROD_ALLOW_WRITES?: string;
  /** "true" to register cancel tools on the prod Worker (needs PROD_ALLOW_WRITES too). Ignored on sandbox (always on). */
  PROD_ALLOW_CANCEL?: string;
  DEFAULT_CURRENCY?: string;
  DEFAULT_IVA_RATE?: string;
  DEFAULT_PAYMENT_FORM?: string;
  DEFAULT_EXPORTATION?: string;
  DEFAULT_EXPEDITION_PLACE?: string;
  /** "sequential" (default) or "uuid". */
  FOLIO_STRATEGY?: string;
  RATE_MIN?: string;
  RATE_MAX?: string;
  /** Optional Banxico SIE token (secret). Enables the FIX exchange-rate lookup. */
  BANXICO_TOKEN?: string;
}

export interface Defaults {
  currency: string;
  iva: number;
  paymentForm: string;
  exportation: string;
  expeditionPlace?: string;
  folioStrategy: "sequential" | "uuid";
  rateBand: { min: number; max: number };
}

export const BASE_URLS = {
  sandbox: "https://apisandbox.facturama.mx",
  prod: "https://api.facturama.mx",
} as const;

function num(v: string | undefined, fallback: number, name: string): number {
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}

export function readDefaults(env: Pick<Env, "DEFAULT_CURRENCY" | "DEFAULT_IVA_RATE" | "DEFAULT_PAYMENT_FORM" | "DEFAULT_EXPORTATION" | "DEFAULT_EXPEDITION_PLACE" | "FOLIO_STRATEGY" | "RATE_MIN" | "RATE_MAX">): Defaults {
  const strategy = env.FOLIO_STRATEGY === "uuid" ? "uuid" : "sequential";
  return {
    currency: (env.DEFAULT_CURRENCY || "MXN").toUpperCase(),
    iva: num(env.DEFAULT_IVA_RATE, 0.16, "DEFAULT_IVA_RATE"),
    paymentForm: env.DEFAULT_PAYMENT_FORM || "03",
    exportation: env.DEFAULT_EXPORTATION || "01",
    expeditionPlace: env.DEFAULT_EXPEDITION_PLACE || undefined,
    folioStrategy: strategy,
    rateBand: { min: num(env.RATE_MIN, 5, "RATE_MIN"), max: num(env.RATE_MAX, 50, "RATE_MAX") },
  };
}

export function writesEnabled(env: Pick<Env, "ENVIRONMENT" | "PROD_ALLOW_WRITES">): boolean {
  return env.ENVIRONMENT === "sandbox" || env.PROD_ALLOW_WRITES === "true";
}

/** Cancellation is irreversible, so on prod it has its own switch on top of PROD_ALLOW_WRITES. */
export function cancelEnabled(env: Pick<Env, "ENVIRONMENT" | "PROD_ALLOW_WRITES" | "PROD_ALLOW_CANCEL">): boolean {
  return writesEnabled(env) && (env.ENVIRONMENT === "sandbox" || env.PROD_ALLOW_CANCEL === "true");
}

export interface Props extends Record<string, unknown> {
  env: "sandbox" | "prod";
  user: string;
  password: string;
}
