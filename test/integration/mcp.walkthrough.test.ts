/**
 * Drives the real MCP server over an in-memory transport against the Facturama SANDBOX: tool list, schemas,
 * prepare -> issue (twice) -> prepare_cancel -> cancel, all through the MCP protocol like Claude would.
 * Note: @modelcontextprotocol/client comes in transitively (via agents); it is not declared because npm cannot resolve a new devDependency here (existing vitest peer conflict with @cloudflare/vitest-pool-workers).
 * Run with: npm run test:integration (needs FACTURAMA_SANDBOX_USER / FACTURAMA_SANDBOX_PASSWORD).
 */
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { BASE_URLS, cancelEnabled, readDefaults } from "../../src/config.js";
import { FacturamaClient } from "../../src/facturama/client.js";
import { buildServer } from "../../src/mcp/server.js";
import type { ToolContext } from "../../src/tools/common.js";

const user = process.env.FACTURAMA_SANDBOX_USER;
const password = process.env.FACTURAMA_SANDBOX_PASSWORD;

describe.skipIf(!user || !password)("MCP walkthrough on the sandbox", () => {
  it("lists the tools and runs the correction flow through the protocol", async () => {
    const store = new Map<string, string>();
    const ctx: ToolContext = {
      client: new FacturamaClient(BASE_URLS.sandbox, { user: user!, password: password! }),
      kv: { get: async (k) => store.get(k) ?? null, put: async (k, v) => void store.set(k, String(v)), delete: async (k) => void store.delete(k) },
      defaults: readDefaults({ DEFAULT_CURRENCY: "USD", DEFAULT_IVA_RATE: "0", FOLIO_STRATEGY: "uuid" }),
      environment: "sandbox", user: user!, origin: "https://walkthrough.test",
      cancelEnabled: cancelEnabled({ ENVIRONMENT: "sandbox" }),
      // Stand-ins so the Banxico-gated tools are listed; no Banxico call is made in this test.
      fixRows: async () => [], fixRate: async () => ({ currency: "USD", rate: 17.4, determinedOn: "2026-01-01", source: "Banxico FIX (SIE SF43718), published in the DOF" }),
    };
    const server = buildServer(ctx, { ENVIRONMENT: "sandbox" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "walkthrough", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);

    const { tools } = await client.listTools();
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const n of ["prepare_cfdi", "issue_cfdi", "prepare_cancel_cfdi", "cancel_cfdi", "audit_exchange_rates", "get_exchange_rate"]) expect(by[n], n).toBeTruthy();
    expect(by.cancel_cfdi!.annotations?.destructiveHint).toBe(true);
    expect(by.cancel_cfdi!.description).toMatch(/IRREVERSIBLE/);
    expect(by.cancel_cfdi!.description).toMatch(/explicitly approved/);
    expect(JSON.stringify(by.cancel_cfdi!.inputSchema)).toContain("confirm_uuid");
    expect(JSON.stringify(by.prepare_cfdi!.inputSchema)).toMatch(/relation/);
    expect(JSON.stringify(by.prepare_cfdi!.inputSchema)).toMatch(/"date"/);

    const call = async (name: string, args: Record<string, unknown>) => {
      const r: any = await client.callTool({ name, arguments: args });
      const text = r.content[0].text as string;
      if (r.isError) throw new Error(`${name}: ${text}`);
      return JSON.parse(text);
    };
    const inv = (extra: Record<string, unknown> = {}) => ({
      receiver: { rfc: "XEXX010101000", name: "ACME INC", fiscal_regime: "616", cfdi_use: "S01", tax_residence: "USA" },
      items: [{ product_code: "81111500", unit_code: "E48", description: "Walkthrough", quantity: 1, unit_price: 100 }],
      exchange_rate: 17.42, ...extra,
    });

    const orig = await call("issue_cfdi", { preview_id: (await call("prepare_cfdi", inv())).preview_id });
    const prepB = await call("prepare_cfdi", inv({ exchange_rate: 17.5, relation: { type: "04", uuids: [orig.uuid] } }));
    expect(prepB.summary).toContain("Related (type 04)");
    const sub = await call("issue_cfdi", { preview_id: prepB.preview_id });

    // A schema-level rejection (motive outside 01-04) never reaches the handler.
    const bad: any = await client.callTool({ name: "prepare_cancel_cfdi", arguments: { id: orig.id, motive: "09" } }).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
    expect(bad.isError).toBe(true);

    const prep = await call("prepare_cancel_cfdi", { id: orig.id, motive: "01", replacement_uuid: sub.uuid });
    expect(prep.summary).toContain("verified: active, related to the original with type 04");
    const wrong: any = await client.callTool({ name: "cancel_cfdi", arguments: { cancel_preview_id: prep.cancel_preview_id, confirm_uuid: sub.uuid } });
    expect(wrong.isError).toBe(true); // confirm_uuid must be the invoice being canceled
    const done = await call("cancel_cfdi", { cancel_preview_id: prep.cancel_preview_id, confirm_uuid: prep.confirm_uuid });
    expect(["canceled", "pending"]).toContain(done.status);
    const got = await call("get_cfdi", { id: orig.id });
    expect(got.status).toBe("canceled");
    await client.close();
  });
});
