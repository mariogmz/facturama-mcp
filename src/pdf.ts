import type { Env } from "./config.js";

/** One-time download of a PDF stashed in KV by download_cfdi. No credentials involved. */
export async function serveFile(request: Request, env: Env, token: string): Promise<Response> {
  const notFound = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "GET" || !/^[0-9a-f]{32}$/.test(token)) return notFound();
  const key = `pdf:${token}`;
  const bytes = await env.OAUTH_KV.get(key, "arrayBuffer");
  if (!bytes) return notFound();
  await env.OAUTH_KV.delete(key); // single use
  return new Response(bytes, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="cfdi.pdf"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
