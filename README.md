# GroupDrive

A website where buyers of the same car form a group and dealers compete to give them a discount. Pilot city: Dehradun.

- `client/`: the website (React, TypeScript, Vite, Tailwind)
- `server/`: the API, live updates and background jobs (Node.js, Express, PostgreSQL)
- `plan.md`: launch checklist and deployment steps

You need Node.js 24 or later. Docker is not used.

## Setup

```
npm install
npm install --prefix server
npm install --prefix client
```

## Run

Use two terminals:

```
npm run dev --prefix server
npm run dev --prefix client
```

Open http://localhost:5173.

No settings are needed locally. PostgreSQL is installed with the other packages, so there is nothing else to set up. The first start creates a local database in `server/.data/postgres/` and adds sample cars, dealers and accounts. All sample data is made up. To start again with fresh sample data, stop the server and delete `server/.data/postgres/`.

Locally, payments use a test page that moves no money. SMS codes appear on the login page, and emails are printed in the server's terminal.

## Log in locally

- **Buyer:** use any Indian mobile number at `/login`.
- **Owner:** `owner@test.local` at `/staff/login`
- **Dealers:** `dealer1@test.local`, `dealer2@test.local` and `dealer3@test.local` at `/staff/login`

The staff password is in `server/src/seed.ts`. To get a login code:

```
npm run code --prefix server -- owner@test.local
```

These accounts are only added to the local database, never when `DATABASE_URL` is set.

## Change the database

1. Edit the tables in `server/src/schema.ts`.
2. Run `npm run db:generate --prefix server`. It writes a numbered SQL file in `server/migrations/`.
3. Read that file before you commit it. Never edit one that has already been deployed.

The API applies new migrations when it starts.

## Check

```
npm run lint
npm run format:check
npm run typecheck --prefix server
npm test --prefix server
npm run build --prefix client
```

`npm run format` tidies every file with Prettier, and `npm run lint:fix` fixes what ESLint can.

The root `package.json` holds only these two tools. It uses TypeScript 6 because ESLint's TypeScript plugin does not support version 7 yet. The website and API still use TypeScript 7.

## Speed and reliability

All of these are optional locally.

- **Redis:** set `REDIS_URL` to cache the car list and share live updates between servers. If Redis stops, the app keeps working from the database.
- **Tracing:** set `OTEL_EXPORTER_OTLP_ENDPOINT` to send traces to any OpenTelemetry service. Search text and visitor addresses are hidden.
- **Response times:** the admin System page shows the time that 95% of requests stay within. Admins get an alert if it passes 500 ms.
- **Backups:** `npm run backup --prefix server` saves one now. See `plan.md` for restoring.

The tests use a small stand-in for Redis. To test with a real one, set `TEST_REDIS_URL`. They also start their own temporary PostgreSQL, or use the one in `TEST_DATABASE_URL`.

## Settings

Copy `server/.env.example` to `server/.env` and `client/.env.example` to `client/.env` to change settings. In production the API refuses to start with test services or missing secrets.
