import { AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { BASE_URLS, type Env, type Props } from "../config.js";
import { FacturamaClient, FacturamaError } from "../facturama/client.js";
import { allowedUsers } from "./policy.js";

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(opts: { details: { clientName: string; redirectHost: string; redirectIsLoopback: boolean; clientDomain?: string; scope: string[] }; handle: string; env: Env; error?: string; user?: string }): string {
  const { details: d, handle, env } = opts;
  const label = env.ENVIRONMENT === "prod" ? "PRODUCTION" : "SANDBOX";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in to ${env.ENVIRONMENT === "prod" ? "Facturama" : "Facturama Sandbox"}</title>
<style>body{font:16px system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem}label{display:block;margin:.8rem 0 .2rem}input[type=text],input[type=password]{width:100%;padding:.5rem;box-sizing:border-box}button{padding:.5rem 1rem;margin-top:1rem}.err{color:#b00020}.env{font-weight:700}</style></head><body>
<h1><img src="/icon.svg" alt="" width="40" height="40" style="vertical-align:middle;margin-right:.5rem">${env.ENVIRONMENT === "prod" ? "Facturama" : "Facturama <span class=\"env\">Sandbox</span>"}</h1>
<p><strong>${esc(d.clientName)}</strong> wants to use your Facturama ${label.toLowerCase()} account (search, download${env.ENVIRONMENT === "prod" && env.PROD_ALLOW_WRITES !== "true" ? "" : ", and issue invoices"}). Access goes to <strong>${esc(d.redirectHost)}</strong>.${d.clientDomain ? ` Published by <strong>${esc(d.clientDomain)}</strong>.` : ""}</p>
${d.redirectIsLoopback ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>" : ""}
${opts.error ? `<p class="err" role="alert">${esc(opts.error)}</p>` : ""}
<form method="post" autocomplete="off">
<input type="hidden" name="handle" value="${esc(handle)}">
<label for="user">Facturama username</label><input id="user" name="user" type="text" value="${esc(opts.user ?? "")}" required autocomplete="username">
<label for="password">Facturama password</label><input id="password" name="password" type="password" required autocomplete="current-password">
<p><button name="decision" value="approve">Sign in and allow</button> <button name="decision" value="deny" formnovalidate>Deny</button></p>
</form></body></html>`;
}

const html = (body: string, status: number, headers?: Headers) => {
  const h = new Headers(headers);
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set("Cache-Control", "no-store");
  // No form-action directive on purpose: Chrome enforces it on the redirect that follows the form POST,
  // which would block the final redirect back to Claude and leave the user stuck on this page.
  h.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'");
  h.set("X-Frame-Options", "DENY");
  return new Response(body, { status, headers: h });
};

const genericFailure = "Sign-in failed. Check the username and password for this environment.";

export async function handleAuthorize(request: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  try {
    if (request.method === "GET") {
      const parsed = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(parsed);
      const consent = await oauth.beginConsent(parsed);
      return html(page({ details, handle: consent.handle, env }), 200, consent.headers);
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    const user = String(form.get("user") ?? "").trim();
    const password = String(form.get("password") ?? "");
    const rerender = async (error: string, status: number) => {
      const parsed = await oauth.parseAuthRequest(request).catch(() => undefined);
      if (!parsed) return html(`<p>${esc(error)} Start again from Claude.</p>`, status);
      const details = await oauth.describeConsent(parsed);
      return html(page({ details, handle, env, error, user }), status);
    };

    // 1. Allowlist first: an unlisted username never reaches Facturama.
    if (!user || !password || !allowedUsers(env).has(user.toLowerCase())) return rerender(genericFailure, 403);

    // 2. Rate limit per client IP and per username.
    if (env.LOGIN_LIMITER) {
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      const [a, b] = await Promise.all([env.LOGIN_LIMITER.limit({ key: `ip:${ip}` }), env.LOGIN_LIMITER.limit({ key: `user:${user.toLowerCase()}` })]);
      if (!a.success || !b.success) return rerender("Too many attempts. Wait a minute and try again.", 429);
    }

    // 3. One cheap authenticated read against this environment's Facturama.
    try {
      await new FacturamaClient(BASE_URLS[env.ENVIRONMENT], { user, password }).get("/BranchOffice");
    } catch (e) {
      if (e instanceof FacturamaError && (e.status === 401 || e.status === 403)) return rerender(genericFailure, 401);
      return rerender("Facturama could not be reached. Try again in a moment.", 502);
    }

    const approved = await oauth.approveConsent(request, handle, {});
    const props: Props = { env: env.ENVIRONMENT, user, password };
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: `${env.ENVIRONMENT}/${encodeURIComponent(user.toLowerCase())}`, // the library forbids ':' in user ids
      metadata: { user, env: env.ENVIRONMENT },
      scope: approved.request.scope,
      props,
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
      return new Response(message, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    }
    throw error;
  }
}
