<p align="center"><img src="assets/icon.svg" alt="Facturama MCP icon" width="96" height="96"></p>

# facturama-mcp

A remote [MCP](https://modelcontextprotocol.io) server for the [Facturama](https://facturama.mx) API (Mexican CFDI 4.0 invoicing), running on Cloudflare Workers. Add it to Claude (desktop, web, mobile, Claude Code) as a custom connector to search, download and **issue** invoices.

It is general purpose: any currency (with exchange rate), any IVA setup (16%, 8%, 0%, exempt, not subject, retentions), domestic or foreign receivers. Deployment defaults let you tune it to your own use, for example USD invoices to a foreign client at 0% IVA.

This is not tax advice. You are responsible for the tax treatment of every invoice you issue (see [Tax notes](#tax-notes)).

## Contents

- [How it works](#how-it-works)
- [Using it from Claude](#using-it-from-claude)
- [Tools](#tools)
- [Setup](#setup)
- [Deploy](#deploy)
- [Configuration](#configuration)
- [Tax notes](#tax-notes)
- [Security](#security)
- [License and credits](#license-and-credits)

## How it works

- **Two Workers, one codebase**: `sandbox` and `prod` wrangler environments, each with its own hostname, KV namespace and allowlist. A sandbox token can never reach production.
- **Sign in with your Facturama user and password** through an OAuth login page the Worker serves. Credentials are checked against Facturama, then stored encrypted inside the OAuth grant. They are never logged or returned. Only usernames listed in `ALLOWED_FACTURAMA_USERS` can sign in.
- **Two-step issuing**: `prepare_cfdi` validates, picks a folio, computes totals and saves the exact request; `issue_cfdi(preview_id)` stamps that saved request unchanged. Facturama de-duplicates on Folio + Date, so a retry returns the same invoice instead of creating a second one.
- **Production writes are a switch**: with `PROD_ALLOW_WRITES=false` the production Worker only registers the read tools. Canceling has its own second switch, `PROD_ALLOW_CANCEL` (default `false`), because it cannot be undone.
- The connector shows as **Facturama** (production) or **Facturama Sandbox**, with a generated icon (see `assets/`, regenerate with `scripts/build-icons.sh`).

## Using it from Claude

### Connect

1. In Claude, open Settings, Connectors, Add custom connector.
2. Name it "Facturama" (or "Facturama Sandbox") and paste the Worker URL ending in `/mcp`, for example `https://sandbox.<your-subdomain>.workers.dev/mcp`.
3. Claude opens the Worker's sign-in page. Check that the address bar shows **your** Worker URL, then enter your Facturama user and password for that environment (sandbox accounts come from dev.facturama.mx).
4. Back in Claude, ask "What tools do you have from Facturama?". Production shows the read tools only unless writes are enabled.
5. Open the connector's **Permissions** tab. Read-only tools can stay on "Always allow". Set `issue_cfdi`, `prepare_cfdi` and `prepare_cancel_cfdi` to "Needs approval", and `issue_cfdi` and `cancel_cfdi` to "Always ask" if you use Auto mode (see [Security](#security)).

The server advertises its name, title and icon (`/icon.svg`, `/favicon.ico`), but Claude desktop currently shows its generic plug icon for custom connectors, so you will not see the icon there. It appears on the sign-in page and in browser tabs.

Claude Code: `claude mcp add --transport http facturama-sandbox https://<sandbox-worker>/mcp`, then run `/mcp` to sign in. Loopback sign-in is allowed on sandbox by default and off on production.

### Everyday use

Ask in plain language. Claude picks the tools.

- "Show my last 10 issued invoices with folio, date, client and total."
- "Find invoices to ACME INC from this year and download the PDF of the latest."
- "Which SAT product code fits software development services?"

### Issuing an invoice

1. Describe the invoice: receiver, what you charged, quantity and price, currency and, for any currency other than MXN, **the exchange rate** (MXN per 1 unit). For USD you can leave it out and the Banxico FIX is used (see below); the summary shows which rate and date. For other currencies Claude asks for the rate rather than guessing it.
2. Claude looks up SAT codes and the receiver, then calls `prepare_cfdi`. **Nothing is stamped yet.** You get a summary: receiver, concepts, currency and rate, taxes, total, and the MXN equivalent.
3. Read the summary. Check the total, the exchange rate, the IVA treatment and the receiver. Ask for changes (Claude prepares a new one) or approve.
4. Claude calls `issue_cfdi`. Your client asks for permission. Choose **Allow once**. Never "Always allow".
5. You get the folio and UUID. Ask for the XML or a PDF link. The PDF link is single use and expires in 10 minutes.

Example (USD export of services at 0% IVA, with the deployment defaults of `USD`, IVA 0 and payment form 03):

> Invoice ACME INC (foreign client, RFC XEXX010101000, residence USA, regime 616, use S01) for 1 unit of software development services, December 1 to 15, 2026, at 4,791.67 USD. Exchange rate 17.42. Prepare it and show me the summary before issuing.

Spanish works the same way: "Prepara una factura a ACME INC por 1 servicio de desarrollo de software a 4,791.67 USD, tipo de cambio 17.42, IVA 0%. Enséñame el resumen y espera mi aprobación antes de emitirla."

Notes:

- Probe in the sandbox first. Sandbox invoices are test documents with no legal effect.
- A mistaken invoice can be corrected with a substitute invoice and a cancellation, see [Correcting an invoice](#correcting-an-invoice-substitute-and-cancel). Canceling on production needs `PROD_ALLOW_CANCEL=true`.
- Folios are the highest numeric folio among your latest issued invoices plus 1 by default. Check that the folio in the summary matches your sequence. Set `FOLIO_STRATEGY=uuid` to avoid any collision.

### Correcting an invoice (substitute and cancel)

Use this when an issued invoice has a mistake, for example a wrong exchange rate. It takes two separate approvals. Claude never issues and cancels from one approval.

1. **Prepare the substitute.** Ask for a new invoice with the right data and say it replaces the original. Claude calls `prepare_cfdi` with `relation: {type: "04", uuids: [<original UUID>]}`. Each UUID is checked against your issued invoices (the original must be active) and the summary shows the related invoice. Add `date` (Mexico City time, `YYYY-MM-DDTHH:mm:ss`) if the substitute should keep the original day. SAT only allows a date up to 72 hours before stamping, and it is checked again when you issue. For USD with no `exchange_rate`, the Banxico FIX for that date is used.
2. **Approve and issue** with `issue_cfdi` (first approval). You get the substitute's UUID.
3. **Prepare the cancellation.** Claude calls `prepare_cancel_cfdi(id, motive: "01", replacement_uuid)`. It checks that the original is active, that the substitute exists and is active, and that the substitute's stamped XML relates it to the original with type 04. The summary shows both invoices side by side.
4. **Approve and cancel** with `cancel_cfdi(cancel_preview_id, confirm_uuid)` (second approval, irreversible). `confirm_uuid` must be the UUID of the invoice being canceled, copied from the summary, so a bare retry loop cannot cancel the wrong invoice.

Cancellation motives: `01` error with a replacement (needs `replacement_uuid`), `02` error without one, `03` operation did not take place, `04` nominative operation related to a global invoice. Motives 02 to 04 must not carry a replacement.

The result is `canceled` or `pending`. **Pending** means the receiver must accept the cancellation: the original stays valid, next to the substitute, until they accept or the window expires. Check later with `get_cfdi`. Retrying `cancel_cfdi` with the same preview is safe: it reads the live status first and never sends a second request for an invoice that is already canceled or whose earlier attempt had an unknown outcome. Every cancellation attempt is logged (time, environment, user, invoice id, UUID, motive, replacement, outcome) with `console.log` and a permanent `audit:cancel:*` record in KV. The log has no credentials and no acuse XML.

Limits worth knowing:

- The sandbox cancels immediately (the docs say only for the test RFC `EKU9003173C9`, but an ordinary sandbox account could cancel in testing). The **pending** path cannot be tested there, so it is covered by mocked unit tests only. Your first real production cancel is the first live pending case.
- Facturama accepts relation types 01 to 07. SAT also defines 08 and 09, which Facturama rejects, so the server does too.
- Checked against the sandbox (2026-12-17): relation types 01 to 07 are accepted for income invoices and 08/09 are rejected; Facturama itself rejects dates more than 72 hours old or in the future; canceling an already canceled invoice returns the same `canceled` answer (so a retry is harmless); the invoice list cannot be searched by UUID, so UUIDs are found by scanning your latest 250 invoices (older ones are reported as not found).
- An invoice that other CFDIs are related to (a credit note, for example) can be refused as non-cancelable (`IsCancelable: No cancelable`, status `active` or `expired`). The tool reports that as a failure and nothing is recorded as canceled. A type 04 substitute pointing at it does not block the cancellation.
- **"Not cancelable" right after issuing the substitute.** SAT can take several minutes to register a new substitute, and until then Facturama may answer not cancelable (seen in production on the first real run; the invoice canceled fine from the portal minutes later, so timing is the likely but unconfirmed cause). The summary warns when the substitute was stamped less than 10 minutes ago. A refusal changes nothing: the invoice stays active, the preview is refreshed for 30 minutes, and `cancel_cfdi` can be retried with the same `cancel_preview_id` after 10 to 15 minutes. Facturama's message is kept in the audit record.
- The sandbox does not check that `uuidReplacement` exists and accepts motive 01 without one. This server checks both itself.
- SAT limits canceling invoices from a previous year (generally until the end of February). The summary warns about it.
- If the original is more than 72 hours old, the substitute cannot carry its date, so it is dated now and, for USD, uses today's FIX. Check that rate with your accountant.
- The SAT time zone rule follows the expedition postal code. This server uses Mexico City time.

### Auditing exchange rates

Ask "audit my USD invoices from 2026-11-01 to 2026-11-30". `audit_exchange_rates(date_start, date_end, threshold_pct?, max_invoices?, start_page?)` is read-only. For each active non-MXN invoice it returns the invoice rate, the Banxico FIX in force on its date (same rule as `get_exchange_rate`), the difference in MXN per unit and in %, and the MXN effect on the total (difference times total). The summary has the average and the largest absolute difference. Invoices above `threshold_pct` (default 3, your own tolerance, not a SAT limit) are flagged. Only USD has a FIX, other currencies are listed as unsupported. It pages 10 at a time, calls Banxico once for the whole period, reads invoice details 5 at a time, and stops at `max_invoices` (default 100) with `next_start_page` to continue. Needs `BANXICO_TOKEN`.

## Tools

| Tool | What it does |
|---|---|
| `search_cfdis`, `get_cfdi` | List and inspect issued invoices |
| `download_cfdi` | XML as text; PDF as a one-time link (10 min) |
| `search_clients`, `search_products` | Saved receivers and products |
| `get_exchange_rate` | Banxico FIX USD/MXN, only when `BANXICO_TOKEN` is set |
| `lookup_sat_catalog` | SAT codes (products/services, units, uses, regimes, postal codes, currencies...) |
| `prepare_cfdi` | Validate and preview an invoice. Does not stamp. Optional `relation` (related CFDIs) and `date` (backdated, max 72h). |
| `issue_cfdi` | Stamp a prepared invoice. Legally valid. Only registered when writes are enabled. |
| `prepare_cancel_cfdi` | Validate a cancellation and preview it (30 min). Does not cancel. |
| `cancel_cfdi` | Cancel a prepared invoice with SAT. **Irreversible.** Needs `cancel_preview_id` and `confirm_uuid`. Only registered in sandbox, or on prod with `PROD_ALLOW_WRITES` and `PROD_ALLOW_CANCEL` both `true`. |
| `audit_exchange_rates` | Compare invoice exchange rates with the Banxico FIX over a date range. Read-only, needs `BANXICO_TOKEN`. |

Not supported: PPD / payment complements, other CFDI types (credit notes, payroll), the Comercio Exterior complement.

## Setup

```sh
asdf install                 # Node version from .tool-versions
npm install
touch .dev.vars              # then add the variables below
```

`.dev.vars` (gitignored) for local runs:

```
PUBLIC_URL=http://localhost:8787
ALLOWED_FACTURAMA_USERS=your-facturama-user
```

```sh
npm run dev                  # wrangler dev --env sandbox on http://localhost:8787
npx @modelcontextprotocol/inspector   # connect to http://localhost:8787/mcp and sign in
npm test
npm run typecheck
npm run test:integration     # sandbox only; needs FACTURAMA_SANDBOX_USER / FACTURAMA_SANDBOX_PASSWORD
```

`wrangler dev` needs no Cloudflare login. The sign-in page asks for your Facturama **sandbox** user and password.

## Deploy

You need a Cloudflare account. The workers.dev URL of a Worker is `https://<worker-name>.<your-account-subdomain>.workers.dev`, so the Worker names in `wrangler.jsonc` (`sandbox`, `app`) decide the hostnames.

```sh
npx wrangler login
npx wrangler kv namespace create OAUTH_KV --env sandbox   # put the id in wrangler.jsonc
npx wrangler kv namespace create OAUTH_KV --env prod
```

Edit `wrangler.jsonc` for each environment. The KV ids in the file belong to the original deployment, so replace them with yours.

- `PUBLIC_URL`: the deployed URL (workers.dev or your domain). It must match exactly.
- the defaults below, if you want any

Set the allowlist as a secret (the list of Facturama usernames that may sign in, comma separated; keep sandbox and prod lists separate):

```sh
npx wrangler secret put ALLOWED_FACTURAMA_USERS --env sandbox
npx wrangler secret put ALLOWED_FACTURAMA_USERS --env prod
```

```sh
npm run deploy:sandbox
npm run deploy:prod          # read-only until PROD_ALLOW_WRITES is "true"
```

A brand-new workers.dev hostname can fail TLS for about five minutes after its first deploy. Wait and retry. Redeploy after changing `PUBLIC_URL`. Reconnect the connector after enabling writes so Claude reloads the tool list.

## Configuration

All optional, set under `vars` in `wrangler.jsonc`:

| Variable | Default | Example |
|---|---|---|
| `DEFAULT_CURRENCY` | `MXN` | `USD` |
| `DEFAULT_IVA_RATE` | `0.16` | `0` (exports at 0%) |
| `DEFAULT_PAYMENT_FORM` | `03` | `03` |
| `DEFAULT_EXPORTATION` | `01` | `01` (only `01` and `04` are accepted) |
| `DEFAULT_EXPEDITION_PLACE` | account's branch office | your postal code |
| `FOLIO_STRATEGY` | `sequential` | `uuid` |
| `RATE_MIN` / `RATE_MAX` | `5` / `50` | sanity band for exchange rates |
| `PROD_ALLOW_WRITES` | `false` | `true` |
| `PROD_ALLOW_CANCEL` | `false` | `true` (also needs `PROD_ALLOW_WRITES`; sandbox is always on) |
| `ALLOW_LOOPBACK_REDIRECTS` | sandbox `true`, prod `false` | lets Claude Code sign in from localhost |

## Tax notes

- For any non-MXN currency an exchange rate (MXN per 1 unit) is required and is checked against the `RATE_MIN` / `RATE_MAX` band. USD: if you leave it out and the `BANXICO_TOKEN` secret is set, the server uses the Banxico FIX (series SF43718, the rate the DOF publishes): the latest one determined before the invoice date. A rate you give always wins. Other currencies are never guessed. To enable the lookup, request a free token at https://www.banxico.org.mx/SieAPIRest/service/v1/token and run `npx wrangler secret put BANXICO_TOKEN --env prod` (and `--env sandbox`). Still check the rate in the summary before approving.
- Exempt IVA is sent as an `IVA Exento` tax line; `iva: 0` is a real 0% line; `tax_object: "01"` means not subject to tax.
- `Exportacion` accepts `01` (default) and `04`. `02` and `03` need the Comercio Exterior complement, which is for goods with customs data and is not supported. Exported services use `01`, as SAT filling guides describe for operations that are not a customs export. The 0% IVA rate is decided by article 29 of the LIVA (for example IT services used abroad), not by this field. Confirm both with your accountant.
- Only PUE payments and CFDI type `I` (income) are supported.

## Security

This server holds the keys to a tax-invoicing account, so read this before you deploy or connect it.

### What it protects

- **Allowlist first.** Only usernames in `ALLOWED_FACTURAMA_USERS` can sign in, and the check runs before any call to Facturama. A stranger who reaches the login page cannot use it to test passwords.
- **Rate limiting.** The login form is limited per IP and per username.
- **Environment isolation.** Sandbox and production are separate Workers with separate KV, secrets and allowlists. A token is bound to one Worker, and each Worker also refuses a token minted for the other environment.
- **Restricted client registration.** Dynamic client registration only accepts Claude's callback URLs (plus loopback on sandbox, and on production only if you turn it on).
- **CSRF, framing and consent.** Handled by `@cloudflare/workers-oauth-provider`; the sign-in page also sets anti-framing headers.
- **Write gate and two steps.** `PROD_ALLOW_WRITES=false` removes `issue_cfdi` entirely. With writes on, an invoice needs `prepare_cfdi` then `issue_cfdi`, and `issue_cfdi` is marked destructive so clients ask first. Canceling needs `PROD_ALLOW_CANCEL=true` as well, then `prepare_cancel_cfdi`, then `cancel_cfdi` with the invoice UUID copied back as `confirm_uuid`. The handlers re-check the switch, so a disabled deployment rejects the call even if a client has the tool cached.
- **No sensitive logging.** The server never logs request bodies, the Authorization header, credentials or upstream response bodies.
- **Short-lived access.** Access tokens last 1 hour. Refresh tokens last 7 days on production and 30 days on sandbox.

### Risks you accept

1. **It stores your Facturama portal password.** There is no scoped API key for this Facturama API: Basic auth uses the same user and password as the portal, so it can do anything your account can. The password is encrypted inside the OAuth grant in Cloudflare KV and the Worker decrypts it on each request. Anyone who controls your Cloudflare account or can deploy code to the Worker can reach it. Protect that account with MFA, and use a dedicated Facturama user if your plan allows.
2. **Prompt injection can try to issue invoices.** Text the model reads (client names, invoice descriptions, documents, web pages) can contain instructions. The defence is you: read the `prepare_cfdi` and `prepare_cancel_cfdi` summaries, choose "Allow once" every time, and never "Always allow" for `issue_cfdi` or `cancel_cfdi`. If you do not need issuing, leave `PROD_ALLOW_WRITES=false`.
   - **Claude's Auto mode weakens the prompt.** On the connector's Permissions tab, Claude warns that in Auto mode an automated check only blocks actions it flags as risky, and Claude may act without asking even for tools set to "Needs approval". For the production connector, either stay in Manual mode or set `issue_cfdi` and `cancel_cfdi` to **Always ask**, which keeps the prompt in Auto mode too. Keep the read tools on "Always allow" if you like, but never the write tools.
3. **Invoices are legal documents and there is no undo here.** An issued production CFDI is valid and uses a real folio. Canceling is possible (`cancel_cfdi`) but irreversible, and a pending cancellation depends on the receiver. A substitute invoice is a new legal document with its own folio.
4. **Your fiscal data goes through the model provider.** Client names, RFCs, addresses and amounts you retrieve or enter are sent to whichever AI service your client uses and fall under its data terms. Do not connect accounts whose data you cannot share with that provider.
5. **Download links are bearer links.** The PDF link has no sign-in, but it is random (128 bits), works once and expires in 10 minutes. Anyone who gets the link inside that window can fetch that one PDF, so do not paste it into shared channels.
6. **Phishing look-alikes.** The sign-in page asks for a Facturama password. Only enter it when the address bar shows your own Worker URL, and only add connector URLs you control.
7. **Logs and tails.** Cloudflare records request URLs for the Worker. The server avoids logging secrets, but treat `wrangler tail` output and any enabled observability as sensitive.
8. **Revoking access.** Removing the connector in Claude does not delete the grant on the server. To revoke fully: remove the username from `ALLOWED_FACTURAMA_USERS`, change the Facturama password (which breaks stored credentials immediately), and delete the grant keys from the KV namespace. To cut everything, redeploy with `PROD_ALLOW_WRITES=false` or delete the Worker.
9. **Numbers the model supplies.** The exchange rate and tax treatment come from the conversation. The server validates ranges and combinations but cannot know the right rate or whether 0% IVA applies to your service.
10. **Public endpoint.** A workers.dev Worker is reachable by anyone on the internet. The login page, discovery metadata and icon are public by design. Everything else needs a valid token.

### Reporting a vulnerability

Open a private security advisory on the GitHub repository rather than a public issue.

## License and credits

MIT License. You can use, copy, modify and redistribute this project, including commercially, as long as you keep the copyright notice and the license text in your copies. That is the credit requirement: please keep "Copyright (c) 2026 Mario Gómez" and link back to https://github.com/mariogmz/facturama-mcp when you share a fork or build on it.

The software is provided as is, with no warranty. Issuing invoices is your responsibility. Facturama is a trademark of its owner; this project is independent and not affiliated with or endorsed by Facturama or SAT.
