import { readDefaults } from "../src/config.js";
import { FacturamaClient } from "../src/facturama/client.js";
import type { ToolContext } from "../src/tools/common.js";

export const res = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
export const parse = (r: { content: { text: string }[] }) => JSON.parse(r.content[0]!.text);

export interface Req { method: string; path: string; query: URLSearchParams; body?: any }

export function harness(handler: (req: Req) => Response | Promise<Response>, env: Record<string, string> = {}, over: Partial<ToolContext> = {}) {
  const store = new Map<string, any>();
  const calls: Req[] = [];
  const f = (async (url: URL, init: RequestInit) => {
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const req = { method: init.method!, path: url.pathname, query: url.searchParams, body };
    calls.push(req);
    return handler(req);
  }) as unknown as typeof fetch;
  const ctx: ToolContext = {
    client: new FacturamaClient("https://x.test", { user: "u", password: "p" }, f),
    kv: {
      get: async (k) => (store.has(k) && typeof store.get(k) === "string" ? store.get(k) : null),
      put: async (k, v) => void store.set(k, v),
      delete: async (k) => void store.delete(k),
    },
    defaults: readDefaults({ DEFAULT_CURRENCY: "USD", DEFAULT_IVA_RATE: "0", ...env }),
    environment: "sandbox", user: "u", origin: "https://w.test", cancelEnabled: true,
    ...over,
  };
  return { ctx, calls, store };
}
