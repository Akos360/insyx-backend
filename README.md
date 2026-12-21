# Insyx Backend

REST API for Insyx — a Science-of-Science Explorer. Built with NestJS and TypeScript. All bibliometric data is served from a Trino/Iceberg lakehouse (`insyx-database`, a separate repository); PostgreSQL stores application accounts used by authentication and user profile APIs.

## Technology Stack
- `NestJS` + `TypeScript` — structured backend framework, static typing
- `trino-client` — queries the `insyx-database` lakehouse (Iceberg tables) for all bibliometric data
- `TypeORM` + `PostgreSQL` — application accounts only, stored in `insyx-database`'s own Postgres (a separate `insyx` database there, not the Iceberg/Trino side)
- `@nestjs/jwt` + httpOnly cookies — auth sessions; `bcryptjs` — password hashing; `google-auth-library` — Sign in with Google
- `helmet` — security headers; `@nestjs/throttler` — rate limiting
- `Swagger` — auto-generated API docs at `/api`
- `Jest` — unit and integration tests
- `ESLint` + `Prettier` — linting and formatting
- `Docker` + `Docker Compose` — containerized local deployment

## What This Service Provides
- Bibliometric REST endpoints under `/works` (search, stats, institutions, authors, co-authors), backed by the Trino lakehouse
- Auth REST endpoints under `/auth` (register/login/logout/refresh/me, forgot/reset password, Google sign-in)
- CORS-enabled API for frontend clients, configurable via `CORS_ORIGINS`
- Rate limiting, security headers, forced HTTPS behind a reverse proxy, SQL-injection-safe query building (see [Security](#security))

## API Endpoints

All routes are served under the `/v1` prefix (e.g. `/v1/works`). Everything except `/v1/works/health` and the `/auth` entry points needs a session.

### Works (lakehouse-backed)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/works/health` | Lakehouse connectivity check (public) |
| GET | `/works/summary` | Corpus-wide summary stats |
| GET | `/works` | Paginated, searchable, sortable works list |
| GET | `/works/export` | CSV of the current search (capped at 20k rows) |
| GET | `/works/fields`, `/works/domains` | Distinct values for filters |
| GET | `/works/:id` | Single work detail (type, dates, topics/keywords, license, APC, institutions) |
| GET | `/works/:id/co-authors` | Co-authors of a work |
| GET | `/works/:id/institutions` | Affiliated institutions with coordinates |
| GET | `/works/:id/topics` | Scored topic assignments of a work |
| GET | `/works/stats/by-year` | Papers and citations per year |
| GET | `/works/stats/by-field` | Papers and citations per field |
| GET | `/works/stats/by-type` | Papers and citations per work type |
| GET | `/works/stats/by-country` | Papers and citations per country |
| GET | `/works/stats/scatter` | Year-vs-citations sample |
| GET | `/works/stats/type-period` | Work types across time periods |
| GET | `/works/stats/oa-ratio` | Open-access share per year |
| GET | `/works/stats/apc` | Average APC per journal |
| GET | `/works/stats/apc-citations` | Citations per APC price band |
| GET | `/works/stats/topic-trends` | Top topics per year (last 25 complete years by default) |
| GET | `/works/stats/emerging-topics` | Topics growing fastest: last 3 years vs the 5 before |
| GET | `/works/authors` | Searchable, paginated author list |
| GET | `/works/authors/countries` | Countries for the author filter |
| GET | `/works/authors/export` | Author list as CSV |
| GET | `/works/authors/:authorId` | Author detail and their works |
| GET | `/works/institutions` | Searchable, paginated, sortable institution list |
| GET | `/works/institutions/export` | Institution list as CSV |
| GET | `/works/institutions/search` | Institution name search, top 20 by works (globe panel); `q` required, blank is 400 |
| GET | `/works/institutions/map` | GeoJSON of every located institution, biggest first |
| GET | `/works/institutions/by-country` | Work count per country (choropleth) |
| GET | `/works/collaborations/countries` | Country pairs with co-authored papers |
| GET | `/works/institutions/:id` | Institution detail (type, homepage, ROR, coordinates, work/citation/author totals) |
| GET | `/works/institutions/:id/works` | Works of an institution |
| GET | `/works/institutions/:id/authors` | Authors of an institution |
| GET | `/works/institutions/:id/collaborators` | Institutions it co-authors with most |

Common filters on `/works`, `/works/export` and `/works/stats/*`: `yearFrom`, `yearTo`, `domain`, `field`, and `scholarly=true` (papers only: article, preprint, book, book-chapter, dissertation, report, review, standard; hides datasets and specimen records). Stats also take `limit`.

### Research workspaces

Login required. Reads are open to the owner and to accounts it is shared with; writes are owner-only; anyone else gets a 404. A research's paper pool is its hand-picked works plus every work matching its saved filters (same filters as above); see `notes/RESEARCH_PLAN.md` in the workspace root.

| Method | Endpoint | Description |
| --- | --- | --- |
| GET / POST | `/research` | List my researches (with item counts) / create one |
| GET / PATCH / DELETE | `/research/:id` | Detail with items / rename, description, notes, pool filters / delete |
| POST | `/research/:id/items` | Save a work, author or institution (idempotent) |
| PATCH / DELETE | `/research/:id/items/:itemId` | Item note / remove |
| GET | `/research/:id/works` | The pool's works, most cited first, paged |
| GET | `/research/:id/stats/:series` | Any `/works/stats/*` series over the pool |
| GET | `/research/:id/institutions` | The pool's institutions with coordinates (map) |
| POST / DELETE | `/research/:id/freeze` | Freeze the pool to a fixed snapshot of its paper ids (max 5,000) / unfreeze |
| GET / POST | `/research/:id/shares` | Who it is shared with / share read-only with an existing account `{email}` |
| DELETE | `/research/:id/shares/:userId` | Stop sharing |
| GET | `/research/:id/export.csv` | The pool as CSV |
| GET | `/research/:id/citations` | Per-paper fields for BibTeX (the frontend builds the `.bib`) |

Work detail includes an `institutions` array with `id`, `name`, `country_code`,
`latitude`, and `longitude`. A work can belong to multiple institutions through
its authors' affiliations; repeated authors at one institution produce one entry.
Institution search also returns `latitude` and `longitude`. Map geometry uses
`[longitude, latitude]`, preserves exact coordinates, and excludes institutions
with missing or invalid locations. Apply the updated lakehouse schema before
running this backend. The database importer supports `--institutions-json` to
supply coordinates missing from flattened work exports; see the database README.

### Institution coordinates

The lakehouse's `institutions.latitude/longitude` are empty (flattened work
exports carry no coordinates), so real OpenAlex locations live in
`src/works/institution-coords.json` (`id -> [lat, lng]`, or `null` when OpenAlex
has none). A coordinate stored in the lakehouse always wins over this file.
After importing more works, rerun the fetch script. It is incremental and
only asks OpenAlex for institutions the file doesn't know yet:

```bash
npx ts-node src/scripts/fetch-institution-coords.ts
# also write the insyx-database importer's --institutions-json input:
npx ts-node src/scripts/fetch-institution-coords.ts --importer-out institutions.json
```

It reads `TRINO_*` from `.env`; `OPENALEX_API_KEY` is optional. Commit the
updated JSON and rebuild the image.

`/works/institutions/map` takes no parameters and returns all located
institutions in one response, ranked biggest first. Properties: `workCount`,
`authorCount`, `citationCount`, `citationsPerWork` (citations ÷ works), `rank`
(0 = biggest) and `countryCode`. The frontend does the zoom-based level of
detail from `rank`, so the response is the same for every view and stays cached.

### Auth

| Method | Path | Description |
|--------|------|-------------|
| POST | `/auth/register` | Create an account (`email`, `password`, `acceptTerms: true`, optional `name`) and email a confirmation link (no session until confirmed) |
| POST | `/auth/verify-email` | Confirm the email from that link, then auto-login |
| POST | `/auth/resend-verification` | Send a new confirmation link |
| POST | `/auth/login` | Log in and start a session |
| POST | `/auth/logout` | Clear the current session |
| POST | `/auth/logout-all` | Revoke every refresh token of the user (all devices) and clear this session |
| POST | `/auth/refresh` | Exchange the refresh cookie for a new access token |
| GET | `/auth/me` | Who the current session belongs to (requires auth) |
| PATCH | `/auth/me` | Update name/email/affiliation and/or change password (requires auth) |
| POST | `/auth/forgot-password` | Request a password-reset link |
| POST | `/auth/reset-password` | Set a new password from a reset link, then auto-login |
| POST | `/auth/google` | Log in or register via a Google ID token (`idToken`; `acceptTerms: true` needed only when it creates a new account, else 400 `code: TERMS_REQUIRED`) |

Interactive docs available at `http://127.0.0.1:3000/api` when the server is running.

### User profiles

| Method | Path | Description |
|--------|------|-------------|
| GET | `/users/me` | Current user's profile, without credentials or Google identifiers |
| GET | `/users/me/export` | Download the account and every owned research (filters, notes, frozen state, items, share recipients) as `insyx-data.json` (GDPR; 5 req/min) |
| PATCH | `/users/me` | Update name, email, affiliation, or avatar URL |
| DELETE | `/users/me` | Delete the current account and its research, then clear session cookies (204). Body: `password` (or `email` for Google-only accounts) |

All user profile routes require the existing access-token cookie and operate only
on that session's account. Account creation remains at `/auth/register` or
`/auth/google`; `/auth/me` and its existing response shape remain supported.
There is no public account directory or arbitrary-user editing endpoint.
`PATCH /users/me` accepts `name`, `email`, `affiliation`, and `avatarUrl`.
Avatar URLs must use HTTP(S); `null` clears the avatar. Email changes reset
`emailVerified`. Password changes remain at `/auth/me`. The application whitelist
strips credential, provider identity, verification, and other unknown fields.

### Account database migrations

Startup runs explicit TypeORM migrations with `synchronize: false`. Fresh installs
create the full schema; existing accounts from either the previous feature schema
or the pulled main branch are upgraded without recreating the users table.
The compatibility migration renames the earlier snake_case fields to the names
used by the current authentication code, adds missing fields, and preserves UUIDs,
password hashes, Google IDs, and password-reset tokens. Nullable names preserve
registration without a display name. Ambiguous column pairs or conflicting
normalized emails abort migration instead of silently discarding or merging accounts.
The compatibility migration has no automatic downgrade; restore a database backup
if a rollback is required.

The matching SQL lives in `insyx-database/conf/postgres/migrations/` — the same two
migrations, as plain SQL, applied directly to that repo's Postgres (`001_users.sql` then
`002_users_auth_compat.sql`, against a database named `insyx`). Accounts now live there
rather than in a Postgres container of this repo's own: `docker-compose.yml` points
`DB_HOST`/`DB_PORT` at `host.docker.internal:5432` (Docker Desktop's alias for the host,
since that Postgres runs in insyx-database's own, separate docker-compose project) using
that instance's own admin credentials, which `.env`'s `DB_USER`/`DB_PASSWORD` must hold (no default: compose refuses to start without them). Those two
SQL files only run automatically via Postgres's init-script mechanism on a brand-new, empty
data volume — on an existing one (e.g. this project's dev environment), apply them manually
once: `docker exec postgres psql -U <user> -d postgres -c "CREATE DATABASE insyx"`, then
`docker exec -i postgres psql -U <user> -d insyx < conf/postgres/migrations/001_users.sql`
and the same for `002_users_auth_compat.sql`.

`emailVerified` starts false for accounts whose verification status is unknown. `lastLoginAt` is nullable and unused for now.
`termsAcceptedAt` records when a new account accepted the terms (register and new Google accounts); older accounts keep null.

Retention: accounts whose email is still unverified 30 days after creation (and after their last update) are deleted, with their research, at startup and then every 24 h (`AccountRetentionService`). Google accounts are verified, so never affected.


## Authentication

Sessions are stateless JWTs delivered as httpOnly cookies (never readable/settable from frontend JS, which mitigates XSS token theft):
- `access_token` — 15 minutes, path `/`
- `refresh_token` — 7 days, path scoped to `/auth/refresh` only

Users live in `insyx-database`'s own Postgres (a dedicated `insyx` database there — see [Account database migrations](#account-database-migrations) — reached over `host.docker.internal` from this repo's container), not a Postgres of this repo's own, and separate from the Trino/Iceberg scientific data. Passwords are hashed with `bcryptjs`. Google sign-in uses Google's Identity Services ID-token flow (`google-auth-library` verifies the token; no client secret is involved). Reset and verification emails go out over SMTP (`MailerService`, `SMTP_*` + `MAIL_FROM` env vars); with `SMTP_HOST` empty the link is only logged (`docker logs insyx-backend`), which is how local dev reads it.

A user record also carries `name` and `affiliation` (both nullable, only ever set via the frontend's Account page — never collected at registration). `PATCH /auth/me` updates any of name/email/affiliation, and optionally changes the password (requires `currentPassword` unless the account has none yet, e.g. a Google-only signup setting its first password).

Required env vars (see `.env.example`): `JWT_SECRET`, `FRONTEND_URL` (used to build reset links), `GOOGLE_CLIENT_ID` (only needed for Google sign-in to actually work — see `.env.example` for how to create one).

## Security

- Login required: every `/v1/works/*` route needs a valid session (`AuthGuard` on `WorksController`); only `/v1/works/health` is public (`@Public()`), for monitoring.
- Rate limiting: 300 req/min globally, tightened to 5 req/min on `/users/me/export`, `/auth/register`, `/auth/login`, `/auth/forgot-password`, `/auth/reset-password`, `/auth/google`, `/auth/verify-email`, `/auth/resend-verification`
- `helmet` security headers (CSP relaxed only for Swagger UI's own inline scripts/styles at `/api`)
- Forced HTTPS behind a reverse proxy (`x-forwarded-proto`-aware; doesn't break unproxied local dev)
- All Trino queries are built with explicit string-escaping (`trino-client` has no parameterized-query API) — covered by a dedicated SQL-injection regression suite (`works.service.spec.ts`)
- Input validation via `class-validator` DTOs on every endpoint, behind a global `ValidationPipe`
- Honeypot fields on register/login/forgot-password as basic bot mitigation

## Project Structure

```text
insyx-backend/
├── src/
│   ├── main.ts
│   ├── app.module.ts
│   ├── auth/                   # register/login/logout/refresh/me, forgot/reset password, Google sign-in
│   │   ├── auth.controller.ts
│   │   ├── auth.service.ts
│   │   ├── auth.guard.ts
│   │   ├── mailer.service.ts   # SMTP mail; logs the link instead when SMTP_HOST is empty
│   │   └── dto/
│   ├── users/                  # application accounts and current-user profile APIs
│   │   ├── user.entity.ts
│   │   ├── users.service.ts
│   │   ├── users.controller.ts # GET/PATCH/DELETE /users/me, GET /users/me/export
│   │   ├── account-retention.service.ts # daily purge of never-verified accounts
│   │   ├── users.module.ts
│   │   └── dto/
│   ├── works/                  # every bibliometric endpoint, backed by the Trino lakehouse
│   │   ├── works.controller.ts
│   │   ├── works.service.ts
│   │   └── dto/
│   ├── database/
│   │   └── trino.service.ts
│   ├── migrations/              # explicit TypeORM migrations for the users table (see Account database migrations)
│   └── common/                  # force-https middleware, geo/LOD helpers, https-detection util
├── Dockerfile
├── docker-compose.yml
├── package.json
└── tsconfig.json
```

## Run With Docker (Recommended)

Start the lakehouse stack first, from `insyx-database` (https://github.com/Good03/insyx-database):

```bash
make up
make init-schema
py -3.12 scripts/seed.py --works 500 --batch-size 250
```

Then, once (or after a fresh `insyx-database` Postgres volume — see
[Account database migrations](#account-database-migrations) for why this isn't automatic),
create the accounts database there and apply the two users migrations:

```bash
docker exec postgres psql -U <user> -d postgres -c "CREATE DATABASE insyx"
docker exec -i postgres psql -U <user> -d insyx < conf/postgres/migrations/001_users.sql
docker exec -i postgres psql -U <user> -d insyx < conf/postgres/migrations/002_users_auth_compat.sql
```

From this repo's root:

```bash
docker compose up --build
```

This starts `insyx-backend` on `http://127.0.0.1:3000`, connecting to `insyx-database`'s
Postgres over `http://host.docker.internal:5432` for accounts and its Trino over
`http://host.docker.internal:8080` for bibliometric data. There's no Postgres container
in this repo's own `docker-compose.yml` anymore.
- Backend: `http://127.0.0.1:3000`

Rebuild backend only:

```bash
docker compose up --build backend
```

```bash
docker compose down
```

## Deploy to a Server

The app is served from **one address**: the frontend container (port 8081) serves the
pages and forwards `/v1/...` to this backend over the shared Docker network `insyx`.
The browser never talks to port 3000, so no address has to be baked into the frontend
and no CORS setup is needed.

Order matters: database stack → backend (creates the `insyx` network) → frontend.

1. **Database stack** (`insyx-database`): `make up`, load the data, create the `insyx`
   database and apply the two users migrations (see above).
2. **Backend** — create `.env` in this repo's root with real values:

   ```bash
   JWT_SECRET=<output of: openssl rand -hex 32>
   DB_USER=<insyx-database POSTGRES_USER>
   DB_PASSWORD=<insyx-database POSTGRES_PASSWORD>
   FRONTEND_URL=http://<server-ip>:8081   # used in password-reset links
   ```

   then `docker compose up -d --build`. The backend refuses to start without `JWT_SECRET`.
   Its port 3000 is bound to `127.0.0.1` only; nginx reaches it over the `insyx` network.
   Both containers restart on their own after a reboot (`restart: unless-stopped`).
3. **Frontend** (`insyx-frontend`): `docker compose up -d --build`.
4. Check: `curl http://<server-ip>:8081/v1/works/health` from another machine, then open
   `http://<server-ip>:8081` in a browser.
5. **Firewall:** only 8081 should be reachable from other machines. Close 3000, 5432,
   8080 (Trino), 9000/9001 (MinIO) and 19120 (Nessie).

Known gaps at this stage:

- **No HTTPS.** Passwords and cookies travel unencrypted; acceptable on the institute
  network only. Before opening the address to the internet, put a TLS proxy (e.g. Caddy)
  in front of port 8081 and set `TRUST_PROXY_HOPS=2` in `.env`.
- **Email** needs `SMTP_*` set in `.env`; without it reset/verification links are only written to the backend log.
- **Google sign-in** won't work on a bare IP over http: Google accepts only https origins
  with a domain (or localhost). It needs the domain + HTTPS step first, then a real
  `GOOGLE_CLIENT_ID` (and `VITE_GOOGLE_CLIENT_ID` in the frontend `.env`).
- The **MapTiler** key in the frontend `.env` must allow the server's address if the key
  is domain-restricted.

## Releases

The version lives in `package.json` (SemVer, bumped per thesis milestone: `0.2.0` = DP2). Push a matching tag (`git tag v0.2.0 && git push origin v0.2.0`) on a commit that passed CI; `.github/workflows/release.yml` checks the tag matches `package.json` and creates a GitHub release with generated notes and the source ZIP.

## Run Without Docker

```bash
npm install
npm run start:dev     # dev server with hot reload
npm run build         # compile TypeScript
npm run start:prod    # run compiled build
```

Copy `.env.example` to `.env` first and fill in real values — at minimum `JWT_SECRET`; `GOOGLE_CLIENT_ID` only matters if you want Google sign-in to actually work end to end.

## Data Utilities

The old Postgres seed/import scripts (`import-data.ts`, `seed-sample-data.ts`) now live in the sibling `data-sample/` folder, outside this repo. The running app doesn't use them; point them at a separate local Postgres, not the shared accounts database.

## Tests

```bash
npm run test          # unit + integration tests (SQL injection, DTO validation, auth, research ownership/sharing)
npm run test:cov      # same, with a coverage report in coverage/ (gitignored)
```

`test:cov` fails when global coverage drops below `coverageThreshold` in `package.json`; CI runs it on every push/PR, after `npm audit --omit=dev --audit-level=high` (production deps, high+ only), a licence check (production deps must have a permissive licence) and a gitleaks scan of the whole git history for committed secrets. Dependency updates are done by hand; GitHub Dependabot alerts (no automatic PRs) flag vulnerable packages. `main.ts`, `migrations/` and `scripts/` are left out of coverage. The `*.integration.spec.ts` files run real controllers through `AuthGuard` and `ValidationPipe` with supertest, faking only the database, Trino and Google.

For local non-Docker backend runs against a host-based Trino, set:

```bash
$env:TRINO_HOST="http://127.0.0.1:8080"
npm run start:dev
```

## Quick Check

- `http://127.0.0.1:3000/v1/works/health` (public) shows whether Trino is reachable.
- Swagger UI at `http://127.0.0.1:3000/api` lists every endpoint; the rest need a logged-in session cookie.
