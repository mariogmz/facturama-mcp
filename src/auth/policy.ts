import type { Env } from "../config.js";

// Pure sign-in policy, kept free of runtime-only imports so it can be unit tested in plain Node.

export function allowedUsers(env: Pick<Env, "ALLOWED_FACTURAMA_USERS">): Set<string> {
  return new Set((env.ALLOWED_FACTURAMA_USERS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

export function loopbackAllowed(env: Pick<Env, "ENVIRONMENT" | "ALLOW_LOOPBACK_REDIRECTS">): boolean {
  if (env.ALLOW_LOOPBACK_REDIRECTS === "true") return true;
  if (env.ALLOW_LOOPBACK_REDIRECTS === "false") return false;
  return env.ENVIRONMENT === "sandbox";
}

const CLAUDE_CALLBACKS = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);

/** Restrict dynamic client registration to Claude's callbacks (and loopback where enabled). */
export function checkRedirectUris(uris: unknown, loopback: boolean): { code: string; description: string } | undefined {
  if (!Array.isArray(uris) || uris.length === 0) return { code: "invalid_redirect_uri", description: "redirect_uris required" };
  for (const u of uris) {
    if (typeof u !== "string") return { code: "invalid_redirect_uri", description: "invalid redirect URI" };
    if (CLAUDE_CALLBACKS.has(u)) continue;
    try {
      const url = new URL(u);
      if (loopback && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && !url.username && !url.hash) continue;
    } catch {
      /* fall through */
    }
    return { code: "invalid_redirect_uri", description: "This server only accepts sign-in from Claude" };
  }
  return undefined;
}
