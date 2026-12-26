# GroupDrive v1 implementation plan

GroupDrive is a group car-buying marketplace for Dehradun. This plan follows the specification agreed in the interview, with plain React (Vite) in place of Next.js.

## Changes from the specification

| Specification                | Build                                                       | Why                                                                                         |
| ---------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Next.js                      | React + Vite + React Router                                 | Your later choice. Public pages are not rendered on the server, so search ranking is weaker |
| MongoDB with Mongoose        | PostgreSQL with Drizzle                                     | Your later choice. The database itself now enforces links between records and money rules   |
| Agenda for jobs              | Small job queue in PostgreSQL                               | Fewer dependencies; same guarantees (locking, retries, failure list)                        |
| Amazon SES library           | SMTP, which SES supports                                    | Works with any email provider                                                               |
| Short-lived S3 links         | Files streamed through the API after a permission check     | Links can't be forwarded                                                                    |
| Separate auctions collection | Auction data lives on the group                             | Always one auction per group                                                                |
| Separate claims and disputes | One `cases` table with a type                               | Same admin workflow                                                                         |
| CSRF token                   | SameSite cookies, origin check and a required custom header | Same protection, less to go wrong                                                           |

## Phases

| #   | Phase                                               | Depends on                  | Done when                                                      |
| --- | --------------------------------------------------- | --------------------------- | -------------------------------------------------------------- |
| 1   | Deal rules, database models, configuration          | -                           | Rules are pure functions with tests                            |
| 2   | Login, roles, sessions, 2FA, rate limits            | 1                           | Every role and owner check has a test                          |
| 3   | Catalogue, dealers, agreements                      | 2                           | An admin can make a car group-ready                            |
| 4   | Groups, waitlist, deadlines, jobs                   | 3                           | Every state change is tested                                   |
| 5   | Payments, refunds, splits, ledger, reconciliation   | 4                           | Repeated webhooks never change a balance twice                 |
| 6   | Auction, ranking, confirmation, repricing           | 4, 5                        | A full deal passes automatically                               |
| 7   | Orders, receipts, claims, disputes, reviews         | 6                           | Token released only after buyer agreement or admin action      |
| 8   | Live updates and notifications                      | 4                           | Clients recover after reconnecting                             |
| 9   | Public and buyer screens                            | 3-8                         | Buyer journey works on phone and desktop                       |
| 10  | Dealer and admin screens                            | 3-8                         | Both journeys work in the browser                              |
| 11  | External services in sandbox                        | Accounts and keys           | Cashfree, MSG91, SMTP and S3 tested with real sandbox accounts |
| 12  | Staging, security review, load test, backup restore | 11                          | Acceptance criteria in the specification pass                  |
| 13  | Live pilot                                          | 12 and the launch checklist | First real group opens                                         |

Phases 1-10 can be built without any outside account. Phases 11-13 need yours.

## Launch checklist (blocks real money)

- [ ] Business registered
- [ ] Signed agreement with at least one dealer, covering the drop-out limit and commission taken from the token
- [ ] Written gateway confirmation that tokens can be held for 30 days before the dealer is named, with refunds possible throughout
- [ ] SMS sender and templates registered
- [ ] Lawyer's review of terms, forfeited tokens, privacy policy and payment flow
- [ ] Accountant's advice on GST, tax collected at source and invoices
- [ ] Production database with backups, and a tested restore
- [ ] Name and trademark search

## Deployment (no Docker)

1. **API and database:** create a Render Blueprint from `render.yaml`. It sets up the API on Node 24, a private PostgreSQL 18 database and a private Redis cache, and asks for the secret settings. It starts with one server; raise `numInstances` to add more. Render's load balancer shares the traffic.
2. **Website:** Vercel project with the root directory set to `client`. Build `npm run build`; output `dist`. Set `VITE_API_URL` and `VITE_SUPPORT_EMAIL`. `client/vercel.json` handles page addresses and security headers.
3. **Domains:** use one parent domain, such as `www.example.in` and `api.example.in`, so login cookies work.
4. **Settings:** fill in the values that `server/.env.example` describes. `DATABASE_URL` and `REDIS_URL` are set for you. The API refuses to start in production with test services.
5. **First account:** in the API's Shell on Render, run `npm run create-owner --prefix server -- you@example.com "Your Name"`, then open the setup link.
6. **Automatic deployment:** in GitHub, add the secrets `RENDER_API_KEY` and `RENDER_SERVICE_ID`, and the variable `API_ORIGIN`. Each push to `main` then runs every check, deploys the API, and goes back to the previous version if the new one is unhealthy. Until `API_ORIGIN` is set, nothing is deployed.

A rollback restores code, not data. New migrations run when the API starts, before the old version stops. So each one must also work with the previous version: add columns first, and remove old ones in a later release.

## Backups

- Render's paid databases can be restored to any moment in the last few days (three on its Hobby plan, seven on Pro). As a second copy that you keep for longer, the API saves an encrypted backup to file storage once a day. It keeps seven daily and four weekly copies.
- **Keep `ENCRYPTION_KEY` somewhere safe outside Render.** Without it, these backups can't be opened.
- They cover the database only. Turn on S3 versioning to protect uploaded files.
- To restore, set `DATABASE_URL` to an empty database, then run `npm run restore --prefix server -- backup-day-3.bin`. It refuses to run if the database has data.
- The whole backup is built in memory, which suits a pilot. Rely on Render's backups alone once the database passes a few hundred megabytes.
