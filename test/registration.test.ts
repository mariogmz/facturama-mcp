import { describe, expect, it } from "vitest";
import { cancelEnabled, type Env } from "../src/config.js";
import { buildServer } from "../src/mcp/server.js";
import { harness, res } from "./helpers.js";

type E = Pick<Env, "ENVIRONMENT" | "PROD_ALLOW_WRITES" | "PROD_ALLOW_CANCEL">;
const tools = (env: E, over: Record<string, unknown> = {}) => {
  const { ctx } = harness(() => res({}), {}, { environment: env.ENVIRONMENT, cancelEnabled: cancelEnabled(env), ...over });
  return Object.keys((buildServer(ctx, env) as any)._registeredTools).sort();
};
const CANCEL = ["prepare_cancel_cfdi", "cancel_cfdi"];
const ISSUE = ["prepare_cfdi", "issue_cfdi"];

describe("which tools each deployment exposes", () => {
  it("sandbox: read, issue and cancel", () => {
    const t = tools({ ENVIRONMENT: "sandbox" });
    for (const n of [...ISSUE, ...CANCEL, "search_cfdis", "get_cfdi"]) expect(t).toContain(n);
  });
  it("prod read-only: no issue and no cancel tools", () => {
    const t = tools({ ENVIRONMENT: "prod" });
    for (const n of [...ISSUE, ...CANCEL]) expect(t).not.toContain(n);
    expect(t).toContain("search_cfdis");
  });
  it("prod with writes but without PROD_ALLOW_CANCEL: issue yes, cancel no", () => {
    const t = tools({ ENVIRONMENT: "prod", PROD_ALLOW_WRITES: "true" });
    for (const n of ISSUE) expect(t).toContain(n);
    for (const n of CANCEL) expect(t).not.toContain(n);
  });
  it("prod with writes and PROD_ALLOW_CANCEL: cancel yes", () => {
    const t = tools({ ENVIRONMENT: "prod", PROD_ALLOW_WRITES: "true", PROD_ALLOW_CANCEL: "true" });
    for (const n of [...ISSUE, ...CANCEL]) expect(t).toContain(n);
  });
  it("PROD_ALLOW_CANCEL on a read-only prod exposes no cancel tool", () => {
    const t = tools({ ENVIRONMENT: "prod", PROD_ALLOW_CANCEL: "true" });
    for (const n of CANCEL) expect(t).not.toContain(n);
  });
  it("audit and rate tools appear only with Banxico configured", () => {
    expect(tools({ ENVIRONMENT: "sandbox" })).not.toContain("audit_exchange_rates");
    const t = tools({ ENVIRONMENT: "sandbox" }, { fixRows: async () => [], fixRate: async () => ({}) });
    expect(t).toContain("audit_exchange_rates");
    expect(t).toContain("get_exchange_rate");
  });
  it("audit works on a read-only prod", () => {
    expect(tools({ ENVIRONMENT: "prod" }, { fixRows: async () => [] })).toContain("audit_exchange_rates");
  });
});
