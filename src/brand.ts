import { prodPng, prodSvg, sandboxPng, sandboxSvg } from "./icons.js";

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
  if (pathname === "/icon.png" || pathname === "/favicon.ico" || pathname === "/apple-touch-icon.png") {
    return new Response(pngBytes(prod ? prodPng : sandboxPng), { headers: { ...headers, "Content-Type": "image/png" } });
  }
  return undefined;
}
