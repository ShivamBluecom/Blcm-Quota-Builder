# Quote builder

A standardised quote builder for the Bangalore pilot. Reps sign in with their Microsoft 365 account, build quotes, and submit them. The approver approves or rejects each quote. Only an approved quote can be downloaded as a PDF, and approving a quote locks that revision.

**Stack:** Azure Static Web Apps (page + managed Azure Functions API, Node 20) · Azure SQL Database · Microsoft Entra ID sign-in · code on GitHub.

## What's in this folder

| Path | What it is |
|---|---|
| `frontend/index.html` | The quote builder page (calls `/api/*` only) |
| `frontend/staticwebapp.config.json` | Sign-in rules: Entra ID only, everything behind sign-in |
| `api/src/index.js` | HTTP routes, sign-in check, SQL connection pool |
| `api/src/core.js` | Quote register logic: numbering, submit, approve, reject, revise, export |
| `api/sql/schema.sql` | Tables `dbo.Quote`, `dbo.QuoteCounter` and `dbo.Approver` (safe to re-run) |
| `api/scripts/init-db.js` | `npm run db:init` — applies `schema.sql` |
| `api/test/core.test.js` | `npm test` — register tests against a **test** database |

## How it works

- **Sign-in:** Microsoft Entra ID, limited to your tenant. You choose who gets in by assigning users in Entra.
- **Roles:** everyone who signs in can create and submit quotes and sees only their own. Approvers see every quote and are the only users who can approve, reject, export and manage approvers. Approvers are the emails in the `APPROVER_EMAILS` setting (the fallback, changed only in the Azure portal) plus anyone added in the app under **Approvers** (stored in `dbo.Approver`). There is always at least one approver. The API enforces all of this on the server.
- **Quote numbers** are issued by the server per entity and financial year, e.g. `BCT/Q/26-27/0001` and `3SD/Q/26-27/0001`, inside a locked SQL transaction so two reps never get the same number.
- **Workflow:** draft → submitted (locked) → approved (locked, downloadable) or rejected (editable, with a note). Changes after approval go in a new revision (R1, R2 …), which needs approval again.
- **Storage:** one row per quote revision in `dbo.Quote`. Searchable fields (number, status, customer, value, owner, dates) are columns; the full quote is JSON in the `Doc` column.

---

## Step 1 — Tools on your laptop

- Node.js 20 LTS
- Azure Functions Core Tools v4: `npm i -g azure-functions-core-tools@4 --unsafe-perm true`
- Static Web Apps CLI: `npm i -g @azure/static-web-apps-cli`
- Git, and a GitHub account

## Step 2 — Put the code on GitHub

```bash
git init
git add .
git commit -m "Quote builder: initial version"
```
Create an **empty private** repo on GitHub (no README/.gitignore), then:
```bash
git remote add origin https://github.com/<org>/<repo>.git
git branch -M main
git push -u origin main
```
`api/local.settings.json` (your connection strings) is in `.gitignore` and must never be committed.

## Step 3 — Create the Azure SQL database (portal)

1. Azure portal → **SQL databases** → Create.
2. Resource group: e.g. `rg-quote-builder`. Database name: `quotes`.
3. Server → **Create new**: region **Central India**; authentication **Use both SQL and Microsoft Entra authentication** (set yourself as Entra admin, and create a SQL admin login + password — the connection string uses this).
4. If offered, **Apply the free offer** (serverless, 32 GB, a monthly free allowance — plenty for 3–4 quotes a day). Otherwise: General Purpose → **Serverless**, smallest vCores, auto-pause on.
5. Networking: **Public endpoint**; tick **Add current client IP address** and **Allow Azure services and resources to access this server** (the Static Web App needs this later).
6. After creation: database → **Connection strings** → **ADO.NET (SQL authentication)**. Copy it and put your password in.
7. Recommended: create a second database `quotes-test` on the same server (the free offer covers several) for `npm test`.

> If your IP changes (home vs office), add it again under server → Networking → Firewall rules.

## Step 4 — Create the tables

