# Insyx Backend

REST API for Insyx — a Science-of-Science Explorer. Built with NestJS and TypeScript. All bibliometric data is served from a Trino/Iceberg lakehouse (`insyx-database`, a separate repository); PostgreSQL stores application accounts used by authentication and user profile APIs.

## Technology Stack
- `NestJS` + `TypeScript` — structured backend framework, static typing
- `trino-client` — queries the `insyx-database` lakehouse (Iceberg tables) for all bibliometric data
- `TypeORM` + `PostgreSQL` — application accounts only, stored in `insyx-database`'s own Postgres (a separate `insyx` database there, not the Iceberg/Trino side)
- `@nestjs/jwt` + httpOnly cookies — auth sessions; `bcryptjs` — password hashing; `google-auth-library` — Sign in with Google
- `helmet` — security headers; `@nestjs/throttler` — rate limiting
- `Swagger` — auto-generated API docs at `/api`
- `Jest` — unit and e2e tests
- `ESLint` + `Prettier` — linting and formatting
- `Docker` + `Docker Compose` — containerized local deployment

## What This Service Provides
- Bibliometric REST endpoints under `/works` (search, stats, institutions, authors, co-authors), backed by the Trino lakehouse
- Auth REST endpoints under `/auth` (register/login/logout/refresh/me, forgot/reset password, Google sign-in)
- CORS-enabled API for frontend clients, configurable via `CORS_ORIGINS`
- Rate limiting, security headers, forced HTTPS behind a reverse proxy, SQL-injection-safe query building (see [Security](#security))

## API Endpoints

### Works (lakehouse-backed)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/works/health` | Lakehouse connectivity check |
| GET | `/works/summary` | Corpus-wide summary stats |
| GET | `/works` | Paginated, searchable, sortable works list |
| GET | `/works/:id` | Single work detail (type, dates, topics/keywords, license, APC, etc.) |
| GET | `/works/:id/co-authors` | Co-authors of a given work |
| GET | `/works/:id/institutions` | Distinct affiliated institutions with latitude/longitude |
| GET | `/works/:id/topics` | Scored topic assignments for a given work |
| GET | `/works/fields` | Distinct field values (for filters) |
| GET | `/works/domains` | Distinct domain values (for filters) |
| GET | `/works/export` | CSV export of the current filtered/sorted search (capped at 20k rows) |
| GET | `/works/stats/by-year` | Papers/citations by year |
| GET | `/works/stats/by-field` | Papers/citations by field |
| GET | `/works/stats/scatter` | Year-vs-citations scatter data |
| GET | `/works/stats/field-period` | Field activity across time periods |
| GET | `/works/stats/oa-ratio` | Open-access ratio by year |
| GET | `/works/stats/apc-citations` | Mean/median citations per APC price band |

Research workspaces (login required). Reads are open to the owner and to accounts it is shared with; writes are owner-only; anyone else gets a 404. A research's paper pool is its hand-picked works plus every work matching its saved filters; see `notes/RESEARCH_PLAN.md` in the workspace root.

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
| GET | `/works/authors` | Searchable, paginated author list |
| GET | `/works/authors/:authorId` | Single author detail + their works |
| GET | `/works/institutions/map` | Zoom/bbox-scoped GeoJSON using stored institution coordinates |
| GET | `/works/institutions` | Searchable, paginated, sortable institution list (name/worksCount/citedByCount) |
| GET | `/works/institutions/search` | Flat institution search (used by the globe explorer panel) |
| GET | `/works/institutions/by-country` | Total work count per country (ISO alpha-2), for a choropleth map |
| GET | `/works/institutions/:id` | Single institution detail (type, homepage, ROR, coordinates, totals) |
| GET | `/works/institutions/:id/works` | Works for a given institution |
| GET | `/works/institutions/:id/authors` | Authors affiliated with a given institution |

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

`/works/institutions/map`'s GeoJSON properties carry `workCount`, `authorCount`,
`citationCount`, and `citationsPerWork` (citations ÷ works, the bibliometric
impact measure) separately, alongside a combined `score` — the frontend encodes
each metric independently (bar footprint/height/color) rather than relying on
one blended number. The zoom → max-markers LOD cutoff (`maxCount` in
`common/geo.util.ts`) is a smooth exponential in zoom, not a hand-picked step
function, matching how map zoom itself is already a log2 scale of resolution.

### Auth

| Method | Path | Description |
|--------|------|-------------|
| POST | `/auth/register` | Create an account and email a confirmation link (no session until confirmed) |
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
| POST | `/auth/google` | Log in or register via a Google ID token |

Interactive docs available at `http://localhost:3000/api` when the server is running.

### User profiles

| Method | Path | Description |
|--------|------|-------------|
| GET | `/users/me` | Current user's profile, without credentials or Google identifiers |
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
that instance's own admin credentials, not this repo's `DB_USER`/`DB_PASSWORD`. Those two
SQL files only run automatically via Postgres's init-script mechanism on a brand-new, empty
data volume — on an existing one (e.g. this project's dev environment), apply them manually
once: `docker exec postgres psql -U <user> -d postgres -c "CREATE DATABASE insyx"`, then
`docker exec -i postgres psql -U <user> -d insyx < conf/postgres/migrations/001_users.sql`
and the same for `002_users_auth_compat.sql`.

Google sign-in already exists in the pulled main branch and is preserved. This
branch adds compatible storage and profile APIs rather than a second sign-in flow.
`emailVerified` starts false for pre-existing accounts whose verification status is
unknown, and true for newly verified Google registrations or links. `lastLoginAt`
is nullable and reserved for future login auditing.


## Authentication

Sessions are stateless JWTs delivered as httpOnly cookies (never readable/settable from frontend JS, which mitigates XSS token theft):
- `access_token` — 15 minutes, path `/`
- `refresh_token` — 7 days, path scoped to `/auth/refresh` only

Users live in `insyx-database`'s own Postgres (a dedicated `insyx` database there — see [Account database migrations](#account-database-migrations) — reached over `host.docker.internal` from this repo's container), not a Postgres of this repo's own, and separate from the Trino/Iceberg scientific data. Passwords are hashed with `bcryptjs`. Google sign-in uses Google's Identity Services ID-token flow (`google-auth-library` verifies the token; no client secret is involved). Password-reset links currently just log to the server console (`MailerService`) — no real email provider is wired up yet; that's the one file to replace once one is chosen.

A user record also carries `name` and `affiliation` (both nullable, only ever set via the frontend's Account page — never collected at registration). `PATCH /auth/me` updates any of name/email/affiliation, and optionally changes the password (requires `currentPassword` unless the account has none yet, e.g. a Google-only signup setting its first password).

Required env vars (see `.env.example`): `JWT_SECRET`, `FRONTEND_URL` (used to build reset links), `GOOGLE_CLIENT_ID` (only needed for Google sign-in to actually work — see `.env.example` for how to create one).

## Security

- Login required: every `/v1/works/*` route needs a valid session (`AuthGuard` on `WorksController`); only `/v1/works/health` is public (`@Public()`), for monitoring.
- Rate limiting: 300 req/min globally, tightened to 5 req/min on `/auth/register`, `/auth/login`, `/auth/forgot-password`, `/auth/reset-password`, `/auth/google`, `/auth/verify-email`, `/auth/resend-verification`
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
│   │   ├── mailer.service.ts   # interim: logs reset links to the console, swap for a real provider later
│   │   └── dto/
│   ├── users/                  # application accounts and current-user profile APIs
│   │   ├── user.entity.ts
│   │   ├── users.service.ts
│   │   ├── users.controller.ts # GET/PATCH/DELETE /users/me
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
├── test/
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

This starts `insyx-backend` on `http://localhost:3000`, connecting to `insyx-database`'s
Postgres over `http://host.docker.internal:5432` for accounts and its Trino over
`http://host.docker.internal:8080` for bibliometric data. There's no Postgres container
in this repo's own `docker-compose.yml` anymore.
- Backend: `http://localhost:3000`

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
- **Password reset** links are only written to the backend log (`docker logs insyx-backend`); no email is sent.
- **Google sign-in** won't work on a bare IP over http: Google accepts only https origins
  with a domain (or localhost). It needs the domain + HTTPS step first, then a real
  `GOOGLE_CLIENT_ID` (and `VITE_GOOGLE_CLIENT_ID` in the frontend `.env`).
- The **MapTiler** key in the frontend `.env` must allow the server's address if the key
  is domain-restricted.

## Run Without Docker

```bash
npm install
npm run start:dev     # dev server with hot reload
npm run build         # compile TypeScript
npm run start:prod    # run compiled build
```

Copy `.env.example` to `.env` first and fill in real values — at minimum `JWT_SECRET`; `GOOGLE_CLIENT_ID` only matters if you want Google sign-in to actually work end to end.

## Data Utilities

Two standalone, Postgres-backed data-loading scripts previously lived in this repo (`src/import-data.ts`, plus `seed-sample-data.ts` + two TypeORM entity files) for the Papers/Authors/Institutions stack this app used before it moved entirely onto the Trino lakehouse (`WorksModule`). Neither is used by the running app anymore, so both have been moved to a sibling `data-sample/` folder outside `insyx-backend/` entirely (not part of any git repo) — kept around in case either dataset is wanted again for local inspection, not meant to be re-integrated into this repo without being asked:
- `import-data.ts` — bulk-imports the real 100k-record OpenAlex export (`ai_subfield_100k_all_columns.json`, also moved there)
- `seed-sample-data.ts` — ~46 hand-picked, hardcoded real papers (not derived from the JSON export)

Both scripts read `DB_HOST`/`DB_PORT`/`DB_USER`/`DB_PASSWORD`/`DB_NAME` the same way the main app does, which now point at `insyx-database`'s shared Postgres (the `insyx` database holding accounts) — point either at a separate local Postgres via env var overrides before running it, rather than against that shared instance.

## Tests

```bash
npm run test          # unit tests — SQL-injection regression suite, DTO validation, auth service/guard, middleware
npm run test:e2e      # e2e tests
npm run test:cov      # coverage report
```

For local non-Docker backend runs against a host-based Trino, set:

```bash
$env:TRINO_HOST="http://localhost:8080"
npm run start:dev
```

## Lakehouse Demo Endpoints

Open these in a browser after the lakehouse and backend are running:

- `http://localhost:3000/works/health`
- `http://localhost:3000/works/summary`
- `http://localhost:3000/works?limit=10`
- `http://localhost:3000/works/stats/by-year`
- `http://localhost:3000/works/stats/by-field`
- `http://localhost:3000/works/institutions/map`
