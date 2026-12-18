import { describe, expect, it } from "vitest";
import { allowedUsers, checkRedirectUris, loopbackAllowed } from "../src/auth/policy.js";
import { readDefaults, writesEnabled } from "../src/config.js";

describe("redirect URI allowlist", () => {
  it("accepts Claude's callbacks", () => {
    expect(checkRedirectUris(["https://claude.ai/api/mcp/auth_callback"], false)).toBeUndefined();
    expect(checkRedirectUris(["https://claude.com/api/mcp/auth_callback"], false)).toBeUndefined();
  });
  it("accepts loopback only when enabled", () => {
    expect(checkRedirectUris(["http://localhost:8123/callback"], true)).toBeUndefined();
    expect(checkRedirectUris(["http://127.0.0.1:8123/callback"], true)).toBeUndefined();
    expect(checkRedirectUris(["http://localhost:8123/callback"], false)).toBeDefined();
  });
  it("rejects everything else, including lookalikes and mixed lists", () => {
    for (const u of ["https://evil.example/cb", "https://claude.ai.evil.example/api/mcp/auth_callback", "http://evil.example/cb", "javascript:alert(1)", "http://user@localhost:1/cb"]) {
      expect(checkRedirectUris([u], true), u).toBeDefined();
    }
    expect(checkRedirectUris(["https://claude.ai/api/mcp/auth_callback", "https://evil.example/cb"], true)).toBeDefined();
    expect(checkRedirectUris([], true)).toBeDefined();
    expect(checkRedirectUris(undefined, true)).toBeDefined();
  });
});

describe("environment gating", () => {
  it("loopback defaults: on for sandbox, off for prod, overridable", () => {
    expect(loopbackAllowed({ ENVIRONMENT: "sandbox" })).toBe(true);
    expect(loopbackAllowed({ ENVIRONMENT: "prod" })).toBe(false);
    expect(loopbackAllowed({ ENVIRONMENT: "prod", ALLOW_LOOPBACK_REDIRECTS: "true" })).toBe(true);
  });
  it("prod is read-only unless PROD_ALLOW_WRITES=true; sandbox always writes", () => {
    expect(writesEnabled({ ENVIRONMENT: "prod" })).toBe(false);
    expect(writesEnabled({ ENVIRONMENT: "prod", PROD_ALLOW_WRITES: "false" })).toBe(false);
    expect(writesEnabled({ ENVIRONMENT: "prod", PROD_ALLOW_WRITES: "true" })).toBe(true);
    expect(writesEnabled({ ENVIRONMENT: "sandbox" })).toBe(true);
  });
  it("allowlist is case-insensitive and ignores blanks", () => {
    expect([...allowedUsers({ ALLOWED_FACTURAMA_USERS: " A@x.com, ,b@x.com " })]).toEqual(["a@x.com", "b@x.com"]);
    expect(allowedUsers({ ALLOWED_FACTURAMA_USERS: "" }).size).toBe(0);
  });
  it("defaults: MXN / 16% unless configured", () => {
    expect(readDefaults({})).toMatchObject({ currency: "MXN", iva: 0.16, folioStrategy: "sequential" });
    expect(readDefaults({ DEFAULT_CURRENCY: "usd", DEFAULT_IVA_RATE: "0", FOLIO_STRATEGY: "uuid" })).toMatchObject({ currency: "USD", iva: 0, folioStrategy: "uuid" });
    expect(() => readDefaults({ DEFAULT_IVA_RATE: "abc" })).toThrow();
  });
});