```bash
cd api
npm install
cp local.settings.example.json local.settings.json
```
Edit `local.settings.json`: paste the connection string into `SQL_CONNECTION_STRING` (and the test DB's into `SQL_CONNECTION_STRING_TEST`), and put your email in `APPROVER_EMAILS`. Then:
```bash
npm run db:init        # prints "Tables ready: Quote, QuoteCounter"
npm test               # optional: runs against quotes-test only, wipes it each run
```
(Or paste `api/sql/schema.sql` into the portal's **Query editor** and run it.)

## Step 5 — Run it locally against Azure SQL

```bash
cd api
npm start              # = swa start ../frontend --api-location .
```
Open http://localhost:4280. The local sign-in screen is fake: type any email.
- Sign in as a rep email → create a quote, submit it.
- Sign out (`/.auth/logout`), sign in as an `APPROVER_EMAILS` email → open **Quotes**, approve, download PDF.
- Check the data in the portal Query editor: `SELECT Number, Rev, Status, Customer, Value FROM dbo.Quote;`

The first request after the database has been idle can take up to a minute (serverless resume). That's expected.

## Step 6 — Deploy to Azure Static Web Apps (you'll do this in the portal)

1. **Entra app registration** (Entra admin centre → App registrations → New): name `Quote builder`, single tenant, no redirect URI yet. Copy the **Application (client) ID** and **Directory (tenant) ID**. Authentication → tick **ID tokens**. Certificates & secrets → new client secret → copy the value.
2. In `frontend/staticwebapp.config.json` replace `REPLACE_WITH_TENANT_ID` with the tenant ID, commit and push.
3. Portal → **Static Web Apps** → Create:
   - Plan: **Standard** (required for sign-in restricted to your own tenant).
   - Source: **GitHub** → your repo, branch `main`.
   - Build presets: **Custom**. App location `frontend`, Api location `api`, Output location *(leave empty)*.
   - The portal commits a GitHub Actions workflow to your repo; every push to `main` then redeploys.
4. Static Web App → **Environment variables** (production), add:
   - `SQL_CONNECTION_STRING` — the same ADO.NET string (use the `quotes` DB, not test)
   - `APPROVER_EMAILS` — e.g. `you@company.com,backup@company.com`
   - `AAD_CLIENT_ID`, `AAD_CLIENT_SECRET` — from the app registration
5. App registration → Authentication → Add platform **Web** → redirect URI `https://<your-swa-host>/.auth/login/aad/callback`.
6. Entra → Enterprise applications → `Quote builder` → Properties → **Assignment required = Yes**; Users and groups → add the reps and yourself.
7. Open the site, sign in, run the same rep → approver test as in step 5.

## Before go-live: content to replace

All in `frontend/index.html`, near the top of the script:
- **Terms and conditions:** the `TC` object holds sample clauses. Replace with the set Finance and Legal approve, and bump `TC_VER` whenever the terms change.
- **Entity details:** the "From" block (office address, GSTIN, PAN, optional contact person) is filled by the rep on each quote and saved with it. Each rep's last-used details per entity are remembered in their browser to pre-fill their next new quote. Entity names, taglines and colours are in `ENT`.
- **Margin floor and options:** `MIN_MARGIN` (8%), `PAY`, `DEL`.
- **Logos:** add `<img>` tags in the letterhead if wanted.

## Running it

- **Approving:** open **Quotes**; submitted quotes are listed first. Check the "Checks for the approver" box, then approve, or reject with a note.
- **Register export:** Quotes → **Export register** (approver only) downloads every quote and revision as a CSV file (opens in Excel).
- **Adding or removing approvers:** any approver opens **Approvers** in the app and adds or removes an email. The last approver can't be removed. Emails in `APPROVER_EMAILS` (Static Web App → Environment variables) are always approvers and can only be removed there; keep at least one email in that setting as a safe fallback. No redeploy needed either way.
- **Backups:** Azure SQL keeps automatic point-in-time backups (7 days by default).

## Costs (check current pricing for your region)

- Static Web Apps, Standard plan: about USD 9 a month, API included.
- Azure SQL: free offer covers this workload; otherwise serverless with auto-pause is a few dollars a month at this volume.

## Known limits

- **The PDF is made in the browser.** A determined rep could screenshot a draft. The real control: Ops and Finance accept a PO only against an approved number and revision from the register.
- **Data location:** the database is in Central India. The Static Web App and its managed API run outside India (Static Web Apps isn't offered in India). If data must never be processed outside India, move the API to a separate Function App in Central India linked to the Static Web App as its backend.
- **SQL login in a connection string:** Static Web Apps' managed API can't use a managed identity, so the API connects with a SQL login. Keep the password only in `local.settings.json` (git-ignored) and the Static Web App's environment variables. Optionally create a dedicated low-privilege login for the app instead of the server admin:
  ```sql
  -- in master
  CREATE LOGIN quoteapp WITH PASSWORD = '<strong password>';
  -- in the quotes database
  CREATE USER quoteapp FOR LOGIN quoteapp;
  ALTER ROLE db_datareader ADD MEMBER quoteapp;
  ALTER ROLE db_datawriter ADD MEMBER quoteapp;
  ```
