import { prodIco, prodPng, prodSvg, sandboxIco, sandboxPng, sandboxSvg } from "./icons.js";

/** What people see when they connect: the connector name and icon, per environment. */
export function displayName(environment: string): string {
  return environment === "prod" ? "Facturama" : "Facturama Sandbox";
}

export function iconUrl(origin: string): string {
  return `${origin}/icon.svg`;
}

export function serverIcons(origin: string) {
  return [
    { src: `${origin}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    { src: `${origin}/icon.png`, mimeType: "image/png", sizes: ["256x256"] },
  ];
}

function pngBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** Public, credential-free icon routes. Returns undefined for any other path. */
export function serveIcon(pathname: string, environment: string): Response | undefined {
  const prod = environment === "prod";
  const headers = { "Cache-Control": "public, max-age=86400" };
  if (pathname === "/icon.svg" || pathname === "/favicon.svg") {
    return new Response(prod ? prodSvg : sandboxSvg, { headers: { ...headers, "Content-Type": "image/svg+xml" } });
  }
  if (pathname === "/favicon.ico") {
    return new Response(pngBytes(prod ? prodIco : sandboxIco), { headers: { ...headers, "Content-Type": "image/x-icon" } });
  }
  if (pathname === "/icon.png" || pathname === "/apple-touch-icon.png") {
    return new Response(pngBytes(prod ? prodPng : sandboxPng), { headers: { ...headers, "Content-Type": "image/png" } });
  }
  return undefined;
}

/** Landing page: a normal HTML page with icon links, so favicon fetchers and link previews find the icon. */
export function landingPage(environment: string, origin: string): Response {
  const name = displayName(environment);
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${name}</title>
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta property="og:title" content="${name}"><meta property="og:image" content="${origin}/icon.png">
<style>body{font:16px system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;text-align:center}img{width:96px;height:96px}</style></head>
<body><img src="/icon.svg" alt=""><h1>${name}</h1><p>MCP server for the Facturama API. Add <code>${origin}/mcp</code> as a custom connector in Claude.</p></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=3600", "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'" } });
}
