# facturama-mcp

A remote [MCP](https://modelcontextprotocol.io) server for the [Facturama](https://facturama.mx) API (Mexican CFDI 4.0 invoicing), running on Cloudflare Workers. Add it to Claude (desktop, web, mobile, Claude Code) as a custom connector to search, download and **issue** invoices.

It is general purpose: any currency (with exchange rate), any IVA setup (16%, 8%, 0%, exempt, not subject, retentions), domestic or foreign receivers. Deployment defaults let you tune it to your own use, for example USD invoices to a foreign client at 0% IVA.

## How it works

- **Two Workers, one codebase**: `sandbox` and `prod` wrangler environments, each with its own hostname, KV namespace and allowlist. A sandbox token can never reach production.
- **Sign in with your Facturama user and password** through an OAuth login page the Worker serves. Credentials are checked against Facturama, then stored encrypted inside the OAuth grant. They are never logged or returned. Only usernames listed in `ALLOWED_FACTURAMA_USERS` can sign in.
- **Two-step issuing**: `prepare_cfdi` validates, picks a folio, computes totals and saves the exact request; `issue_cfdi(preview_id)` stamps that saved request unchanged. Facturama de-duplicates on Folio + Date, so a retry returns the same invoice instead of creating a second one.
- **Production is read-only** until you set `PROD_ALLOW_WRITES=true`.

## Tools

| Tool | What it does |
|---|---|
| `search_cfdis`, `get_cfdi` | List and inspect issued invoices |
| `download_cfdi` | XML as text; PDF as a one-time link (10 min) |
| `search_clients`, `search_products` | Saved receivers and products |
| `lookup_sat_catalog` | SAT codes (products/services, units, uses, regimes, postal codes, currencies...) |
| `prepare_cfdi` | Validate and preview an invoice. Does not stamp. |
| `issue_cfdi` | Stamp a prepared invoice. Legally valid. |

Not in v1: cancellation, PPD / payment complements, other CFDI types. Cancel a mistaken invoice from the Facturama portal.

## Setup

```sh
asdf install                 # Node version from .tool-versions
npm install
cp /dev/null .dev.vars       # then add the variables below
```

`.dev.vars` (gitignored) for local runs:

```
ALLOWED_FACTURAMA_USERS=you@example.com
```

```sh
npm run dev                  # wrangler dev --env sandbox on http://localhost:8787
npx @modelcontextprotocol/inspector   # connect to http://localhost:8787/mcp and sign in
npm test
npm run typecheck
```

`wrangler dev` needs no Cloudflare login. The sign-in page asks for your Facturama **sandbox** user and password (create an account at dev.facturama.mx).

## Deploy

```sh
npx wrangler login
npx wrangler kv namespace create OAUTH_KV --env sandbox   # put the id in wrangler.jsonc
npx wrangler kv namespace create OAUTH_KV --env prod
```

Edit `wrangler.jsonc` for each environment:

- `PUBLIC_URL`: the deployed URL (workers.dev or your domain)
- `ALLOWED_FACTURAMA_USERS`: comma-separated Facturama usernames (keep sandbox and prod lists separate)
- optional defaults below

```sh
npm run deploy:sandbox
npm run deploy:prod          # read-only until PROD_ALLOW_WRITES=true
```

Redeploy after changing `PUBLIC_URL`.

### Add to Claude

Settings, Connectors, Add custom connector:

- "Facturama Sandbox": `https://<sandbox-worker>/mcp`
- "Facturama Production": `https://<prod-worker>/mcp`

Sign in with the credentials for that environment. In Claude Code: `claude mcp add --transport http facturama-sandbox https://<sandbox-worker>/mcp` (loopback sign-in is allowed on sandbox by default; set `ALLOW_LOOPBACK_REDIRECTS=true` on prod to allow it there).

**Never choose "Always allow" for `issue_cfdi`.** Let Claude ask each time; it creates a real tax document in production.

## Deployment defaults (all optional)

| Variable | Default | Example |
|---|---|---|
| `DEFAULT_CURRENCY` | `MXN` | `USD` |
| `DEFAULT_IVA_RATE` | `0.16` | `0` (exports at 0%) |
| `DEFAULT_PAYMENT_FORM` | `03` | `03` |
| `DEFAULT_EXPORTATION` | `01` | `01` (only `01` and `04` are accepted) |
| `DEFAULT_EXPEDITION_PLACE` | account's branch office | `20908` |
| `FOLIO_STRATEGY` | `sequential` | `uuid` |
| `RATE_MIN` / `RATE_MAX` | `5` / `50` | sanity band for exchange rates |
| `PROD_ALLOW_WRITES` | `false` | `true` |

For any non-MXN currency the model must be given an exchange rate (MXN per 1 unit); it is never guessed. SAT expects the DOF/Banxico FIX rate for the issue date.

Exempt IVA is sent as an `IVA Exento` tax line; `iva: 0` is a real 0% line; `tax_object: "01"` means not subject to tax.

## Security notes

- Allowlist is checked before any call to Facturama; the login form is rate limited per IP and per username; CSRF and framing protection come from `@cloudflare/workers-oauth-provider`.
- Dynamic client registration only accepts Claude's callback URLs (plus loopback where enabled).
- Facturama credentials are the account's portal credentials and can issue valid invoices. Treat the Worker's KV and secrets accordingly.
- The tools never log request bodies, the Authorization header, or credentials.
