import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { handleAuthorize } from "./auth/login.js";
import { checkRedirectUris, loopbackAllowed } from "./auth/policy.js";
import { BASE_URLS, cancelEnabled, readDefaults, type Env, type Props } from "./config.js";
import { FacturamaClient } from "./facturama/client.js";
import { buildServer } from "./mcp/server.js";
import { displayName, landingPage, serveIcon } from "./brand.js";
import { serveFile } from "./pdf.js";
import { fetchFixRate, fetchFixRows } from "./banxico.js";
import type { ToolContext } from "./tools/common.js";

type Ctx = ExecutionContext & { props?: Props };

/** Authenticated MCP endpoint. The OAuth provider has already validated the token and attached props. */
const mcpApi = {
  async fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> {
    const props = ctx.props;
    // A token minted by the other environment's Worker must never work here.
    if (!props || props.env !== env.ENVIRONMENT) return new Response("Forbidden", { status: 403 });
    const origin = new URL(env.PUBLIC_URL).origin;
    const toolCtx: ToolContext = {
      client: new FacturamaClient(BASE_URLS[env.ENVIRONMENT], { user: props.user, password: props.password }),
      kv: env.OAUTH_KV,
      defaults: readDefaults(env),
      environment: env.ENVIRONMENT,
      user: props.user,
      origin,
      fixRate: env.BANXICO_TOKEN ? (date) => fetchFixRate(env.BANXICO_TOKEN, date) : undefined,
      fixRows: env.BANXICO_TOKEN ? (first, last) => fetchFixRows(env.BANXICO_TOKEN, first, last) : undefined,
      cancelEnabled: cancelEnabled(env),
    };
    const handler = createMcpHandler(() => buildServer(toolCtx, env), {
      route: "/mcp",
      allowedHostnames: [new URL(env.PUBLIC_URL).hostname, "localhost", "127.0.0.1"],
    });
    return handler(request, env, ctx);
  },
};

const web = {
  async fetch(request: Request, env: Env & { OAUTH_PROVIDER: import("@cloudflare/workers-oauth-provider").OAuthHelpers }): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/authorize") return handleAuthorize(request, env, env.OAUTH_PROVIDER);
    if (url.pathname === "/") return landingPage(env.ENVIRONMENT, new URL(env.PUBLIC_URL).origin);
    return new Response("Not found", { status: 404 });
  },
};

let cached: { key: string; provider: OAuthProvider<Env> } | undefined;
function providerFor(env: Env): OAuthProvider<Env> {
  const base = new URL(env.PUBLIC_URL).origin;
  const key = `${env.ENVIRONMENT}|${base}`;
  if (cached?.key === key) return cached.provider;
  const provider = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: mcpApi as never,
    defaultHandler: web as never,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    resourceMetadata: {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ["header"],
      resource_name: displayName(env.ENVIRONMENT),
    },
    accessTokenTTL: 60 * 60,
    refreshTokenTTL: env.ENVIRONMENT === "prod" ? 60 * 60 * 24 * 7 : 60 * 60 * 24 * 30,
    clientRegistrationCallback: ({ clientMetadata }) => checkRedirectUris(clientMetadata.redirect_uris, loopbackAllowed(env)),
  });
  cached = { key, provider };
  return provider;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const icon = serveIcon(url.pathname, env.ENVIRONMENT);
    if (icon) return icon;
    const file = url.pathname.match(/^\/files\/([0-9a-f]{32})$/);
    if (file) return serveFile(request, env, file[1]!);
    return providerFor(env).fetch(request, env, ctx);
  },
};
