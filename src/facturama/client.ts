export class FacturamaError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Flattened validation problems from Facturama's ModelState, when present. */
    readonly problems: string[] = [],
  ) {
    super(message);
    this.name = "FacturamaError";
  }
}

export interface Creds {
  user: string;
  password: string;
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  timeoutMs?: number;
}

export interface Response2<T> {
  status: number;
  data: T;
}

function basic(c: Creds): string {
  const bytes = new TextEncoder().encode(`${c.user}:${c.password}`);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

/** Decode base64 to a UTF-8 string (atob alone mangles accents). */
export function decodeBase64Utf8(b64: string): string {
  return new TextDecoder("utf-8").decode(decodeBase64Bytes(b64));
}

export function decodeBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function flattenModelState(ms: unknown): string[] {
  if (!ms || typeof ms !== "object") return [];
  const out: string[] = [];
  for (const [field, msgs] of Object.entries(ms as Record<string, unknown>)) {
    const name = field.replace(/^cfdiToCreate\./, "");
    for (const m of Array.isArray(msgs) ? msgs : [msgs]) out.push(`${name}: ${String(m)}`);
  }
  return out;
}

/** Turn a failed response into an error. Never echoes the request, only what Facturama said. */
export function errorFrom(status: number, text: string): FacturamaError {
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  const problems = flattenModelState(parsed?.ModelState);
  const base = typeof parsed?.Message === "string" ? parsed.Message : text.slice(0, 300).replace(/\s+/g, " ").trim();
  const message = problems.length ? `${base} ${problems.join("; ")}` : base || `Facturama returned HTTP ${status}`;
  return new FacturamaError(message, status, problems);
}

export class FacturamaClient {
  constructor(
    private readonly baseUrl: string,
    private readonly creds: Creds,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init), // plain `fetch` loses its `this` when stored on an instance
  ) {}

  async request<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<Response2<T>> {
    const url = new URL(path, this.baseUrl);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Authorization: basic(this.creds), Accept: "application/json" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
      });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      // Runtime error text only (never the request, headers or credentials).
      console.error("facturama fetch failed:", e instanceof Error ? `${e.name}: ${e.message}` : String(e));
      throw new FacturamaError(timedOut ? "Facturama did not answer in time" : "Could not reach Facturama", 0);
    }
    const text = await res.text();
    // 208 = Facturama's "already reported": same Folio+Date returns the existing invoice.
    if (!res.ok && res.status !== 208) throw errorFrom(res.status, text);
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { status: res.status, data: data as T };
  }

  get<T = unknown>(path: string, query?: RequestOptions["query"]) {
    return this.request<T>("GET", path, { query });
  }

  delete<T = unknown>(path: string, query?: RequestOptions["query"]) {
    return this.request<T>("DELETE", path, { query });
  }
}
