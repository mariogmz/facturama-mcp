import { McpServer } from "@modelcontextprotocol/server";
import { displayName, serverIcons } from "../brand.js";
import { writesEnabled, type Env } from "../config.js";
import type { ToolContext } from "../tools/common.js";
import { registerIssueTools } from "../tools/issue.js";
import { registerReadTools } from "../tools/read.js";

export function buildServer(ctx: ToolContext, env: Pick<Env, "ENVIRONMENT" | "PROD_ALLOW_WRITES">): McpServer {
  const writes = writesEnabled(env);
  const d = ctx.defaults;
  const server = new McpServer(
    { name: "facturama", title: displayName(ctx.environment), version: "0.1.0", icons: serverIcons(ctx.origin) },
    {
      instructions: [
        `Facturama ${ctx.environment === "prod" ? "PRODUCTION" : "SANDBOX"} (${ctx.user}).`,
        writes
          ? "To invoice: look up SAT codes (lookup_sat_catalog) and the receiver (search_clients), call prepare_cfdi, show the summary to the user, and only after they approve call issue_cfdi. issue_cfdi creates a legally valid invoice."
          : "This connection is read-only: you can search and download invoices and look up catalogs, but not issue invoices.",
        `Deployment defaults: currency ${d.currency}, IVA ${d.iva * 100}%, payment form ${d.paymentForm}, exportation ${d.exportation}${d.expeditionPlace ? `, expedition place ${d.expeditionPlace}` : ""}.`,
        d.currency === "USD" && ctx.fixRate ? "USD invoices: leave exchange_rate out and prepare_cfdi uses the Banxico FIX rate (the one the DOF publishes) and shows it; use get_exchange_rate to quote it. Only pass exchange_rate if the user gives one." : d.currency !== "MXN" ? `Invoices default to ${d.currency}: always ask the user for the exchange rate (MXN per 1 ${d.currency}) instead of guessing it.` : "",
      ].filter(Boolean).join("\n"),
    },
  );
  registerReadTools(server, ctx);
  registerIssueTools(server, ctx, writes);
  return server;
}
