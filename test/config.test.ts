import { describe, expect, it } from "vitest";
import { cancelEnabled, writesEnabled } from "../src/config.js";

describe("write and cancel gates", () => {
  it("sandbox always allows writes and cancel", () => {
    expect(writesEnabled({ ENVIRONMENT: "sandbox" })).toBe(true);
    expect(cancelEnabled({ ENVIRONMENT: "sandbox" })).toBe(true);
  });
  it("prod is read-only by default", () => {
    expect(writesEnabled({ ENVIRONMENT: "prod" })).toBe(false);
    expect(cancelEnabled({ ENVIRONMENT: "prod" })).toBe(false);
  });
  it("prod with writes on still has cancel off until PROD_ALLOW_CANCEL is true", () => {
    expect(cancelEnabled({ ENVIRONMENT: "prod", PROD_ALLOW_WRITES: "true" })).toBe(false);
    expect(cancelEnabled({ ENVIRONMENT: "prod", PROD_ALLOW_WRITES: "true", PROD_ALLOW_CANCEL: "false" })).toBe(false);
    expect(cancelEnabled({ ENVIRONMENT: "prod", PROD_ALLOW_WRITES: "true", PROD_ALLOW_CANCEL: "true" })).toBe(true);
  });
  it("PROD_ALLOW_CANCEL alone does not enable cancel on a read-only prod", () => {
    expect(cancelEnabled({ ENVIRONMENT: "prod", PROD_ALLOW_CANCEL: "true" })).toBe(false);
    expect(cancelEnabled({ ENVIRONMENT: "prod", PROD_ALLOW_WRITES: "false", PROD_ALLOW_CANCEL: "true" })).toBe(false);
  });
  it("only the exact string true counts", () => {
    expect(cancelEnabled({ ENVIRONMENT: "prod", PROD_ALLOW_WRITES: "true", PROD_ALLOW_CANCEL: "TRUE" })).toBe(false);
    expect(cancelEnabled({ ENVIRONMENT: "prod", PROD_ALLOW_WRITES: "true", PROD_ALLOW_CANCEL: "1" })).toBe(false);
  });
});
